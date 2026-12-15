/**
 * 服务发现（部署事实 v2）：按「精确镜像仓库」在环境命名空间里反查 Deployment
 *
 * 为什么要自动发现：一次 taichu-studio 构建实际部署 5 个 Deployment
 * （kubeflow-dashboard / kubeflow-consumer / kubeflow-dashboard-schedule /
 * kubeflow-dashboard-worker / kubeflow-watch），手写枚举必然漏。
 *
 * 两条硬约束（都是 ai-dx 的真实坑）：
 * 1. **不能按名字推导**：`app_name=taichu-web-new` 的镜像仓库是 `taichu-web`；
 *    `app_name=taichu-studio` 部署的是 `kubeflow-*`。
 * 2. **不能用子串匹配镜像**：`taichu-studio` 同时是 Harbor 项目名，里面还有
 *    `…/taichu-studio/sysbench`、`…/taichu-studio/juicedata/minio/mc` 这类无关镜像，
 *    所以必须比较「`:`/`@` 之前的完整仓库串」。
 */
import { parseCommitFromTag, parseTagTimestamp, tagBranchOf, tagOfImage } from './tag.js'

/** 一个 Deployment 的主容器镜像事实 */
export interface DeploymentImage {
  namespace: string
  deployment: string
  image: string
  tag: string
  /** 从 tag 解析出的应用 commit（解析不出 null） */
  commit: string | null
  /** 原始 Deployment（列表查询已带回，避免再单独 get deploy 一次） */
  raw?: KubeDeploymentLike
}

/** kubectl `get deploy -o json` 里用到的字段（只声明必要面） */
export interface KubeDeploymentLike {
  metadata?: { name?: string; generation?: number }
  spec?: {
    replicas?: number
    selector?: { matchLabels?: Record<string, string> }
    template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } }
  }
  status?: {
    observedGeneration?: number
    updatedReplicas?: number
    readyReplicas?: number
    availableReplicas?: number
    conditions?: Array<{ type?: string; status?: string; reason?: string }>
  }
}

export interface KubeDeploymentList {
  items?: KubeDeploymentLike[]
}

/** 镜像引用的仓库部分（去掉 tag 与 digest） */
export function repoOfImage(image: string): string {
  const withoutDigest = image.split('@')[0] ?? ''
  const slash = withoutDigest.lastIndexOf('/')
  const colon = withoutDigest.lastIndexOf(':')
  return colon > slash ? withoutDigest.slice(0, colon) : withoutDigest
}

/** 该镜像是否来自指定仓库（精确比较，不做子串匹配） */
export function isSameRepo(image: string, repo: string): boolean {
  const target = repo.trim()
  if (target === '') return false
  return repoOfImage(image) === target.replace(/\/+$/, '')
}

/** 从 Deployment 列表提取镜像事实（取目标容器/主容器） */
export function deploymentImagesOf(
  namespace: string,
  list: KubeDeploymentList,
  container?: string,
): DeploymentImage[] {
  const out: DeploymentImage[] = []
  for (const item of list.items ?? []) {
    const name = item.metadata?.name
    if (typeof name !== 'string' || name === '') continue
    const containers = item.spec?.template?.spec?.containers ?? []
    const picked =
      (container === undefined ? undefined : containers.find((c) => c.name === container)) ??
      containers[0]
    const image = picked?.image
    if (typeof image !== 'string' || image === '') continue
    const tag = tagOfImage(image)
    out.push({ namespace, deployment: name, image, tag, commit: parseCommitFromTag(tag), raw: item })
  }
  return out
}

/** 构建时间窗口（tag 时间戳比对口径；缺时间戳时 undefined = 无法判定） */
export interface BuildWindow {
  start: number
  end: number
}

/**
 * 从候选镜像里挑出「本次构建打的 tag」：
 * - 必须与构建分支一致（tag 分支可解析时）；
 * - tag 时间戳（分钟精度，+08 解释）落在构建窗口内；
 * - 多个命中时取时间戳最新的那个（同一构建重复打 tag 时也能收敛）。
 *
 * 返回 null 表示无法判定（交给调用方降级），绝不猜。
 */
export function pickBuildTag(
  images: readonly DeploymentImage[],
  options: { branch: string | null; window: BuildWindow | undefined; earlyMs?: number; lateMs?: number },
): string | null {
  if (options.window === undefined) return null
  const early = options.earlyMs ?? 5 * 60 * 1000
  const late = options.lateMs ?? 20 * 60 * 1000
  let best: { tag: string; time: number } | null = null
  for (const image of images) {
    if (image.tag === '') continue
    const time = parseTagTimestamp(image.tag)
    if (time === null) continue
    const tagBranch = tagBranchOf(image.tag)
    if (tagBranch !== null && options.branch !== null && tagBranch !== options.branch) continue
    if (time < options.window.start - early || time > options.window.end + late) continue
    if (best === null || time > best.time) best = { tag: image.tag, time }
  }
  return best?.tag ?? null
}

/** 按 tag 把镜像事实分成「本次构建的目标」与「同仓库的其它服务」 */
export function splitByBuildTag(
  images: readonly DeploymentImage[],
  buildTag: string | null,
  exclude: readonly string[] = [],
): { targets: DeploymentImage[]; siblings: DeploymentImage[] } {
  const excluded = new Set(exclude.map((name) => name.trim()).filter((name) => name !== ''))
  const kept = images.filter((image) => !excluded.has(image.deployment))
  if (buildTag === null) return { targets: [], siblings: kept }
  return {
    targets: kept.filter((image) => image.tag === buildTag),
    siblings: kept.filter((image) => image.tag !== buildTag),
  }
}