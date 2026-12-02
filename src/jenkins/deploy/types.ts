/**
 * 部署事实（Deploy Facts）类型面
 *
 * 需求：docs/requirements/20261202-deploy-facts.md（v1 = kubectl 只读路径）。
 *
 * 这里只放**跨层共用的数据结构**：配置里的部署目标映射、工具/路由返回的 `DeployFacts`
 * 形状。实现细节（kubectl 执行器、git 判定、目标匹配、事实聚合）在各自模块里。
 */

/** 一个部署目标（namespace + Deployment + 可选容器） */
export interface DeployTargetRef {
  namespace: string
  deployment: string
  /** 多容器时以主容器为准；缺省取 spec.containers[0] */
  container?: string
}

/**
 * 配置中的一条「构建 → 部署目标」映射。
 *
 * 配置必须显式写映射，绝不从 `app_name` 推导 Deployment/镜像名（需求 §1.1 的
 * `taichu-studio → kubeflow-dashboard` 反例）。
 */
export interface DeployTargetConfig {
  /** Jenkins 连接名（缺省走默认连接） */
  connection?: string
  /** 匹配的 Jenkins 任务（fullName 或短名） */
  jobName: string
  /** 用哪个构建参数区分同一任务的多个目标（缺省 app_name） */
  appNameParam?: string
  /** 参数匹配条件；缺省表示匹配该任务的任意构建 */
  matches?: { appName?: string }
  /**
   * 该组目标所在的 kube context（集群）。强烈建议显式配置：
   * 缺省时按宿主机 current-context 查询，可能与预期集群不符（工具会给 warning）。
   */
  kubeContext?: string
  /** 该构建实际部署到的目标（可多个） */
  targets: DeployTargetRef[]
  /** ancestry 判定使用的本地仓库路径（只读） */
  repoPath?: string
}

/** kubectl 执行配置（只读命令白名单） */
export interface KubectlConfig {
  binary: string
  kubeconfig: string
  timeoutMs: number
  /** 默认 kube context（目标未配 kubeContext 时使用；空 = 宿主机 current-context） */
  context: string
}

/** rollout 结论（面板 badge 的四档） */
export type RolloutState = 'complete' | 'progressing' | 'failed' | 'unknown'

/** 单个目标的部署事实 */
export interface DeployTargetFacts {
  connection: string
  /** 实际查询用的 kube context（集群；缺省为宿主机当前 context 名，未知为 null） */
  cluster: string | null
  namespace: string
  deployment: string
  container?: string
  /** 当前运行镜像（含 tag） */
  image: string
  tag: string
  /** 从 tag 解析出的 commit（前 7 位）；解析不出为 null */
  commit: string | null
  /** 镜像 digest（仅当镜像引用自带 @sha256:... 时给出） */
  digest: string | null
  rollout: {
    state: RolloutState
    updatedReplicas: number
    availableReplicas: number
    readyReplicas: number
    /** 期望副本数（spec.replicas，缺省 1） */
    replicas: number
  }
  pods: {
    total: number
    running: number
    restarts: number
    /** 最差的一个 Pod（重启最多或状态最差） */
    worst: { name: string; phase: string; restarts: number } | null
  }
  /** 目标当前镜像的部署时间（取最新 Pod 的创建时间，ISO） */
  deployedAt: string | null
  /** 目标当前镜像是否就是本次构建部署的镜像（true/false；无法判定为 null） */
  isCurrent: boolean | null
  /**
   * isCurrent 的依据：
   * - `commit`：镜像 commit 与构建 commit 直接相等（强证据，任务本身构建应用仓库时）；
   * - `tag-window`：镜像 tag 的分支 + 构建时间落在本次构建窗口内（弱证据，流水线仓库构建时）；
   * - `none`：无法判定。
   */
  isCurrentEvidence: 'commit' | 'tag-window' | 'none'
}

/** ancestry 判定结论（仅当调用方给了 branch） */
export interface DeployAncestryFacts {
  branch: string
  remote: string
  checkedIn: string
  /** commit 是否为 branch 的祖先；判定不成立/无法判定为 null */
  isAncestor: boolean | null
}

/** 一次构建的部署事实 */
export interface DeployFacts {
  /** 是否配置了匹配此构建的部署目标（false 时面板不渲染区块） */
  configured: boolean
  build: {
    connection: string
    jobName: string
    buildNumber: number | null
    result: string | null
    /**
     * 本次构建**部署的应用 commit**（由目标镜像 tag 反推；无判定依据时 null）。
     * ai-dx 这类「流水线仓库」构建里，Jenkins Git BuildData 记的是流水线仓库 commit，
     * 与应用 commit 不同，故单列 `pipelineCommit`。
     */
    commit: string | null
    /** Jenkins Git BuildData 记录的 commit（流水线仓库）；拿不到为 null */
    pipelineCommit: string | null
    branch: string | null
    url?: string
  }
  targets: DeployTargetFacts[]
  ancestry?: DeployAncestryFacts
  /** 结构化告警：镜像不可得、kubectl 超时、无权限、无匹配目标等 */
  warnings: string[]
}