/**
 * 「部署目标」配置区（需求 20261202-deploy-facts §7）
 *
 * 为什么放在设置卡片里：kube context（集群）与 namespace/Deployment 的映射是**必须显式**写的，
 * 手写 profile patch 容易漏 `kubeContext`，导致按宿主机 current-context 查询到别的集群。
 *
 * 表单模型：把「构建 → 目标」拍平成一行（一个映射一个目标），保存时按
 * （连接 / 任务 / app 匹配 / kubeContext / 仓库）归并回 `DeployTargetConfig[]`。
 * 这样既能编辑多目标，也不用在 UI 里做嵌套列表。
 *
 * 写入通路：插件页 = 宿主 `configForm.mutate` 根 set（保留 panel/registry 等字段）；
 * 设置页 = `deploy.update` 路由（host 经 ConfigEditor 写 profile patch）。
 */
import { useEffect, useState } from 'react'

import { fetchDeployConfig, updateDeployConfig, type DeployConfigPayload, type DeployTargetConfig } from './api.js'
import type { ConfigPageFormLike } from './types/dsh-0.2.0.js'

/** 表单行（id 仅用于 React key 与增删） */
export interface DeployRow {
  id: string
  connection: string
  jobName: string
  appName: string
  kubeContext: string
  namespace: string
  deployment: string
  container: string
  repoPath: string
}

/** DNS-1123 label（与服务端 kubectl 校验同源） */
export const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
/** kube context 名（与服务端 assertContextName 同源） */
export const CONTEXT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/

let rowSeq = 0

function newRow(): DeployRow {
  rowSeq += 1
  return {
    id: `row-${Date.now()}-${rowSeq}`,
    connection: '',
    jobName: '',
    appName: '',
    kubeContext: '',
    namespace: '',
    deployment: '',
    container: '',
    repoPath: '',
  }
}

/** 空表单行（供「添加」按钮） */
export function emptyDeployRow(): DeployRow {
  return newRow()
}

/** Config → 表单行（多目标拆成多行） */
export function rowsOfDeployTargets(configs: readonly DeployTargetConfig[] | undefined): DeployRow[] {
  const rows: DeployRow[] = []
  for (const config of configs ?? []) {
    for (const target of config.targets ?? []) {
      rows.push({
        id: `cfg-${rows.length}-${config.jobName}`,
        connection: config.connection ?? '',
        jobName: config.jobName ?? '',
        appName: config.matches?.appName ?? '',
        kubeContext: config.kubeContext ?? '',
        namespace: target.namespace ?? '',
        deployment: target.deployment ?? '',
        container: target.container ?? '',
        repoPath: config.repoPath ?? '',
      })
    }
  }
  return rows
}

/** 表单行 → Config（按连接/任务/app/kubeContext/仓库归并；空行跳过） */
export function deployTargetsOfRows(rows: readonly DeployRow[]): DeployTargetConfig[] {
  const groups = new Map<string, DeployTargetConfig>()
  for (const row of rows) {
    const jobName = row.jobName.trim()
    const namespace = row.namespace.trim()
    const deployment = row.deployment.trim()
    if (jobName === '' || namespace === '' || deployment === '') continue
    const connection = row.connection.trim()
    const appName = row.appName.trim()
    const kubeContext = row.kubeContext.trim()
    const repoPath = row.repoPath.trim()
    const key = [connection.toLowerCase(), jobName, appName, kubeContext, repoPath].join('\u0000')
    const existing = groups.get(key)
    const target = {
      namespace,
      deployment,
      ...(row.container.trim() === '' ? {} : { container: row.container.trim() }),
    }
    if (existing === undefined) {
      groups.set(key, {
        ...(connection === '' ? {} : { connection }),
        jobName,
        ...(kubeContext === '' ? {} : { kubeContext }),
        ...(appName === '' ? {} : { appNameParam: 'app_name', matches: { appName } }),
        targets: [target],
        ...(repoPath === '' ? {} : { repoPath }),
      })
    } else {
      existing.targets = [...existing.targets, target]
    }
  }
  return [...groups.values()]
}

/** 单行校验（返回错误文案或 null） */
export function validateDeployRow(row: DeployRow): string | null {
  if (row.jobName.trim() === '') return '任务名必填'
  if (!DNS_LABEL_RE.test(row.namespace.trim())) return 'namespace 必须是合法 Kubernetes 名称（小写字母/数字/中划线）'
  if (!DNS_LABEL_RE.test(row.deployment.trim())) return 'Deployment 必须是合法 Kubernetes 名称（小写字母/数字/中划线）'
  if (row.container.trim() !== '' && !DNS_LABEL_RE.test(row.container.trim())) return '容器名不合法'
  if (row.kubeContext.trim() === '') return '请填写 kubeContext（集群），否则会按宿主机当前 context 查询'
  if (!CONTEXT_NAME_RE.test(row.kubeContext.trim())) return 'kubeContext 名称不合法'
  if (row.appName.trim() === '' && row.connection.trim() === '') {
    // 两者都空时仍允许：表示「该连接所有构建」，但必须显式确认过才不报错
  }
  return null
}

/** 整表校验：返回第一条错误（带行号）或 null */
export function validateDeployRows(rows: readonly DeployRow[]): string | null {
  const meaningful = rows.filter((row) => row.jobName.trim() !== '' || row.namespace.trim() !== '' || row.deployment.trim() !== '')
  if (meaningful.length === 0) return null
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row.jobName.trim() === '' && row.namespace.trim() === '' && row.deployment.trim() === '') continue
    const error = validateDeployRow(row)
    if (error !== null) return `第 ${i + 1} 行：${error}`
  }
  return null
}

/** 插件页根 set：保留其它字段，只改 deployTargets / kubectl */
export function deploySetOp(
  section: Record<string, unknown> | undefined,
  next: { targets: DeployTargetConfig[]; kubectl: DeployConfigPayload['kubectl'] },
): { op: 'set'; path: string[]; value: Record<string, unknown> } {
  const base = section ?? {}
  return {
    op: 'set',
    path: [],
    value: { ...base, deployTargets: next.targets, kubectl: next.kubectl },
  }
}

interface KubectlForm {
  binary: string
  kubeconfig: string
  context: string
  timeoutMs: number
}

const DEFAULT_KUBECTL: KubectlForm = { binary: 'kubectl', kubeconfig: '', context: '', timeoutMs: 8_000 }

export interface DeployTargetsSectionProps {
  configForm?: ConfigPageFormLike
  /** 宿主导出的可写标记（插件页 memory 模式为 false） */
  writable?: boolean
}

export function DeployTargetsSection({ configForm, writable = true }: DeployTargetsSectionProps) {
  const [rows, setRows] = useState<DeployRow[]>([])
  const [kubectl, setKubectl] = useState<KubectlForm>(DEFAULT_KUBECTL)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    if (configForm) {
      const snap = configForm.state
      if (snap.status === 'ready' && snap.value) {
        const value = snap.value as Record<string, unknown>
        setRows(rowsOfDeployTargets(value.deployTargets as DeployTargetConfig[] | undefined))
        const k = (value.kubectl ?? {}) as Partial<KubectlForm>
        setKubectl({
          binary: k.binary ?? DEFAULT_KUBECTL.binary,
          kubeconfig: k.kubeconfig ?? '',
          context: k.context ?? '',
          timeoutMs: typeof k.timeoutMs === 'number' ? k.timeoutMs : DEFAULT_KUBECTL.timeoutMs,
        })
        setLoaded(true)
      }
      return
    }
    let cancelled = false
    fetchDeployConfig()
      .then((config) => {
        if (cancelled) return
        setRows(rowsOfDeployTargets(config.targets))
        setKubectl({
          binary: config.kubectl.binary,
          kubeconfig: config.kubectl.kubeconfig,
          context: config.kubectl.context,
          timeoutMs: config.kubectl.timeoutMs,
        })
        setLoaded(true)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          setLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [configForm])

  const patchRow = (id: string, patch: Partial<DeployRow>) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }

  const save = async () => {
    setError(null)
    setMessage(null)
    const validation = validateDeployRows(rows)
    if (validation !== null) {
      setError(validation)
      return
    }
    setBusy(true)
    try {
      const targets = deployTargetsOfRows(rows)
      const kubectlPayload = { ...kubectl, kubeconfig: kubectl.kubeconfig.trim() }
      if (configForm) {
        const section = (configForm.state.value ?? {}) as Record<string, unknown>
        const ok = await configForm.mutate([deploySetOp(section, { targets, kubectl: kubectlPayload })])
        if (!ok) throw new Error('宿主拒绝了配置写入（可能已被他人修改，请重试）')
      } else {
        await updateDeployConfig({ targets, kubectl: kubectlPayload })
      }
      setMessage(`已保存 ${targets.length} 条部署映射${configForm ? '（插件重载后生效）' : ''}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const disabled = busy || !writable

  return (
    <div className="jenkins_deployCfg" data-dsh-jenkins-panel-deploy-cfg="">
      <div className="jenkins_connCardName">部署目标（可选）</div>
      <div className="jenkins_note" style={{ textAlign: 'left' }}>
        构建 → Deployment 的映射必须显式配置；<b>kubeContext 必填</b>，否则会按宿主机当前 context 查询，可能读到别的集群。
        未配置时「部署」能力关闭（工具与面板区块都不出现）。
      </div>

      {rows.map((row, index) => (
        <div className="jenkins_deployCfgRow" key={row.id}>
          <div className="jenkins_deployCfgTitle">映射 {index + 1}</div>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">连接</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.connection} placeholder="ai-dx（空=默认连接）"
                onChange={(e) => patchRow(row.id, { connection: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">任务</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.jobName} placeholder="ai-dx"
                onChange={(e) => patchRow(row.id, { jobName: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">app_name 匹配</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.appName} placeholder="taichu-studio（空=该任务所有构建）"
                onChange={(e) => patchRow(row.id, { appName: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">kubeContext</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.kubeContext} placeholder="ai-dx（必填：集群 context）"
                onChange={(e) => patchRow(row.id, { kubeContext: e.target.value })} disabled={disabled} />
            </span>
          </div>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">namespace</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.namespace} placeholder="infra"
                onChange={(e) => patchRow(row.id, { namespace: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">Deployment</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.deployment} placeholder="kubeflow-dashboard"
                onChange={(e) => patchRow(row.id, { deployment: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">容器</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.container} placeholder="（空=主容器）"
                onChange={(e) => patchRow(row.id, { container: e.target.value })} disabled={disabled} />
            </span>
          </div>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">仓库路径</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.repoPath} placeholder="ancestry 判定用（可选）"
                onChange={(e) => patchRow(row.id, { repoPath: e.target.value })} disabled={disabled} />
            </span>
          </div>
          <div className="jenkins_ops">
            <button type="button" className="jenkins_pillBtn jenkins_pillBtnDanger" disabled={disabled}
              onClick={() => setRows((prev) => prev.filter((item) => item.id !== row.id))}>
              删除
            </button>
          </div>
        </div>
      ))}

      <div className="jenkins_ops">
        <button type="button" className="jenkins_pillBtn" disabled={disabled}
          onClick={() => setRows((prev) => [...prev, emptyDeployRow()])}>
          添加映射
        </button>
      </div>

      <div className="jenkins_connCardKv">
        <span className="jenkins_kvKey">kubectl</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.binary} placeholder="kubectl 路径"
            onChange={(e) => setKubectl({ ...kubectl, binary: e.target.value })} disabled={disabled} />
        </span>
        <span className="jenkins_kvKey">kubeconfig</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.kubeconfig} placeholder="（空=默认 ~/.kube/config）"
            onChange={(e) => setKubectl({ ...kubectl, kubeconfig: e.target.value })} disabled={disabled} />
        </span>
        <span className="jenkins_kvKey">默认 context</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.context} placeholder="（空=不设默认，映射必须写 kubeContext）"
            onChange={(e) => setKubectl({ ...kubectl, context: e.target.value })} disabled={disabled} />
        </span>
        <span className="jenkins_kvKey">超时</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_numberInput" type="number" min={1000} step={1000} value={kubectl.timeoutMs}
            onChange={(e) => setKubectl({ ...kubectl, timeoutMs: Number(e.target.value) })} disabled={disabled} /> ms
        </span>
      </div>

      <div className="jenkins_ops">
        <button type="button" className="jenkins_pillBtn" onClick={() => void save()} disabled={disabled || !loaded}>
          {busy ? '保存中…' : '保存部署目标'}
        </button>
        {!writable && <span className="jenkins_opMessage" style={{ marginTop: 0 }}>当前环境不可写配置</span>}
      </div>

      {error !== null && <div className="jenkins_tnodeError">{error}</div>}
      {message !== null && <div className="jenkins_opMessage">{message}</div>}
    </div>
  )
}