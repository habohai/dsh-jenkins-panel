/**
 * 部署事实聚合（部署事实 v1；需求 §5 T1、§9 边界条件）
 *
 * 输入一次构建 → 输出「部署目标 / 当前镜像 / rollout / Pod 稳定性 / 是否当前线上版本 /
 * ancestry」。所有外部依赖（Jenkins client、kubectl、git）都是注入的，单测全 mock。
 *
 * 设计取舍（需求 §13 要求记录）：
 * - **rollout 结论从 Deployment status 推导**，而不是调 `kubectl rollout status`：
 *   `get deploy -o json` 一次调用即可拿到 updated/available/ready/observedGeneration 与
 *   Progressing 条件，天然有界、不会因为「等 rollout 完成」把工具卡到超时；白名单里仍保留
 *   `rollout status` 供 v2 按需使用。
 * - **isCurrent 只比较 commit 前 7 位**：集群里能确定读到的是镜像 tag，构建侧能确定读到的是
 *   Git BuildData；两者都拿不到时返回 null（不猜）。
 */
import type { JenkinsClient } from '../client.js'
import { buildBranchOf, buildCommitOf, buildParamsOf } from '../build-meta.js'
import { resolveJob } from '../resolver.js'
import type { GitRunner } from './git.js'
import type { KubectlRunner } from './kubectl.js'
import { parseKubectlJson } from './kubectl.js'
import {
  digestOfImage,
  parseCommitFromTag,
  parseTagTimestamp,
  sameCommit,
  tagBranchOf,
  tagOfImage,
} from './tag.js'
import { matchDeployTargets } from './targets.js'
import type {
  DeployFacts,
  DeployTargetConfig,
  DeployTargetFacts,
  DeployTargetRef,
  RolloutState,
} from './types.js'

/**
 * 判断「镜像 tag 是不是这次构建打的」的时间窗口：
 * tag 时间戳（+08 分钟精度）落在 `[构建开始 - 5min, 构建结束 + 20min]` 内，且分支一致。
 * 为什么需要窗口：ai-dx 的 Jenkins 构建的是**流水线仓库**，Git BuildData 里的 commit
 * 与应用 commit 不同，无法用 commit 直接比对；tag 里的分支+时间是可用的最强信号。
 */
const TAG_EARLY_TOLERANCE_MS = 5 * 60 * 1000
const TAG_LATE_TOLERANCE_MS = 20 * 60 * 1000

/** 聚合依赖（接线方在 apply 组装） */
export interface DeployFactsDeps {
  getClient: (connection?: string) => Promise<JenkinsClient>
  /** 显式配置的构建 → 目标映射（为空时本能力关闭） */
  targets: readonly DeployTargetConfig[]
  kubectl: KubectlRunner
  git: GitRunner
  /** 配置里的默认 kube context（目标未配 kubeContext 时使用） */
  defaultContext?: string
  now?: () => number
}

/** 调用入参（与 jenkins_build_wait 的入参习惯保持一致） */
export interface DeployFactsInput {
  connection?: string
  jobName: string
  buildNumber?: number
  /** 给了才做 ancestry 判定 */
  branch?: string
  /** ancestry 判定所用本地仓库；缺省取配置里的 repoPath */
  repoPath?: string
}

/** Kubernetes Deployment 的读取面（只声明用到的字段） */
interface KubeDeployment {
  metadata?: { name?: string; generation?: number; creationTimestamp?: string }
  spec?: {
    replicas?: number
    selector?: { matchLabels?: Record<string, string> }
    template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } }
  }
  status?: {
    observedGeneration?: number
    replicas?: number
    updatedReplicas?: number
    readyReplicas?: number
    availableReplicas?: number
    unavailableReplicas?: number
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>
  }
}

/** Kubernetes PodList 的读取面 */
interface KubePodList {
  items?: Array<{
    metadata?: { name?: string; creationTimestamp?: string }
    status?: { phase?: string; containerStatuses?: Array<{ restartCount?: number }> }
  }>
}

/** rollout 结论推导（纯函数，可单测） */
export function rolloutStateOf(deployment: KubeDeployment): { state: RolloutState; replicas: number; updated: number; available: number; ready: number } {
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

/** Pod 汇总（纯函数）：总数 / Running 数 / 重启总数 / 最差的一个 / 最新创建时间 */
export function podSummaryOf(pods: KubePodList): {
  total: number
  running: number
  restarts: number
  worst: { name: string; phase: string; restarts: number } | null
  deployedAt: string | null
} {
  const items = pods.items ?? []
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

/** 从 Deployment 取主容器镜像（container 指定优先；缺省第一个） */
function imageOfDeployment(
  deployment: KubeDeployment,
  container: string | undefined,
  warnings: string[],
  target: DeployTargetRef,
): { image: string; containerName: string | undefined } {
  const containers = deployment.spec?.template?.spec?.containers ?? []
  if (containers.length === 0) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：Deployment 没有容器定义`)
    return { image: '', containerName: undefined }
  }
  if (container !== undefined) {
    const matched = containers.find((item) => item.name === container)
    if (matched?.image !== undefined) return { image: matched.image, containerName: matched.name }
    warnings.push(`目标 ${target.namespace}/${target.deployment}：未找到容器 "${container}"，已回退主容器`)
  }
  const first = containers[0]
  if (first?.image === undefined) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：主容器没有镜像字段`)
    return { image: '', containerName: first?.name }
  }
  return { image: first.image, containerName: first?.name }
}

/** selector → `k=v,k2=v2`（无效/缺失返回 undefined） */
function selectorOf(deployment: KubeDeployment): string | undefined {
  const labels = deployment.spec?.selector?.matchLabels
  if (labels === undefined) return undefined
  const parts = Object.entries(labels)
    .filter(([key, value]) => key !== '' && value !== '')
    .map(([key, value]) => `${key}=${value}`)
  return parts.length === 0 ? undefined : parts.join(',')
}

/** 一条构建的部署事实（无匹配目标时是 configured=false + warnings，不是抛错） */
export async function collectDeployFacts(deps: DeployFactsDeps, input: DeployFactsInput): Promise<DeployFacts> {
  const warnings: string[] = []
  const client = await deps.getClient(input.connection)
  const resolved = await resolveJob(client, input.jobName)
  if (!resolved.resolved || resolved.fullName === undefined) throw new Error(resolved.message)
  const fullName = resolved.fullName

  let buildNumber = input.buildNumber
  if (buildNumber === undefined) {
    const latest = await client.getBuildStatus(fullName)
    buildNumber = latest.number
  }
  const info = await client.getBuildInfo(fullName, buildNumber)
  const params = buildParamsOf(info)
  const pipelineCommit = buildCommitOf(info)
  const branch = input.branch ?? buildBranchOf(info, params)
  const connection = input.connection ?? ''

  const matched = matchDeployTargets(deps.targets, { connection, jobName: fullName, params })
  const build = {
    connection,
    jobName: fullName,
    buildNumber: buildNumber ?? null,
    result: info.result ?? null,
    // 应用 commit 由目标镜像反推（见 targets）；先占位，聚合完再回填
    commit: null as string | null,
    pipelineCommit,
    branch,
    ...(info.url === undefined ? {} : { url: info.url }),
  }

  if (matched.length === 0) {
    warnings.push(
      deps.targets.length === 0
        ? '未配置 deployTargets：本能力关闭'
        : `构建没有匹配的部署目标（检查 deployTargets 的 connection/jobName/matches 配置）`,
    )
    return { configured: false, build, targets: [], warnings }
  }

  const window = buildWindowOf(info, deps.now?.() ?? Date.now())
  const targets: DeployTargetFacts[] = []
  for (const config of matched) {
    const resolved = await resolveContext(deps, config, warnings)
    for (const target of config.targets) {
      targets.push(
        await factsOfTarget(
          deps,
          config,
          target,
          { pipelineCommit, buildBranch: branch, window, contextName: resolved.name, contextBlocked: resolved.blocked },
          warnings,
        ),
      )
    }
  }
  // 应用 commit：优先取「确认是本次构建部署」的目标，其次任一带 commit 的目标
  const current = targets.find((target) => target.isCurrent === true && target.commit !== null)
  const anyCommitted = targets.find((target) => target.commit !== null)
  build.commit = current?.commit ?? anyCommitted?.commit ?? null

  const facts: DeployFacts = { configured: true, build, targets, warnings }

  if (input.branch !== undefined) {
    const repoPath = input.repoPath ?? matched.find((config) => config.repoPath !== undefined)?.repoPath
    if (repoPath === undefined) {
      warnings.push('未提供 repoPath 且配置里没有 repoPath：跳过 ancestry 判定')
    } else if (build.commit === null) {
      warnings.push('无法确定本次构建的应用 commit：跳过 ancestry 判定')
    } else {
      const result = await deps.git.isAncestor({ repoPath, commit: build.commit, branch: input.branch })
      facts.ancestry = {
        branch: input.branch,
        remote: 'origin',
        checkedIn: repoPath,
        isAncestor: result.isAncestor,
      }
      if (result.isAncestor === null) warnings.push(`ancestry 无法判定：${result.reason ?? '未知原因'}`)
    }
  }

  return facts
}

/** 单个目标的部署事实（kubectl 失败也返回条目 + 告警，便于面板定位是哪个目标） */
/**
 * 解析该组目标要查询的 kube context（集群）：
 * 1. 目标上显式 `kubeContext` 优先；
 * 2. 否则用 `kubectl.context` 默认值；
 * 3. 都没有 → 按宿主机 current-context 查询，并给**显式 warning**（可能查错集群）；
 * 4. 显式 context 必须存在于 kubeconfig，否则只告警不查询（绝不静默回退）。
 */
async function resolveContext(
  deps: DeployFactsDeps,
  config: DeployTargetConfig,
  warnings: string[],
): Promise<{ name: string | null; blocked: boolean }> {
  const explicit = config.kubeContext?.trim() ?? ''
  const name = explicit !== '' ? explicit : (deps.defaultContext ?? '')
  if (name === '') {
    warnings.push('未配置 kubeContext：按宿主机 current-context 查询，可能与预期集群不符（建议显式配置）')
    return { name: null, blocked: false }
  }
  const check = await deps.kubectl.ensureContext(name)
  if (!check.ok) {
    warnings.push(`kube context ${name} 不可用：${check.message}`)
    // 显式指定却不存在：不查询、不回退（否则会把别的集群的事实当成这个集群的）
    return { name, blocked: true }
  }
  return { name, blocked: false }
}

/** 构建时间窗口（用于 tag 时间比对）；缺时间戳时返回 undefined（无法判定） */
export function buildWindowOf(
  info: { timestamp?: number; duration?: number; building?: boolean },
  now: number,
): { start: number; end: number } | undefined {
  if (typeof info.timestamp !== 'number' || info.timestamp <= 0) return undefined
  const end = info.building === true || typeof info.duration !== 'number' ? now : info.timestamp + info.duration
  return { start: info.timestamp, end: Math.max(end, info.timestamp) }
}

async function factsOfTarget(
  deps: DeployFactsDeps,
  config: DeployTargetConfig,
  target: DeployTargetRef,
  context: {
    pipelineCommit: string | null
    buildBranch: string | null
    window: { start: number; end: number } | undefined
    contextName: string | null
    contextBlocked: boolean
  },
  warnings: string[],
): Promise<DeployTargetFacts> {
  const connection = config.connection ?? ''
  const contextName = context.contextName
  const empty: DeployTargetFacts = {
    connection,
    cluster: contextName ?? null,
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

  if (context.contextBlocked) return empty
  const kubeTarget = contextName === null ? undefined : { context: contextName }
  const deployResult = await deps.kubectl.getDeploy(target.namespace, target.deployment, kubeTarget)
  if (!deployResult.ok) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：${deployResult.message}`)
    return empty
  }
  const deployment = parseKubectlJson<KubeDeployment>(deployResult.stdout)
  if (deployment === undefined) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：kubectl 输出不是合法 JSON`)
    return empty
  }

  const { image, containerName } = imageOfDeployment(deployment, target.container, warnings, target)
  const tag = tagOfImage(image)
  const commit = parseCommitFromTag(tag)
  const digest = digestOfImage(image)
  if (image !== '' && digest === null) warnings.push(`目标 ${target.namespace}/${target.deployment}：镜像 digest 不可得`)

  const rollout = rolloutStateOf(deployment)

  let pods: DeployTargetFacts['pods'] = { total: 0, running: 0, restarts: 0, worst: null }
  let deployedAt: string | null = null
  const selector = selectorOf(deployment)
  if (selector === undefined) {
    warnings.push(`目标 ${target.namespace}/${target.deployment}：Deployment 没有 selector，跳过 Pod 汇总`)
  } else {
    const podsResult = await deps.kubectl.getPods(target.namespace, selector, kubeTarget)
    if (!podsResult.ok) {
      warnings.push(`目标 ${target.namespace}/${target.deployment} 的 Pod 列表：${podsResult.message}`)
    } else {
      const list = parseKubectlJson<KubePodList>(podsResult.stdout)
      if (list === undefined) {
        warnings.push(`目标 ${target.namespace}/${target.deployment}：Pod 输出不是合法 JSON`)
      } else {
        const summary = podSummaryOf(list)
        pods = { total: summary.total, running: summary.running, restarts: summary.restarts, worst: summary.worst }
        deployedAt = summary.deployedAt
      }
    }
  }

  const verdict = currentVerdict({ imageCommit: commit, tag, buildBranch: context.buildBranch, pipelineCommit: context.pipelineCommit, window: context.window })
  if (verdict.isCurrent === false) {
    warnings.push(
      `目标 ${target.namespace}/${target.deployment} 已被后续部署覆盖：当前 ${tag === '' ? '未知镜像' : tag}${context.pipelineCommit === null ? '' : `，本次构建 ${context.pipelineCommit}`}`,
    )
  }

  return {
    ...empty,
    ...(containerName === undefined ? {} : { container: containerName }),
    image,
    tag,
    commit,
    digest,
    rollout: {
      state: rollout.state,
      updatedReplicas: rollout.updated,
      availableReplicas: rollout.available,
      readyReplicas: rollout.ready,
      replicas: rollout.replicas,
    },
    pods,
    deployedAt,
    isCurrent: verdict.isCurrent,
    isCurrentEvidence: verdict.evidence,
  }
}

/**
 * 「当前线上是不是这次构建部署的」判定（纯函数，可单测）：
 * 1. 构建 commit 与镜像 commit 直接相等 → true（强证据）；
 * 2. 否则看 tag 的分支与时间戳是否落在本次构建窗口内 → true（弱证据）；
 * 3. 时间戳存在但落在窗口外 → false（已被后续部署覆盖）；
 * 4. 其余 → null（不猜）。
 */
export function currentVerdict(input: {
  imageCommit: string | null
  tag: string
  buildBranch: string | null
  pipelineCommit: string | null
  window: { start: number; end: number } | undefined
}): { isCurrent: boolean | null; evidence: 'commit' | 'tag-window' | 'none' } {
  if (input.imageCommit !== null && sameCommit(input.pipelineCommit, input.imageCommit)) {
    return { isCurrent: true, evidence: 'commit' }
  }
  const tagTime = parseTagTimestamp(input.tag)
  if (tagTime === null || input.window === undefined) return { isCurrent: null, evidence: 'none' }
  const tagBranch = tagBranchOf(input.tag)
  const branchMatches = tagBranch === null || input.buildBranch === null || tagBranch === input.buildBranch
  if (!branchMatches) return { isCurrent: null, evidence: 'none' }
  const within =
    tagTime >= input.window.start - TAG_EARLY_TOLERANCE_MS && tagTime <= input.window.end + TAG_LATE_TOLERANCE_MS
  return { isCurrent: within, evidence: 'tag-window' }
}