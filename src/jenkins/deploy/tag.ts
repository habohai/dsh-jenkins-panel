/**
 * 镜像 tag → commit 解析（部署事实：需求 §11「解析 tag → commit」）
 *
 * 只做**确定性**解析，解析不出返回 null，绝不猜（需求 §9.5/§11）。
 * 典型形态（ai-dx）：`dev-564fe78-202612011833-amd`
 *
 * 规则：把 tag 按 `-`/`_`/`.` 切段，取第一个「像 git sha」的段：
 * - 长度 7–40，且只含 `[0-9a-f]`；
 * - **纯数字段只有在长度 ≤ 9 时才认**：7 位纯数字 sha 前缀是真实存在的
 *   （如 `8537505`），而 12 位纯数字是构建时间戳（如 `202612011833`），必须排除。
 */

const SHA_LIKE = /^[0-9a-f]{7,40}$/i
/** 纯数字段的最大长度：再长就是时间戳（`202612011833`），不是 sha 前缀 */
const MAX_NUMERIC_SHA = 9

/** 从镜像引用里取 tag（去掉 registry/仓库前缀与 digest 后缀）；无 tag 返回空串 */
export function tagOfImage(image: string): string {
  const withoutDigest = image.split('@')[0] ?? ''
  const slash = withoutDigest.lastIndexOf('/')
  const colon = withoutDigest.lastIndexOf(':')
  if (colon <= slash) return ''
  return withoutDigest.slice(colon + 1)
}

/** 从 tag 解析 commit（前 7 位小写）；解析不出 → null */
export function parseCommitFromTag(tag: string): string | null {
  if (tag === '') return null
  for (const segment of tag.split(/[-_.]+/)) {
    if (!SHA_LIKE.test(segment)) continue
    if (/^[0-9]+$/.test(segment) && segment.length > MAX_NUMERIC_SHA) continue
    return segment.slice(0, 7).toLowerCase()
  }
  return null
}

/** 从镜像引用解析 commit（tag 里没有则看 `@sha256:` 之前的 tag） */
export function parseCommitFromImage(image: string): string | null {
  return parseCommitFromTag(tagOfImage(image))
}

/** 镜像引用自带的 digest（`repo/name@sha256:...`）或 tag 后 `@sha256:` 形式；无则 null */
export function digestOfImage(image: string): string | null {
  const at = image.lastIndexOf('@')
  if (at < 0) return null
  const digest = image.slice(at + 1).trim()
  return /^sha256:[0-9a-f]{64}$/i.test(digest) ? digest.toLowerCase() : null
}

/**
 * 从 tag 解析构建时间戳（`dev-<sha7>-YYYYMMDDHHmm-<arch>` 的第三段）。
 * 以 +08:00 解释：ai-dx 的流水线在 +08 环境打 tag；解析不出返回 null。
 */
export function parseTagTimestamp(tag: string): number | null {
  for (const segment of tag.split(/[-_.]+/)) {
    if (!/^\d{12}$/.test(segment)) continue
    const year = Number(segment.slice(0, 4))
    const month = Number(segment.slice(4, 6))
    const day = Number(segment.slice(6, 8))
    const hour = Number(segment.slice(8, 10))
    const minute = Number(segment.slice(10, 12))
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) continue
    const ms = Date.UTC(year, month - 1, day, hour, minute) - 8 * 60 * 60 * 1000
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** tag 的分支前缀（`dev-564fe78-...` → `dev`；取第一个非 sha/非时间戳段） */
export function tagBranchOf(tag: string): string | null {
  for (const segment of tag.split(/[-_.]+/)) {
    if (segment === '') continue
    if (/^[0-9a-f]{7,40}$/i.test(segment)) continue
    if (/^\d+$/.test(segment)) continue
    if (/^(amd|arm|arm64|x86|amd64|slim)$/i.test(segment)) continue
    return segment
  }
  return null
}

/** 两个 commit 是否指向同一次提交（按前 7 位比较；任一侧为空/过短 → false） */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length < 7 || b.length < 7) return false
  return a.slice(0, 7).toLowerCase() === b.slice(0, 7).toLowerCase()
}