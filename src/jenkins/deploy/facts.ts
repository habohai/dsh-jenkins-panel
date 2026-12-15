/**
 * 部署事实聚合（v2：环境实体 + 服务自动发现）
 *
 * 输入一次构建 → 输出「环境 / 本次构建部署了哪些服务 / 每个服务的镜像与 rollout /
 * 同仓库其它服务的 tag（谁没跟上或谁覆盖了谁）/ 可选 ancestry」。
 *
 * 关键设计（都是被真实数据逼出来的）：
 * - **环境**收敛 kube context + 命名空间范围；查询强制 `--context`，不依赖宿主机 current-context；
 * - **服务自动发现**：按 `imageRepo` 精确反查 Deployment，再用「本次构建的 tag」收敛目标；
 *   不再手写 Deployment 清单（taichu-studio 一次构建实际部署 5 个服务）；
 * - **isCurrent 用 tag 严格相等**：比 v1 的时间窗口更硬——发现阶段就是按 tag 分组的；
 * - rollout 从 Deployment status 推导（一次 list 即拿到），不为等 rollout 阻塞；
 * - 显式 `targets` 仅作为镜像不可发现时的兜底。
 *
 * 所有外部依赖（Jenkins client、kubectl、git）都是注入的，单测全 mock。
 */
import type { JenkinsClient } from '../client.js'
import { buildBranchOf, buildCommitOf, buildParamsOf } from '../build-meta.js'
import { resolveJob } from '../resolver.js'
import {
  deploymentImagesOf,
  isSameRepo,
  pickBuildTag,
  splitByBuildTag,
  type BuildWindow,
  type DeploymentImage,
  type KubeDeploymentLike,
  type KubeDeploymentList,
} from './discover.js'
import type { GitRunner } from './git.js'
import { parseKubectlJson, type KubectlRunner } from './kubectl.js'
import { parseTagTimestamp, sameCommit, tagBranchOf } from './tag.js'
import { matchDeployTargets } from './targets.js'
import { parseDeployLog, pickHint, type LogParseResult } from './learn.js'
import type {
  DeployCandidateFacts,
  DeployEnvironment,
  DeployHint,
  DeployFacts,
  DeploySiblingFacts,
  DeployTargetConfig,
  DeployTargetFacts,
  DeployTargetRef,
  RolloutState,
} from './types.js'

/** 聚合依赖（接线方在 apply 组装） */
export interface DeployFactsDeps {
  getClient: (connection?: string) => Promise<JenkinsClient>
  /** 显式配置的构建 → 部署映射（为空时本能力关闭） */
  targets: readonly DeployTargetConfig[]
  /** 部署环境（kube context + 命名空间范围） */
  environments: readonly DeployEnvironment[]
  kubectl: KubectlRunner
  git: GitRunner
  /** 配置里的默认 kube context（环境未指定时兜底；不推荐） */
  defaultContext?: string
  /** 连接 → 环境名（全局只配这个对应关系） */
  connectionEnvironments?: Record<string, string>
  /** 会话侧已学习的映射（v3） */
  hintsOfSession?: (sessionId: string) => DeployHint[]
  /** 保存会话侧映射 */
  saveHint?: (hint: DeployHint) => Promise<void>
  /** 拉构建日志（学习用；仅成功构建会调用） */
  getBuildLog?: (connection: string, jobName: string, buildNumber: number, tail: number) => Promise<string>
  now?: () => number
}

/** 调用入参（与 jenkins_build_wait 的入参习惯保持一致） */
export interface DeployFactsInput {
  connection?: string
  jobName: string
  buildNumber?: number
  /** 当前会话（会话侧映射按它隔离；缺省不读写会话映射） */
  sessionId?: string
  /** 给了才做 ancestry 判定 */
  branch?: string
  /** ancestry 判定所用本地仓库；缺省取配置里的 repoPath */
  repoPath?: string
}

/** tag 时间窗口容差（分钟级 tag 时间戳 vs 构建秒级时间戳） */
const TAG_EARLY_TOLERANCE_MS = 5 * 60 * 1000
const TAG_LATE_TOLERANCE_MS = 20 * 60 * 1000
/** 单次聚合最多查询的服务数（防止一次构建部署上百个 Deployment 时打爆 kubectl） */
const MAX_TARGETS = 20

/** rollout 结论推导（纯函数） */
export function rolloutStateOf(deployment: KubeDeploymentLike): {
  state: RolloutState
  replicas: number
  updated: number
  available: number
  ready: number
} {
  const replicas = typeof deployment.spec?.replicas === 'number' ? deployment.spec.replicas : 1
  const status = deployment.status ?? {}
  const updated = status.updatedReplicas ?? 0
  const available = status.availableReplicas ?? 0
  const ready = status.readyReplicas ?? 0
  const observed = status.observedGeneration ?? 0
  const generation = deployment.metadata?.generation ?? 0
  const progressing = status.conditions?.find((condition) => condition.type === 'Progressing')
  if (progressing?.status === 'False' && /ProgressDeadlineExceeded/i.test(progressing.reason ?? '')) {
    return { state: 'failed', replicas, updated, available, ready }
  }
  if (replicas === 0) return { state: 'complete', replicas, updated, available, ready }
  const complete = updated === replicas && available === replicas && ready === replicas && observed >= generation
  return { state: complete ? 'complete' : 'progressing', replicas, updated, available, ready }
}

/** Pod 汇总（纯函数） */
export function podSummaryOf(pods: KubeDeploymentList): {
  total: number
  running: number
  restarts: number
  worst: { name: string; phase: string; restarts: number } | null
  deployedAt: string | null
} {
  const items = (pods.items ?? []) as Array<{
    metadata?: { name?: string; creationTimestamp?: string }
    status?: { phase?: string; containerStatuses?: Array<{ restartCount?: number }> }
  }>
  let running = 0
  let restarts = 0
  let worst: { name: string; phase: string; restarts: number } | null = null
  let latest: string | null = null
  for (const pod of items) {
    const name = pod.metadata?.name ?? '(unnamed)'
    const phase = pod.status?.phase ?? 'Unknown'
    const podRestarts = (pod.status?.containerStatuses ?? []).reduce(
      (sum, status) => sum + (typeof status.restartCount === 'number' ? status.restartCount : 0),
      0,
    )
    if (phase === 'Running') running += 1
    restarts += podRestarts
    const candidate = { name, phase, restarts: podRestarts }
    if (
      worst === null ||
      candidate.restarts > worst.restarts ||
      (candidate.restarts === worst.restarts && worst.phase === 'Running' && candidate.phase !== 'Running')
    ) {
      worst = candidate
    }
    const created = pod.metadata?.creationTimestamp
    if (typeof created === 'string' && (latest === null || created > latest)) latest = created
  }
  return { total: items.length, running, restarts, worst, deployedAt: latest }
}

/** 构建时间窗口；缺时间戳返回 undefined（无法判定 tag） */
export function buildWindowOf(
  info: { timestamp?: number; duration?: number; building?: boolean },
  now: number,
): BuildWindow | undefined {
  if (typeof info.timestamp !== 'number' || info.timestamp <= 0) return undefined
  const end = info.building === true || typeof info.duration !== 'number' ? now : info.timestamp + info.duration
  return { start: info.timestamp, end: Math.max(end, info.timestamp) }
}

/**
 * 「当前线上是不是这次构建部署的」判定（显式 targets 兜底路径使用）：
 * 1. 构建 commit 与镜像 commit 直接相等 → true；
 * 2. tag 的分支 + 时间戳落在构建窗口内 → true；
 * 3. 时间戳存在但在窗口外 → false（已被覆盖）；
 * 4. 其余 → null。
 */
export function currentVerdict(input: {
  imageCommit: string | null
  tag: string
  buildBranch: string | null
  pipelineCommit: string | null
  window: BuildWindow | undefined
}): { isCurrent: boolean | null; evidence: 'commit' | 'tag-window' | 'none' } {
  if (input.imageCommit !== null && sameCommit(input.pipelineCommit, input.imageCommit)) {
    return { isCurrent: true, evidence: 'commit' }
  }
  const window = input.window
  if (window === undefined) return { isCurrent: null, evidence: 'none' }
  const tagTime = parseTagTimestamp(input.tag)
  if (tagTime === null) return { isCurrent: null, evidence: 'none' }
  const tagBranch = tagBranchOf(input.tag)
  if (tagBranch !== null && input.buildBranch !== null && tagBranch !== input.buildBranch) {
    return { isCurrent: null, evidence: 'none' }
  }
  const within =
    tagTime >= window.start - TAG_EARLY_TOLERANCE_MS && tagTime <= window.end + TAG_LATE_TOLERANCE_MS
  return { isCurrent: within, evidence: 'tag-window' }
}

/** 一条构建的部署事实 */
export async function collectDeployFacts(deps: DeployFactsDeps, input: DeployFactsInput): Promise<DeployFacts> {
  const warnings: string[] = []
  const client = await deps.getClient(input.connection)
  const resolvedJob = await resolveJob(client, input.jobName)
  if (!resolvedJob.resolved || resolvedJob.fullName === undefined) throw new Error(resolvedJob.message)
  const fullName = resolvedJob.fullName

  const connection = input.connection ?? ''
  /** 构建已被 Jenkins 清理（Discard old builds）时的事实：不抛错，返回明确告警 */
  const goneFacts = (number: number | undefined): DeployFacts => ({
    configured: false,
    environment: null,
    mappingSource: null,
    needsConfig: false,
    candidates: [],
    build: {
      connection,
      jobName: fullName,
      buildNumber: number ?? null,
      result: null,
      commit: null,
      pipelineCommit: null,
      branch: null,
    },
    targets: [],
    siblings: [],
    warnings: [`构建 ${fullName}#${number ?? '?'} 在 Jenkins 上已不存在（可能被清理策略删除），无法读取部署事实`],
  })
  const isGone = (err: unknown): boolean => /未找到|404|not found/i.test(err instanceof Error ? err.message : String(err))

  let buildNumber = input.buildNumber
  if (buildNumber === undefined) {
    try {
      buildNumber = (await client.getBuildStatus(fullName)).number
    } catch (err) {
      if (isGone(err)) return goneFacts(buildNumber)
      throw err
    }
  }
  let info
  try {
    info = await client.getBuildInfo(fullName, buildNumber)
  } catch (err) {
    if (isGone(err)) return goneFacts(buildNumber)
    throw err
  }
  const params = buildParamsOf(info)
  const pipelineCommit = buildCommitOf(info)
  const branch = input.branch ?? buildBranchOf(info, params)
  const window = buildWindowOf(info, deps.now?.() ?? Date.now())
  const appName = typeof params.app_name === 'string' && params.app_name !== '' ? params.app_name : null

  const build = {
    connection,
    jobName: fullName,
    buildNumber: buildNumber ?? null,
    result: info.result ?? null,
    commit: null as string | null,
    pipelineCommit,
    branch,
    ...(info.url === undefined ? {} : { url: info.url }),
  }

  const empty = (patch: Partial<DeployFacts> = {}): DeployFacts => ({
    configured: false,
    environment: null,
    mappingSource: null,
    needsConfig: false,
    candidates: [],
    build,
    targets: [],
    siblings: [],
    warnings,
    ...patch,
  })

  // ① 会话侧映射优先（用户确认 > 日志学习）
  const sessionHint = input.sessionId === undefined
    ? undefined
    : deps.hintsOfSession?.(input.sessionId)?.find((hint) =>
        hint.connection === connection &&
        hint.jobName === fullName &&
        (hint.appName ?? null) === appName,
      ) ?? deps.hintsOfSession?.(input.sessionId)?.find((hint) =>
        hint.connection === connection &&
        hint.jobName === fullName &&
        hint.appName === null,
      )

  // ② 全局旧配置（兼容）
  const matched = matchDeployTargets(deps.targets, { connection, jobName: fullName, params })

  let imageRepo: string | null = sessionHint?.imageRepo ?? null
  let exclude: string[] = []
  let environmentName: string | null = sessionHint?.environment ?? null
  let mappingSource: DeployFacts['mappingSource'] = sessionHint === undefined
    ? null
    : sessionHint.confidence === 'confirmed' ? 'session-confirmed' : 'session-log'
  let candidates: DeployCandidateFacts[] = []
  let needsConfig = false

  if (sessionHint !== undefined && environmentName === null) {
    environmentName = resolveEnvName(deps, connection) ?? deps.environments[0]?.name ?? null
  }

  // ③ 没有会话映射：全局旧配置命中则用它
  if (imageRepo === null && matched.length > 0) {
    const first = matched[0]
    if (first.imageRepo !== undefined && first.imageRepo !== '') {
      imageRepo = first.imageRepo
      exclude = first.exclude ?? []
      environmentName = first.environment ?? resolveEnvName(deps, connection) ?? deps.environments[0]?.name ?? null
      mappingSource = 'global'
    } else if (first.targets !== undefined && first.targets.length > 0) {
      // 显式 targets 兜底路径（完全按配置查，不发现）
      const env = deps.environments.find((item) => item.name === (first.environment ?? resolveEnvName(deps, connection)))
      if (env === undefined) {
        warnings.push(`全局映射引用了不存在的环境 "${first.environment ?? ''}"`)
        return empty({ configured: true, environment: null })
      }
      const contextName = env.kubeContext.trim()
      const check = await deps.kubectl.ensureContext(contextName)
      if (!check.ok) {
        warnings.push(`环境 ${env.name} 的 kube context ${contextName} 不可用：${check.message}`)
        return empty({ configured: true, environment: env.name })
      }
      const kubeTarget = { context: contextName, ...(env.kubeconfig === undefined || env.kubeconfig === '' ? {} : { kubeconfig: env.kubeconfig }) }
      const targets: DeployTargetFacts[] = []
      for (const target of first.targets) {
        targets.push(
          await factsOfExplicitTarget(deps, first, target, { pipelineCommit, buildBranch: branch, window, contextName, kubeTarget }, warnings),
        )
      }
      build.commit = targets.find((target) => target.commit !== null)?.commit ?? null
      return { configured: true, environment: env.name, mappingSource: 'global', needsConfig: false, candidates: [], build, targets, siblings: [], warnings }
    }
  }

  // ④ 仍然没有：只有成功构建才从日志学习
  if (imageRepo === null && input.sessionId !== undefined && info.result === 'SUCCESS' && deps.getBuildLog !== undefined && buildNumber !== null) {
    try {
      const log = await deps.getBuildLog(connection, fullName, buildNumber, 600)
      // 注意：不能按 pipelineCommit 过滤——ai-dx 构建的是流水线仓库，应用 commit 只在镜像 tag 里
      const parsed: LogParseResult = parseDeployLog(log, { branch })
      candidates = parsed.candidates.map((candidate) => ({
        imageRepo: candidate.imageRepo,
        tag: candidate.tag,
        commit: candidate.commit,
        namespace: candidate.namespace,
        deployments: candidate.deployments,
        environmentToken: candidate.environmentToken,
      }))
      const picked = pickHint(parsed)
      if (picked !== null) {
        imageRepo = picked.imageRepo
        environmentName = pickEnvByToken(deps, picked.environmentToken, connection)
        needsConfig = false
        mappingSource = 'session-log'
        if (deps.saveHint !== undefined && environmentName !== null) {
          await deps.saveHint({
            sessionId: input.sessionId,
            connection,
            jobName: fullName,
            appName,
            imageRepo: picked.imageRepo,
            environment: environmentName,
            namespace: picked.namespace,
            deployments: picked.deployments,
            buildNumber,
            tag: picked.tag,
            confidence: 'log',
            learnedAt: deps.now?.() ?? Date.now(),
          })
        }
      } else if (parsed.candidates.length > 0) {
        needsConfig = true
        warnings.push(`从构建日志识别到 ${parsed.candidates.length} 个候选镜像仓库，无法唯一确定；请确认后保存到会话映射`)
      } else {
        warnings.push('构建日志里没有找到镜像仓库/部署信息（可能不是部署类任务）')
      }
    } catch (err) {
      warnings.push(`读取构建日志失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ⑤ 没有任何可用的镜像仓库：返回未配置（而非猜一个）
  if (imageRepo === null) {
    if (needsConfig) return empty({ needsConfig: true, candidates })
    warnings.push(
      deps.targets.length === 0 && deps.hintsOfSession === undefined
        ? '未配置部署映射：本能力关闭'
        : '没有可用的部署映射（会话侧未学习到，全局也未配置；仅成功构建会自动学习）',
    )
    return empty()
  }

  // ⑥ 解析环境 + context，开始按镜像仓库发现服务
  const env = deps.environments.find((item) => item.name === environmentName)
  if (env === undefined) {
    warnings.push(`找不到环境 "${environmentName ?? ''}"：请检查 environments / connectionEnvironments`)
    return empty({ configured: true })
  }
  const contextName = env.kubeContext.trim() === '' ? (deps.defaultContext ?? '') : env.kubeContext.trim()
  if (contextName === '') {
    warnings.push(`环境 ${env.name} 没有 kubeContext：拒绝查询（避免用宿主机当前集群）`)
    return empty({ configured: true, environment: env.name })
  }
  const check = await deps.kubectl.ensureContext(contextName)
  if (!check.ok) {
    warnings.push(`环境 ${env.name} 的 kube context ${contextName} 不可用：${check.message}`)
    return empty({ configured: true, environment: env.name })
  }
  const kubeTarget = { context: contextName, ...(env.kubeconfig === undefined || env.kubeconfig === '' ? {} : { kubeconfig: env.kubeconfig }) }

  const targetConfig: DeployTargetConfig = {
    connection,
    jobName: fullName,
    ...(appName === null ? {} : { appNameParam: 'app_name', matches: { appName } }),
    environment: env.name,
    imageRepo,
  }
  // 快路径：会话已学到 Deployment 清单且列表缓存未命中时，直接按名字并行取；
  // 同时后台预热 namespace 列表缓存，下一次刷新即可恢复完整发现（含 siblings）。
  let images: DeploymentImage[]
  const hintNames = sessionHint?.deployments ?? []
  const hintNamespace = sessionHint?.namespace ?? null
  if (
    imageRepo !== null &&
    hintNames.length > 0 &&
    hintNamespace !== null &&
    env.namespaces.includes(hintNamespace) &&
    deps.kubectl.cachedDeploys?.(hintNamespace, kubeTarget) === undefined
  ) {
    images = await directImages(deps, hintNamespace, hintNames, imageRepo, kubeTarget)
    // 不 await：仅预热缓存，不阻塞本次返回
    void deps.kubectl.listDeploys(hintNamespace, kubeTarget)
  } else {
    images = await discoverImages(deps, targetConfig, env, kubeTarget, warnings)
  }
  const buildTag = pickBuildTag(images, { branch, window, earlyMs: TAG_EARLY_TOLERANCE_MS, lateMs: TAG_LATE_TOLERANCE_MS })
  if (buildTag === null && images.length > 0) {
    const tags = [...new Set(images.map((image) => image.tag).filter((tag) => tag !== ''))].slice(0, 8)
    warnings.push(
      `无法确定本次构建在环境 ${env.name} 的 tag（构建缺少时间戳，或 tag 与分支/时间不匹配）；当前仓库 tag：${tags.join(', ') || '无'}`,
    )
  }
  const { targets: hit, siblings: rest } = splitByBuildTag(images, buildTag, exclude)
  // 每个目标的 rollout/Pod 查询并行（kubectl 是独立子进程，串行会累加延迟）
  const factsTargets = await Promise.all(
    hit.slice(0, MAX_TARGETS).map((image) =>
      factsOfDiscovered(deps, connection, env.name, contextName, kubeTarget, image, { rollout: true }, warnings),
    ),
  )
  if (hit.length > MAX_TARGETS) warnings.push(`目标超过 ${MAX_TARGETS} 个，已截断（其余请单独查询）`)
  const siblings: DeploySiblingFacts[] = rest.map((image) => ({
    namespace: image.namespace,
    deployment: image.deployment,
    tag: image.tag,
    commit: image.commit,
    image: image.image,
  }))
  if (buildTag !== null && hit.length === 0) warnings.push(`环境 ${env.name} 里没有 Deployment 使用本次构建的 tag ${buildTag}`)

  build.commit = factsTargets.find((target) => target.commit !== null)?.commit ?? null

  const facts: DeployFacts = {
    configured: true,
    environment: env.name,
    mappingSource,
    needsConfig: false,
    candidates: [],
    build,
    targets: factsTargets,
    siblings,
    warnings,
  }

  if (input.branch !== undefined) {
    const repoPath = input.repoPath ?? matched.find((item) => item.repoPath !== undefined)?.repoPath
    if (repoPath === undefined) {
      warnings.push('未提供 repoPath 且配置里没有 repoPath：跳过 ancestry 判定')
    } else if (build.commit === null) {
      warnings.push('无法确定本次构建的应用 commit：跳过 ancestry 判定')
    } else {
      const result = await deps.git.isAncestor({ repoPath, commit: build.commit, branch: input.branch })
      facts.ancestry = { branch: input.branch, remote: 'origin', checkedIn: repoPath, isAncestor: result.isAncestor }
      if (result.isAncestor === null) warnings.push(`ancestry 无法判定：${result.reason ?? '未知原因'}`)
    }
  }

  return facts
}

/** 连接 → 环境名（全局配置） */
function resolveEnvName(deps: DeployFactsDeps, connection: string): string | null {
  const mapped = deps.connectionEnvironments?.[connection]
  if (mapped !== undefined && mapped !== '') return mapped
  // 大小写不敏感兜底
  for (const [key, value] of Object.entries(deps.connectionEnvironments ?? {})) {
    if (key.toLowerCase() === connection.toLowerCase() && value !== '') return value
  }
  return null
}

/** 用日志里的环境线索匹配环境（按 name 或 kubeContext；匹配不上再用连接默认） */
function pickEnvByToken(deps: DeployFactsDeps, token: string | null, connection: string): string | null {
  if (token !== null && token !== '') {
    const hit = deps.environments.find((env) => env.name === token || env.kubeContext === token)
    if (hit !== undefined) return hit.name
  }
  return resolveEnvName(deps, connection) ?? deps.environments[0]?.name ?? null
}

/** 列出环境命名空间下属于该镜像仓库的 Deployment */
async function discoverImages(
  deps: DeployFactsDeps,
  config: DeployTargetConfig,
  env: DeployEnvironment,
  kubeTarget: { context: string; kubeconfig?: string },
  warnings: string[],
): Promise<DeploymentImage[]> {
  if (env.namespaces.length === 0) {
    warnings.push(`环境 ${env.name} 没有配置 namespaces：拒绝全集群扫描`)
    return []
  }
  const repo = config.imageRepo ?? ''
  if (repo === '') {
    warnings.push('镜像仓库为空：无法发现服务')
    return []
  }
  // 多 namespace 并行查询（Rancher context 单次 discovery 很慢，串行会翻倍）
  const chunks = await Promise.all(env.namespaces.map(async (namespace) => {
    const listed = await deps.kubectl.listDeploys(namespace, kubeTarget)
    if (!listed.ok) {
      warnings.push(`环境 ${env.name} 列 Deployment（${namespace}）失败：${listed.message}`)
      return [] as DeploymentImage[]
    }
    const parsed = parseKubectlJson<KubeDeploymentList>(listed.stdout)
    if (parsed === undefined) {
      warnings.push(`环境 ${env.name}（${namespace}）的 Deployment 列表不是合法 JSON`)
      return [] as DeploymentImage[]
    }
    const found = deploymentImagesOf(namespace, parsed).filter((image) => isSameRepo(image.image, repo))
    if (found.length === 0) {
      warnings.push(`环境 ${env.name}（${namespace}）没有镜像仓库为 ${repo} 的 Deployment`)
    }
    return found
  }))
  return chunks.flat()
}

/** 快路径：按会话日志学到的 Deployment 名直接并行取（不列整个 namespace） */
async function directImages(
  deps: DeployFactsDeps,
  namespace: string,
  names: readonly string[],
  repo: string,
  kubeTarget: { context: string; kubeconfig?: string },
): Promise<DeploymentImage[]> {
  const results = await Promise.all(names.map(async (name) => {
    const detail = await deps.kubectl.getDeploy(namespace, name, kubeTarget)
    if (!detail.ok) return undefined
    const deployment = parseKubectlJson<KubeDeploymentLike>(detail.stdout)
    if (deployment === undefined) return undefined
    return deploymentImagesOf(namespace, { items: [deployment] }, undefined)
      .filter((image) => isSameRepo(image.image, repo))[0]
  }))
  return results.filter((image): image is DeploymentImage => image !== undefined)
}

/** 自动发现出的目标：tag 即本次构建（证据 'tag'），再补 rollout / Pod 汇总 */
async function factsOfDiscovered(
  deps: DeployFactsDeps,
  connection: string,
  environmentName: string,
  contextName: string,
  kubeTarget: { context: string; kubeconfig?: string },
  image: DeploymentImage,
  options: { rollout: boolean },
  warnings: string[],
): Promise<DeployTargetFacts> {
  const base: DeployTargetFacts = {
    connection,
    environment: environmentName,
    cluster: contextName,
    namespace: image.namespace,
    deployment: image.deployment,
    image: image.image,
    tag: image.tag,
    commit: image.commit,
    digest: null,
    rollout: { state: 'unknown', updatedReplicas: 0, availableReplicas: 0, readyReplicas: 0, replicas: 0 },
    pods: { total: 0, running: 0, restarts: 0, worst: null },
    deployedAt: null,
    isCurrent: true,
    isCurrentEvidence: 'tag',
  }
  if (!options.rollout) return base

  // 列表查询已经把 Deployment 本体带回来了，优先复用，省掉每个目标一次 get deploy
  let deployment = image.raw
  if (deployment === undefined) {
    const detail = await deps.kubectl.getDeploy(image.namespace, image.deployment, kubeTarget)
    if (!detail.ok) {
      warnings.push(`目标 ${image.namespace}/${image.deployment}：${detail.message}`)
      return base
    }
    deployment = parseKubectlJson<KubeDeploymentLike>(detail.stdout)
    if (deployment === undefined) {
      warnings.push(`目标 ${image.namespace}/${image.deployment}：kubectl 输出不是合法 JSON`)
      return base
    }
  }
  return { ...base, ...(await metricsOf(deps, image.namespace, deployment, kubeTarget, warnings)) }
}

/** 显式配置的目标：仍按 v1 口径（commit / tag 窗口）判定 isCurrent */
async function factsOfExplicitTarget(
  deps: DeployFactsDeps,
  config: DeployTargetConfig,
  target: DeployTargetRef,
  context: {
    pipelineCommit: string | null
    buildBranch: string | null
    window: BuildWindow | undefined
    contextName: string
    kubeTarget: { context: string; kubeconfig?: string }
  },
  warnings: string[],
): Promise<DeployTargetFacts> {
  const base: DeployTargetFacts = {
    connection: config.connection ?? '',
    environment: config.environment ?? '',
    cluster: context.contextName,
    namespace: target.namespace,
    deployment: target.deployment,
    ...(target.container === undefined ? {} : { container: target.container }),
    image: '',
    tag: '',
    commit: null,
    digest: null,
    rollout: { state: 'unknown', updatedReplicas: 0, availableReplicas: 0, readyReplicas: 0, replicas: 0 },
    pods: { total: 0, running: 0, restarts: 0, worst: null },
    deployedAt: null,
    isCurrent: null,
    isCurrentEvidence: 'none',
  }
  const detail = await deps.kubectl.getDeploy(target.namespace, target.deployment, context.kubeTarget)
  if (!detail.ok) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：${detail.message}`)
    return base
  }
  const deployment = parseKubectlJson<KubeDeploymentLike>(detail.stdout)
  if (deployment === undefined) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：kubectl 输出不是合法 JSON`)
    return base
  }
  const images = deploymentImagesOf(target.namespace, { items: [deployment] }, target.container)
  const image = images[0]
  if (image === undefined) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：没有可用镜像`)
    return base
  }
  const verdict = currentVerdict({
    imageCommit: image.commit,
    tag: image.tag,
    buildBranch: context.buildBranch,
    pipelineCommit: context.pipelineCommit,
    window: context.window,
  })
  if (verdict.isCurrent === false) {
    warnings.push(`目标 ${target.namespace}/${target.deployment} 已被后续部署覆盖：当前 ${image.tag || '未知镜像'}`)
  }
  const metrics = await metricsOf(deps, target.namespace, deployment, context.kubeTarget, warnings)
  return {
    ...base,
    image: image.image,
    tag: image.tag,
    commit: image.commit,
    isCurrent: verdict.isCurrent,
    isCurrentEvidence: verdict.evidence,
    ...metrics,
  }
}

/** rollout + Pod 汇总（可选：rollout=false 时只返回 base） */
async function metricsOf(
  deps: DeployFactsDeps,
  namespace: string,
  deployment: KubeDeploymentLike,
  kubeTarget: { context: string; kubeconfig?: string },
  warnings: string[],
): Promise<{
  rollout: DeployTargetFacts['rollout']
  pods: DeployTargetFacts['pods']
  deployedAt: string | null
  digest: string | null
}> {
  const rollout = rolloutStateOf(deployment)
  const name = deployment.metadata?.name ?? ''
  let pods: DeployTargetFacts['pods'] = { total: 0, running: 0, restarts: 0, worst: null }
  let deployedAt: string | null = null
  const labels = deployment.spec?.selector?.matchLabels
  const selector = labels === undefined
    ? undefined
    : Object.entries(labels).filter(([key, value]) => key !== '' && value !== '').map(([key, value]) => `${key}=${value}`).join(',')
  if (selector === undefined || selector === '') {
    warnings.push(`目标 ${namespace}/${name}：Deployment 没有 selector，跳过 Pod 汇总`)
  } else {
    const podsResult = await deps.kubectl.getPods(namespace, selector, kubeTarget)
    if (!podsResult.ok) {
      warnings.push(`目标 ${namespace}/${name} 的 Pod 列表：${podsResult.message}`)
    } else {
      const list = parseKubectlJson<KubeDeploymentList>(podsResult.stdout)
      if (list === undefined) {
        warnings.push(`目标 ${namespace}/${name}：Pod 输出不是合法 JSON`)
      } else {
        const summary = podSummaryOf(list)
        pods = { total: summary.total, running: summary.running, restarts: summary.restarts, worst: summary.worst }
        deployedAt = summary.deployedAt
      }
    }
  }
  return {
    rollout: {
      state: rollout.state,
      updatedReplicas: rollout.updated,
      availableReplicas: rollout.available,
      readyReplicas: rollout.ready,
      replicas: rollout.replicas,
    },
    pods,
    deployedAt,
    digest: null,
  }
}