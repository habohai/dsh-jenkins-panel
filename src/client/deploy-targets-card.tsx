/**
 * 「部署环境 / 部署映射」配置区（需求 20261202-deploy-facts v2）
 *
 * 两个概念分开：
 * - **环境**（environments）：一个 kube context + 一批命名空间；查询强制 `--context`，
 *   不依赖宿主机 current-context（否则会读到别的集群的事实）；
 * - **映射**（deployTargets）：Jenkins 构建（连接/任务/app_name）→ 环境 + 精确镜像仓库。
 *   服务清单由镜像仓库自动发现，不用手写 Deployment（taichu-studio 一次构建部署 5 个服务）。
 *
 * 写入通路：插件页 = 宿主 `configForm.mutate` 根 set（保留其它字段）；
 * 设置页 = `deploy.update` 路由（host 经 ConfigEditor 写 profile patch）。
 */
import { useEffect, useState } from 'react'

import {
  fetchDeployConfig,
  updateDeployConfig,
  type DeployConfigPayload,
  type DeployEnvironmentConfig,
  type DeployTargetConfig,
} from './api.js'
import type { ConfigPageFormLike } from './types/dsh-0.2.0.js'

/** 环境表单行 */
export interface EnvRow {
  id: string
  name: string
  kubeContext: string
  kubeconfig: string
  namespaces: string
}

/** 映射表单行（一条映射 = 一个环境 + 一个镜像仓库） */
export interface DeployRow {
  id: string
  connection: string
  jobName: string
  appName: string
  environment: string
  imageRepo: string
  exclude: string
  repoPath: string
}

export const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
export const CONTEXT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/
/** 镜像仓库：registry[:port]/path（不含 tag/digest） */
export const IMAGE_REPO_RE = /^[a-z0-9][a-z0-9._/-]*(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)+$/

let rowSeq = 0
function nextId(prefix: string): string {
  rowSeq += 1
  return `${prefix}-${Date.now()}-${rowSeq}`
}

export function emptyEnvRow(): EnvRow {
  return { id: nextId('env'), name: '', kubeContext: '', kubeconfig: '', namespaces: '' }
}

export function emptyDeployRow(): DeployRow {
  return {
    id: nextId('map'),
    connection: '',
    jobName: '',
    appName: '',
    environment: '',
    imageRepo: '',
    exclude: '',
    repoPath: '',
  }
}

export function rowsOfEnvironments(environments: readonly DeployEnvironmentConfig[] | undefined): EnvRow[] {
  return (environments ?? []).map((env) => ({
    id: nextId('env'),
    name: env.name ?? '',
    kubeContext: env.kubeContext ?? '',
    kubeconfig: env.kubeconfig ?? '',
    namespaces: (env.namespaces ?? []).join(', '),
  }))
}

export function environmentsOfRows(rows: readonly EnvRow[]): DeployEnvironmentConfig[] {
  const out: DeployEnvironmentConfig[] = []
  for (const row of rows) {
    const name = row.name.trim()
    const kubeContext = row.kubeContext.trim()
    if (name === '' || kubeContext === '') continue
    const namespaces = row.namespaces.split(/[,，\s]+/).map((ns) => ns.trim()).filter((ns) => ns !== '')
    out.push({
      name,
      kubeContext,
      ...(row.kubeconfig.trim() === '' ? {} : { kubeconfig: row.kubeconfig.trim() }),
      namespaces,
    })
  }
  return out
}

export function rowsOfDeployTargets(configs: readonly DeployTargetConfig[] | undefined): DeployRow[] {
  return (configs ?? []).map((config) => ({
    id: nextId('map'),
    connection: config.connection ?? '',
    jobName: config.jobName ?? '',
    appName: config.matches?.appName ?? '',
    environment: config.environment ?? '',
    imageRepo: config.imageRepo ?? '',
    exclude: (config.exclude ?? []).join(', '),
    repoPath: config.repoPath ?? '',
  }))
}

export function deployTargetsOfRows(rows: readonly DeployRow[]): DeployTargetConfig[] {
  const out: DeployTargetConfig[] = []
  for (const row of rows) {
    const jobName = row.jobName.trim()
    const environment = row.environment.trim()
    const imageRepo = row.imageRepo.trim().replace(/\/+$/, '')
    if (jobName === '' || environment === '' || imageRepo === '') continue
    const connection = row.connection.trim()
    const appName = row.appName.trim()
    const exclude = row.exclude.split(/[,，\s]+/).map((name) => name.trim()).filter((name) => name !== '')
    out.push({
      ...(connection === '' ? {} : { connection }),
      jobName,
      ...(appName === '' ? {} : { appNameParam: 'app_name', matches: { appName } }),
      environment,
      imageRepo,
      ...(exclude.length === 0 ? {} : { exclude }),
      ...(row.repoPath.trim() === '' ? {} : { repoPath: row.repoPath.trim() }),
    })
  }
  return out
}

/** 环境行校验 */
export function validateEnvRow(row: EnvRow, allNames: readonly string[]): string | null {
  const name = row.name.trim()
  if (name === '') return '环境名必填'
  if (allNames.filter((item) => item === name).length > 1) return `环境名重复：${name}`
  if (row.kubeContext.trim() === '') return 'kubeContext 必填（否则会查宿主机当前集群）'
  if (!CONTEXT_NAME_RE.test(row.kubeContext.trim())) return 'kubeContext 名称不合法'
  const namespaces = row.namespaces.split(/[,，\s]+/).map((ns) => ns.trim()).filter((ns) => ns !== '')
  if (namespaces.length === 0) return '至少填一个 namespace（不做全集群扫描）'
  for (const ns of namespaces) {
    if (!DNS_LABEL_RE.test(ns)) return `namespace 不合法：${ns}`
  }
  return null
}

/** 映射行校验 */
export function validateDeployRow(row: DeployRow, environmentNames: readonly string[]): string | null {
  if (row.jobName.trim() === '') return '任务名必填'
  if (row.environment.trim() === '') return '环境必填'
  if (!environmentNames.includes(row.environment.trim())) return `环境 "${row.environment.trim()}" 未定义`
  const repo = row.imageRepo.trim().replace(/\/+$/, '')
  if (repo === '') return '镜像仓库必填（用于自动发现服务）'
  if (!IMAGE_REPO_RE.test(repo)) return '镜像仓库格式不合法（应为 registry/path，不含 tag）'
  const exclude = row.exclude.split(/[,，\s]+/).map((name) => name.trim()).filter((name) => name !== '')
  for (const name of exclude) {
    if (!DNS_LABEL_RE.test(name)) return `exclude 里的 Deployment 名不合法：${name}`
  }
  return null
}

/** 整表校验（带行号） */
export function validateConfigRows(envRows: readonly EnvRow[], rows: readonly DeployRow[]): string | null {
  const names = envRows.map((row) => row.name.trim())
  for (let i = 0; i < envRows.length; i += 1) {
    const error = validateEnvRow(envRows[i], names)
    if (error !== null) return `环境第 ${i + 1} 行：${error}`
  }
  for (let i = 0; i < rows.length; i += 1) {
    const error = validateDeployRow(rows[i], names)
    if (error !== null) return `映射第 ${i + 1} 行：${error}`
  }
  return null
}

/** 插件页根 set：保留其它字段，只改 environments / deployTargets / kubectl */
export function deploySetOp(
  section: Record<string, unknown> | undefined,
  next: {
    environments: DeployEnvironmentConfig[]
    connectionEnvironments: Record<string, string>
    targets: DeployTargetConfig[]
    kubectl: DeployConfigPayload['kubectl']
  },
): { op: 'set'; path: string[]; value: Record<string, unknown> } {
  const base = section ?? {}
  return {
    op: 'set',
    path: [],
    value: {
      ...base,
      environments: next.environments,
      connectionEnvironments: next.connectionEnvironments,
      deployTargets: next.targets,
      kubectl: next.kubectl,
    },
  }
}

/** 连接 → 环境 表单行 */
export interface ConnEnvRow {
  id: string
  connection: string
  environment: string
}

export function emptyConnEnvRow(): ConnEnvRow {
  return { id: nextId('ce'), connection: '', environment: '' }
}

export function rowsOfConnectionEnvironments(map: Record<string, string> | undefined): ConnEnvRow[] {
  return Object.entries(map ?? {}).map(([connection, environment]) => ({
    id: nextId('ce'),
    connection,
    environment,
  }))
}

export function connectionEnvironmentsOfRows(rows: readonly ConnEnvRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    const connection = row.connection.trim()
    const environment = row.environment.trim()
    if (connection !== '' && environment !== '') out[connection] = environment
  }
  return out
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
  writable?: boolean
}

export function DeployTargetsSection({ configForm, writable = true }: DeployTargetsSectionProps) {
  const [envRows, setEnvRows] = useState<EnvRow[]>([])
  const [connEnvRows, setConnEnvRows] = useState<ConnEnvRow[]>([])
  const [legacyTargets, setLegacyTargets] = useState<DeployTargetConfig[]>([])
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
        setEnvRows(rowsOfEnvironments(value.environments as DeployEnvironmentConfig[] | undefined))
        setConnEnvRows(rowsOfConnectionEnvironments(value.connectionEnvironments as Record<string, string> | undefined))
        setLegacyTargets((value.deployTargets as DeployTargetConfig[] | undefined) ?? [])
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
        setEnvRows(rowsOfEnvironments(config.environments))
        setConnEnvRows(rowsOfConnectionEnvironments(config.connectionEnvironments))
        setLegacyTargets(config.targets ?? [])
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

  const patchEnv = (id: string, patch: Partial<EnvRow>) =>
    setEnvRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const patchConnEnv = (id: string, patch: Partial<ConnEnvRow>) =>
    setConnEnvRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))

  const save = async () => {
    setError(null)
    setMessage(null)
    const names = envRows.map((row) => row.name.trim())
    for (let i = 0; i < envRows.length; i += 1) {
      const errorText = validateEnvRow(envRows[i], names)
      if (errorText !== null) {
        setError(`环境第 ${i + 1} 行：${errorText}`)
        return
      }
    }
    const connectionEnvironments = connectionEnvironmentsOfRows(connEnvRows)
    for (const row of connEnvRows) {
      if (row.connection.trim() !== '' && row.environment.trim() !== '' && !names.includes(row.environment.trim())) {
        setError(`连接映射引用了未定义的环境：${row.environment}`)
        return
      }
    }
    setBusy(true)
    try {
      const environments = environmentsOfRows(envRows)
      const kubectlPayload = { ...kubectl, kubeconfig: kubectl.kubeconfig.trim() }
      if (configForm) {
        const section = (configForm.state.value ?? {}) as Record<string, unknown>
        const ok = await configForm.mutate([
          deploySetOp(section, { environments, connectionEnvironments, targets: legacyTargets, kubectl: kubectlPayload }),
        ])
        if (!ok) throw new Error('宿主拒绝了配置写入（可能已被他人修改，请重试）')
      } else {
        await updateDeployConfig({ environments, connectionEnvironments, targets: legacyTargets, kubectl: kubectlPayload })
      }
      setMessage(`已保存 ${environments.length} 个环境 / ${Object.keys(connectionEnvironments).length} 条连接映射${configForm ? '（插件重载后生效）' : ''}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const disabled = busy || !writable

  return (
    <div className="jenkins_deployCfg" data-dsh-jenkins-panel-deploy-cfg="">
      <div className="jenkins_connCardName">部署环境（全局）</div>
      <div className="jenkins_note" style={{ textAlign: 'left' }}>
        全局只配「集群环境」和「Jenkins 连接 → 环境」的对应关系；具体服务映射由插件在**每个会话**里
        从成功构建日志自动学习，不用在这里逐个写服务。kubeContext 必填，查询强制带 <code>--context</code>。
      </div>

      <div className="jenkins_deployCfgTitle" style={{ marginTop: 8 }}>环境</div>
      {envRows.map((row) => (
        <div className="jenkins_deployCfgRow" key={row.id}>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">名称</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.name} placeholder="ai-dx-test"
                onChange={(e) => patchEnv(row.id, { name: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">kubeContext</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.kubeContext} placeholder="ai-dx"
                onChange={(e) => patchEnv(row.id, { kubeContext: e.target.value })} disabled={disabled} />
            </span>
          </div>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">namespaces</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.namespaces} placeholder="infra（逗号分隔）"
                onChange={(e) => patchEnv(row.id, { namespaces: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">kubeconfig</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.kubeconfig} placeholder="（空=默认；也可填具体 .yaml）"
                onChange={(e) => patchEnv(row.id, { kubeconfig: e.target.value })} disabled={disabled} />
            </span>
          </div>
          <div className="jenkins_ops">
            <button type="button" className="jenkins_pillBtn jenkins_pillBtnDanger" disabled={disabled}
              onClick={() => setEnvRows((prev) => prev.filter((item) => item.id !== row.id))}>
              删除环境
            </button>
          </div>
        </div>
      ))}
      {envRows.length === 0 && (
        <div className="jenkins_deployCfgEmpty" data-dsh-jenkins-panel-env-empty="">
          还没有环境。环境 = kubeContext + namespaces（去哪个集群、哪些命名空间找）。
        </div>
      )}
      <div className="jenkins_ops">
        <button type="button" className="jenkins_pillBtn" disabled={disabled}
          onClick={() => setEnvRows((prev) => [...prev, emptyEnvRow()])}>
          添加环境
        </button>
      </div>

      <div className="jenkins_deployCfgTitle" style={{ marginTop: 12 }}>Jenkins 连接 → 环境</div>
      {connEnvRows.map((row) => (
        <div className="jenkins_deployCfgRow" key={row.id}>
          <div className="jenkins_connCardKv">
            <span className="jenkins_kvKey">连接</span>
            <span className="jenkins_connCardV">
              <input className="jenkins_textInput" value={row.connection} placeholder="ai-dx"
                onChange={(e) => patchConnEnv(row.id, { connection: e.target.value })} disabled={disabled} />
            </span>
            <span className="jenkins_kvKey">环境</span>
            <span className="jenkins_connCardV">
              <select className="jenkins_textInput" value={row.environment}
                onChange={(e) => patchConnEnv(row.id, { environment: e.target.value })} disabled={disabled}>
                <option value="">（选择环境）</option>
                {envRows.map((env) => (
                  <option key={env.id} value={env.name.trim()}>{env.name.trim() || '（未命名）'}</option>
                ))}
              </select>
            </span>
          </div>
          <div className="jenkins_ops">
            <button type="button" className="jenkins_pillBtn jenkins_pillBtnDanger" disabled={disabled}
              onClick={() => setConnEnvRows((prev) => prev.filter((item) => item.id !== row.id))}>
              删除映射
            </button>
          </div>
        </div>
      ))}
      {connEnvRows.length === 0 && (
        <div className="jenkins_deployCfgEmpty" data-dsh-jenkins-panel-connevv-empty="">
          还没有连接映射。一个 Jenkins 连接对应一个部署环境（例如 ai-dx → ai-dx-test）。
        </div>
      )}
      <div className="jenkins_ops">
        <button type="button" className="jenkins_pillBtn" disabled={disabled}
          onClick={() => setConnEnvRows((prev) => [...prev, emptyConnEnvRow()])}>
          添加连接映射
        </button>
      </div>

      <div className="jenkins_deployCfgTitle" style={{ marginTop: 12 }}>kubectl（全局设置，所有环境共用）</div>
      <div className="jenkins_connCardKv">
        <span className="jenkins_kvKey">kubectl</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.binary} placeholder="kubectl 路径"
            onChange={(e) => setKubectl({ ...kubectl, binary: e.target.value })} disabled={disabled} />
        </span>
        <span className="jenkins_kvKey">kubeconfig</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.kubeconfig} placeholder="（空=默认 ~/.kube/config；也可填具体 .yaml）"
            onChange={(e) => setKubectl({ ...kubectl, kubeconfig: e.target.value })} disabled={disabled} />
        </span>
        <span className="jenkins_kvKey">默认 context</span>
        <span className="jenkins_connCardV">
          <input className="jenkins_textInput" value={kubectl.context} placeholder="（空=由环境里的 kubeContext 决定）"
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
          {busy ? '保存中…' : '保存部署环境'}
        </button>
        {!writable && <span className="jenkins_opMessage" style={{ marginTop: 0 }}>当前环境不可写配置</span>}
      </div>

      {error !== null && <div className="jenkins_tnodeError">{error}</div>}
      {message !== null && <div className="jenkins_opMessage">{message}</div>}
    </div>
  )
}