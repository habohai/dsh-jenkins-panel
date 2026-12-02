/**
 * 从构建日志学习「构建 → 镜像仓库」映射（部署事实 v3）
 *
 * 背景（用户提出）：每个会话编译的服务不同，映射不该是全局配置；第一次构建时没配置，
 * 应该从日志里识别出来，自动记到**当前会话**；只有识别不确定时才让人工确认。
 *
 * 日志证据（ai-dx #5713 实测）：
 * ```text
 * #24 pushing manifest for registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd@sha256:...
 * + sed -i 's#image:.*#image: registry-dx.../taichu-studio:dev-564fe78-...-amd#g' taichu-dashboard.yaml
 * + kubectl -n infra '--kubeconfig=dx' apply -f .
 * deployment.apps/kubeflow-consumer configured
 * + mkdir -pv ../cloud-native/ai-dx/taichu-studio
 * ```
 *
 * 只做确定性解析：解析不出就返回空；多仓库/多 tag 视为不确定，交给人工确认，绝不猜。
 */
import { parseCommitFromTag, parseTagTimestamp, tagBranchOf } from './tag.js'

/** 一条从日志里解析出的候选映射 */
export interface LogCandidate {
  imageRepo: string
  /** 本次构建的镜像 tag（来自日志） */
  tag: string
  commit: string | null
  /** 日志里看到的 namespace（`kubectl -n <ns>`） */
  namespace: string | null
  /** 日志里 `deployment.apps/<name> configured` 列出的服务 */
  deployments: string[]
  /** 日志里的环境线索（`cloud-native/<env>/...` 或 `--kubeconfig=<name>`） */
  environmentToken: string | null
  /** 证据强度：manifest > image 行 */
  strength: 'manifest' | 'image'
}

/** 解析结果：确定命中一个 / 多个候选 / 无 */
export interface LogParseResult {
  candidates: LogCandidate[]
  /** true = 多个仓库或无法唯一确定，需要人工确认 */
  ambiguous: boolean
  /** 本次构建在日志里的 tag（多个时取最强证据的第一个） */
  buildTag: string | null
}

/** 镜像仓库串：registry[:port]/path（不含 tag/digest） */
const REPO = '[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9][a-z0-9._/-]*'
const MANIFEST_RE = new RegExp(`pushing manifest for (${REPO}):([A-Za-z0-9._-]+)`, 'g')
const IMAGE_LINE_RE = new RegExp(`image:\\s*(${REPO}):([A-Za-z0-9._-]+)`, 'g')
const NAMESPACE_RE = /kubectl\s+-n\s+([a-z0-9][a-z0-9-]*)/g
const DEPLOYMENT_RE = /deployment\.apps\/([a-z0-9][a-z0-9-]*) (?:configured|created|unchanged)/g
const ENV_TOKEN_RE = /cloud-native\/([A-Za-z0-9._-]+)\//g
const KUBECONFIG_RE = /--kubeconfig=([A-Za-z0-9._-]+)/g

/** 日志里的 tag 是否属于本次构建：分支一致 + commit 一致（有的话） */
function tagMatchesBuild(
  tag: string,
  options: { branch: string | null; commit: string | null },
): boolean {
  if (options.branch !== null) {
    const tagBranch = tagBranchOf(tag)
    if (tagBranch !== null && tagBranch !== options.branch) return false
  }
  if (options.commit !== null) {
    const tagCommit = parseCommitFromTag(tag)
    if (tagCommit !== null && tagCommit !== options.commit.slice(0, 7).toLowerCase()) return false
  }
  return true
}

/** 解析构建日志（尾部即可；调用方负责截取有界行数） */
export function parseDeployLog(
  log: string,
  options: { branch?: string | null; commit?: string | null; now?: number },
): LogParseResult {
  const branch = options.branch ?? null
  const commit = options.commit === undefined ? null : options.commit
  const byRepo = new Map<string, LogCandidate>()
  let buildTag: string | null = null

  const add = (repo: string, tag: string, strength: 'manifest' | 'image') => {
    if (!tagMatchesBuild(tag, { branch, commit })) return
    const existing = byRepo.get(repo)
    if (existing === undefined) {
      byRepo.set(repo, {
        imageRepo: repo,
        tag,
        commit: parseCommitFromTag(tag),
        namespace: null,
        deployments: [],
        environmentToken: null,
        strength,
      })
    } else if (strength === 'manifest') {
      existing.strength = 'manifest'
      existing.tag = tag
      existing.commit = parseCommitFromTag(tag)
    }
    if (buildTag === null) buildTag = tag
  }

  for (const match of log.matchAll(MANIFEST_RE)) add(match[1], match[2], 'manifest')
  for (const match of log.matchAll(IMAGE_LINE_RE)) add(match[1], match[2], 'image')

  const namespace = [...log.matchAll(NAMESPACE_RE)][0]?.[1] ?? null
  const deployments = [...new Set([...log.matchAll(DEPLOYMENT_RE)].map((match) => match[1]))]
  const environmentToken = [...log.matchAll(ENV_TOKEN_RE)][0]?.[1]
    ?? [...log.matchAll(KUBECONFIG_RE)][0]?.[1]
    ?? null

  const candidates = [...byRepo.values()].map((candidate) => ({
    ...candidate,
    namespace,
    deployments,
    environmentToken,
  }))

  // 唯一 tag 优先（同一构建多个仓库共用同一个 tag 是正常的，仍视为确定）
  const tags = new Set(candidates.map((candidate) => candidate.tag))
  const ambiguous = candidates.length > 1 && tags.size > 1
  return { candidates, ambiguous, buildTag }
}

/** 把解析结果收敛成一条可保存的 hint（仅当确定时）；不确定返回 null */
export function pickHint(
  result: LogParseResult,
): LogCandidate | null {
  if (result.candidates.length === 0) return null
  if (result.ambiguous) return null
  // 多仓库共用一个 tag：优先 manifest 证据里 tag 最新的（同一构建同一 tag，取第一个即可）
  const manifest = result.candidates.filter((candidate) => candidate.strength === 'manifest')
  const pool = manifest.length > 0 ? manifest : result.candidates
  return pool[0] ?? null
}

/** tag 时间戳（供调用方判断"是不是这次构建"） */
export { parseTagTimestamp }