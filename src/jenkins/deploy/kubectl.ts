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

/**
 * 「列 Deployment」结果缓存 TTL。
 * 实测：Rancher 托管的 context（如 ai-dx）在 API discovery 阶段会走模拟账号，
 * 一次 `get deploy -o json` 可能要几十秒；面板 5s 刷新会把它放大成风暴。
 * 缓存只用于 listDeploys（服务发现），单资源查询不缓存。
 */
const LIST_CACHE_TTL_MS = 30_000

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

/** kube context 名（kubectl config 里的 context 名；允许 `@` 之外的安全字符） */
const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/

/** 校验 kube context 名（非法直接抛错，绝不进入子进程） */
export function assertContextName(value: string): string {
  if (typeof value !== 'string' || !CONTEXT_NAME.test(value) || value.length > 128) {
    throw new Error(`kubeContext 名称非法：${JSON.stringify(value)}`)
  }
  return value
}

/** 允许的子命令形状（白名单；命中才执行） */
export type KubectlCommand =
  | { kind: 'get-deploy'; namespace: string; deployment: string }
  | { kind: 'get-pods'; namespace: string; selector: string }
  | { kind: 'rollout-status'; namespace: string; deployment: string }
  | { kind: 'list-deploys'; namespace: string }
  | { kind: 'list-contexts' }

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
    case 'list-deploys': {
      const namespace = assertKubeName(command.namespace, 'namespace')
      return ['-n', namespace, 'get', 'deploy', '-o', 'json']
    }
    case 'list-contexts':
      return ['config', 'get-contexts', '-o', 'name']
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

/** 单次查询的目标集群（kube context 与可选 kubeconfig；缺省用执行器默认值） */
export interface KubectlTarget {
  /** kube context 名（显式指定，避免依赖宿主机 current-context） */
  context?: string
  /** 该集群使用的 kubeconfig 路径（缺省用执行器默认值） */
  kubeconfig?: string
}

/** 执行器接口（上层只依赖这个面，单测可整体替换） */
export interface KubectlRunner {
  /** 读 Deployment 原始 JSON（已截断） */
  getDeploy(namespace: string, deployment: string, target?: KubectlTarget): Promise<KubectlResult>
  /** 读 PodList 原始 JSON（已截断） */
  getPods(namespace: string, selector: string, target?: KubectlTarget): Promise<KubectlResult>
  /** rollout status 文本（v2 备用；v1 的 rollout 结论由 Deployment status 推导） */
  rolloutStatus(namespace: string, deployment: string, target?: KubectlTarget): Promise<KubectlResult>
  /** 列出一个命名空间下的全部 Deployment（服务发现用；有界 JSON） */
  listDeploys(namespace: string, target?: KubectlTarget): Promise<KubectlResult>
  /** 校验某个 kube context 是否存在（缓存；缺省 context 返回 available 列表） */
  ensureContext(context: string): Promise<KubectlResult>
  /** 读 30s 内的列表缓存（不发起 kubectl；用于选择快路径，undefined = 未命中） */
  cachedDeploys?(namespace: string, target?: KubectlTarget): KubectlResult | undefined
}

/** 构造执行器（config.binary/kubeconfig/timeoutMs；exec 可注入） */
export function createKubectlRunner(config: KubectlConfig, exec: ExecFileFn = defaultExec): KubectlRunner {
  const binary = config.binary.trim() === '' ? 'kubectl' : config.binary.trim()
  const extra = config.kubeconfig.trim() === '' ? [] : ['--kubeconfig', config.kubeconfig.trim()]
  const timeout = config.timeoutMs > 0 ? config.timeoutMs : 8_000

  const run = async (command: KubectlCommand, target?: KubectlTarget): Promise<KubectlResult> => {
    // 参数先构建（内含名称/selector/context 校验）：非法入参在这里就被拒绝，绝不进入子进程。
    let args: string[]
    try {
      const kubeconfig = target?.kubeconfig?.trim() ?? ''
      const base = kubeconfig === '' ? extra : ['--kubeconfig', kubeconfig]
      const contextFlag = target?.context === undefined ? [] : ['--context', assertContextName(target.context)]
      // 显式请求超时：kubectl 默认会为 discovery 重试到 45s+，必须收紧，否则工具卡死
      const requestTimeout = ['--request-timeout', `${Math.max(1, Math.round(timeout / 1000))}s`]
      args = [...base, ...contextFlag, ...requestTimeout, ...argsFor(command)]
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

  /** context 校验缓存：同一进程内只列一次（避免每次查询多一次 kubectl 调用） */
  let contextsPromise: Promise<string[]> | undefined
  const listContexts = async (): Promise<string[]> => {
    if (contextsPromise === undefined) {
      contextsPromise = run({ kind: 'list-contexts' }).then((result) => {
        if (!result.ok) {
          contextsPromise = undefined
          return []
        }
        return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
      })
    }
    return contextsPromise
  }

  /** listDeploys 短缓存（key = context|kubeconfig|namespace） */
  const listCache = new Map<string, { at: number; result: KubectlResult }>()
  const listWithCache = async (namespace: string, target?: KubectlTarget): Promise<KubectlResult> => {
    const key = [target?.context ?? '', target?.kubeconfig ?? '', namespace].join('|')
    const hit = listCache.get(key)
    const now = Date.now()
    if (hit !== undefined && now - hit.at < LIST_CACHE_TTL_MS) return hit.result
    const result = await run({ kind: 'list-deploys', namespace }, target)
    // 失败不缓存：下轮立刻重试（失败通常是瞬时网络/权限，缓存会把短暂故障放大成 15s 不可用）
    if (result.ok) listCache.set(key, { at: now, result })
    return result
  }

  return {
    getDeploy: (namespace, deployment, target) => run({ kind: 'get-deploy', namespace, deployment }, target),
    getPods: (namespace, selector, target) => run({ kind: 'get-pods', namespace, selector }, target),
    rolloutStatus: (namespace, deployment, target) => run({ kind: 'rollout-status', namespace, deployment }, target),
    listDeploys: listWithCache,
    cachedDeploys: (namespace, target) => {
      const key = [target?.context ?? '', target?.kubeconfig ?? '', namespace].join('|')
      const hit = listCache.get(key)
      return hit !== undefined && Date.now() - hit.at < LIST_CACHE_TTL_MS ? hit.result : undefined
    },
    async ensureContext(context) {
      let name: string
      try {
        name = assertContextName(context)
      } catch (err) {
        return { ok: false, kind: 'failed', message: err instanceof Error ? err.message : String(err) }
      }
      const available = await listContexts()
      if (available.length === 0) {
        // 列不出来（无 kubeconfig / kubectl 不可用）：交给真正的查询去报具体错误
        return { ok: true, stdout: '' }
      }
      if (!available.includes(name)) {
        return {
          ok: false,
          kind: 'failed',
          message: `kube context "${name}" 不存在（可用：${available.slice(0, 8).join(', ')}${available.length > 8 ? ' …' : ''}）`,
        }
      }
      return { ok: true, stdout: name }
    },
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