/**
 * kubectl 只读执行器（部署事实 v1；需求 §6 A 路径、§8 安全与约束）
 *
 * 单点收敛全部约束，调用方不得自行拼命令：
 * - **只读白名单**：仅 `get deploy` / `get pods` / `rollout status` 三种形态，其余抛错；
 * - **不做 shell**：`execFile(binary, args)`（参数数组），namespace/Deployment 先按
 *   DNS-1123 label 校验，绝不把入参拼进命令字符串；
 * - **超时**：默认 8s（可配），超时返回结构化错误，不重试；
 * - **有界输出**：`maxBuffer` + 截断，绝不 dump 整个 yaml/json；
 * - **错误分类**：not-found / forbidden / timeout / unavailable / failed，供上层给
 *   「检查 VPN / kubeconfig / 权限」这类可执行建议。
 */
import { execFile } from 'node:child_process'

import type { KubectlConfig } from './types.js'

/** DNS-1123 label（Kubernetes namespace / Deployment / 容器名规则） */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
/** label selector 的单个 key/value（Kubernetes label 规则，允许 `.` `_`） */
const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/
const LABEL_KEY = /^[A-Za-z0-9]([-A-Za-z0-9_.\/]*[A-Za-z0-9])?$/

/** 输出上限（字节）：足够放下一个 Deployment/PodList 的裁剪视图，不会放大到日志级别 */
const MAX_BUFFER = 2 * 1024 * 1024

/** kubectl 失败分类 */
export type KubectlFailureKind = 'not-found' | 'forbidden' | 'timeout' | 'unavailable' | 'failed'

/** kubectl 调用结果 */
export type KubectlResult =
  | { ok: true; stdout: string }
  | { ok: false; kind: KubectlFailureKind; message: string }

/** 子进程执行函数（单测注入点；默认 execFile，无 shell） */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>

/** 默认实现：execFile（不经 shell） */
const defaultExec: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: options.timeout, maxBuffer: options.maxBuffer, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })

/** 校验 Kubernetes 资源名（非法直接抛错——保证非法值永远进不到子进程） */
export function assertKubeName(value: string, field: string): string {
  if (typeof value !== 'string' || !DNS_LABEL.test(value) || value.length > 253) {
    throw new Error(`${field} 不是合法的 Kubernetes 名称（需匹配 ${DNS_LABEL.source}）：${JSON.stringify(value)}`)
  }
  return value
}

/** 校验并归一 label selector（`k=v,k2=v2`）；非法抛错 */
export function assertLabelSelector(selector: string): string {
  if (selector.trim() === '') throw new Error('label selector 为空')
  for (const part of selector.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) throw new Error(`label selector 片段非法：${JSON.stringify(part)}`)
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value)) {
      throw new Error(`label selector 片段非法：${JSON.stringify(part)}`)
    }
  }
  return selector.split(',').map((part) => {
    const eq = part.indexOf('=')
    return `${part.slice(0, eq).trim()}=${part.slice(eq + 1).trim()}`
  }).join(',')
}

/** 允许的子命令形状（白名单；命中才执行） */
export type KubectlCommand =
  | { kind: 'get-deploy'; namespace: string; deployment: string }
  | { kind: 'get-pods'; namespace: string; selector: string }
  | { kind: 'rollout-status'; namespace: string; deployment: string }

function argsFor(command: KubectlCommand): string[] {
  switch (command.kind) {
    case 'get-deploy': {
      const namespace = assertKubeName(command.namespace, 'namespace')
      const deployment = assertKubeName(command.deployment, 'deployment')
      return ['-n', namespace, 'get', 'deploy', deployment, '-o', 'json']
    }
    case 'get-pods': {
      const namespace = assertKubeName(command.namespace, 'namespace')
      const selector = assertLabelSelector(command.selector)
      return ['-n', namespace, 'get', 'pods', '-l', selector, '-o', 'json']
    }
    case 'rollout-status': {
      const namespace = assertKubeName(command.namespace, 'namespace')
      const deployment = assertKubeName(command.deployment, 'deployment')
      return ['-n', namespace, 'rollout', 'status', `deployment/${deployment}`]
    }
  }
}

/** 从错误对象提取 stderr/超时标记 */
function describeError(err: unknown): { stderr: string; code?: string; timedOut: boolean; message: string } {
  const candidate = err as { stderr?: unknown; code?: unknown; killed?: unknown; signal?: unknown; message?: unknown }
  const stderr = typeof candidate?.stderr === 'string' ? candidate.stderr : ''
  const code = typeof candidate?.code === 'string' ? candidate.code : undefined
  const timedOut = candidate?.killed === true || candidate?.signal === 'SIGTERM'
  const message = typeof candidate?.message === 'string' ? candidate.message : String(err)
  return { stderr, code, timedOut, message }
}

/** 错误分类（把 kubectl/OS 错误翻成上层可行动的原因） */
export function classifyKubectlError(err: unknown): { kind: KubectlFailureKind; message: string } {
  const { stderr, code, timedOut, message } = describeError(err)
  const detail = (stderr.trim() !== '' ? stderr.trim() : message).split('\n').slice(0, 3).join(' ').slice(0, 300)
  if (timedOut || code === 'ETIMEDOUT') {
    return { kind: 'timeout', message: `kubectl 超时（${detail}）` }
  }
  if (code === 'ENOENT') {
    return { kind: 'unavailable', message: `找不到 kubectl 可执行文件（${detail}）：请检查 kubectl.binary 配置` }
  }
  if (/forbidden|unauthorized|must be logged in|token has expired/i.test(detail)) {
    return { kind: 'forbidden', message: `kubectl 无权限（${detail}）` }
  }
  if (/not found|notfound|no matches for kind/i.test(detail)) {
    return { kind: 'not-found', message: `kubectl 未找到资源（${detail}）` }
  }
  if (/unable to connect|connection refused|no such host|i\/o timeout|TLS handshake/i.test(detail)) {
    return { kind: 'unavailable', message: `集群不可达（${detail}）：请检查 VPN / kubeconfig` }
  }
  return { kind: 'failed', message: `kubectl 执行失败（${detail}）` }
}

/** 执行器接口（上层只依赖这个面，单测可整体替换） */
export interface KubectlRunner {
  /** 读 Deployment 原始 JSON（已截断） */
  getDeploy(namespace: string, deployment: string): Promise<KubectlResult>
  /** 读 PodList 原始 JSON（已截断） */
  getPods(namespace: string, selector: string): Promise<KubectlResult>
  /** rollout status 文本（v2 备用；v1 的 rollout 结论由 Deployment status 推导） */
  rolloutStatus(namespace: string, deployment: string): Promise<KubectlResult>
}

/** 构造执行器（config.binary/kubeconfig/timeoutMs；exec 可注入） */
export function createKubectlRunner(config: KubectlConfig, exec: ExecFileFn = defaultExec): KubectlRunner {
  const binary = config.binary.trim() === '' ? 'kubectl' : config.binary.trim()
  const extra = config.kubeconfig.trim() === '' ? [] : ['--kubeconfig', config.kubeconfig.trim()]
  const timeout = config.timeoutMs > 0 ? config.timeoutMs : 8_000

  const run = async (command: KubectlCommand): Promise<KubectlResult> => {
    // 参数先构建（内含名称/selector 校验）：非法入参在这里就被拒绝，绝不进入子进程。
    let args: string[]
    try {
      args = [...extra, ...argsFor(command)]
    } catch (err) {
      return { ok: false, kind: 'failed', message: err instanceof Error ? err.message : String(err) }
    }
    try {
      const { stdout } = await exec(binary, args, { timeout, maxBuffer: MAX_BUFFER })
      return { ok: true, stdout }
    } catch (err) {
      return { ok: false, ...classifyKubectlError(err) }
    }
  }

  return {
    getDeploy: (namespace, deployment) => run({ kind: 'get-deploy', namespace, deployment }),
    getPods: (namespace, selector) => run({ kind: 'get-pods', namespace, selector }),
    rolloutStatus: (namespace, deployment) => run({ kind: 'rollout-status', namespace, deployment }),
  }
}

/** 解析 kubectl 的 JSON 输出（失败返回 undefined，由调用方降级） */
export function parseKubectlJson<T>(stdout: string): T | undefined {
  try {
    return JSON.parse(stdout) as T
  } catch {
    return undefined
  }
}