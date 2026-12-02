/**
 * 部署事实（Deploy Facts）类型面
 *
 * 需求：docs/requirements/20261202-deploy-facts.md（v1 = kubectl 只读路径）。
 *
 * 这里只放**跨层共用的数据结构**：配置里的部署目标映射、工具/路由返回的 `DeployFacts`
 * 形状。实现细节（kubectl 执行器、git 判定、目标匹配、事实聚合）在各自模块里。
 */

/** 会话侧学习到的部署映射（v3：从构建日志自动学习 / 人工确认） */
export interface DeployHint {
  /** 归属会话（学习/确认时所在会话） */
  sessionId: string
  connection: string
  jobName: string
  /** 构建参数 app_name（可能为空） */
  appName: string | null
  /** 自动识别或人工确认的镜像仓库（精确、不含 tag） */
  imageRepo: string
  /** 环境名（按 connectionEnvironments 或日志线索匹配；可能为空） */
  environment: string | null
  namespace: string | null
  deployments: string[]
  buildNumber: number | null
  tag: string | null
  /** log = 自动识别；confirmed = 人工确认 */
  confidence: 'log' | 'confirmed'
  learnedAt: number
}

/** 一个部署目标（namespace + Deployment + 可选容器） */
export interface DeployTargetRef {
  namespace: string
  deployment: string
  /** 多容器时以主容器为准；缺省取 spec.containers[0] */
  container?: string
}

/**
 * 部署环境：把「kube context + 命名空间范围」收敛成一个有名字的实体。
 *
 * 为什么需要：kube context 是实现细节，人和 AI 真正要回答的是「部署到哪个环境」；
 * 环境也让「一个构建部署到多个环境」有地方表达（同一映射可引用不同环境）。
 */
export interface DeployEnvironment {
  /** 环境名（映射里引用它；全局唯一） */
  name: string
  /** kube context 名（必填：查询强制 --context，不依赖宿主机 current-context） */
  kubeContext: string
  /** 该环境的 kubeconfig 路径（空 = kubectl 默认） */
  kubeconfig?: string
  /** 发现服务的命名空间范围（空数组 = 拒绝查询，避免全集群扫描） */
  namespaces: string[]
}

/**
 * 配置中的一条「构建 → 部署」映射。
 *
 * 服务清单**自动发现**：按 `imageRepo`（精确镜像仓库，不含 tag）在环境命名空间里反查
 * Deployment，再用本次构建的 tag 收敛到「这次构建实际部署了哪些服务」。
 * 绝不按 `app_name` 推导 Deployment/镜像名（ai-dx 的 `taichu-studio → kubeflow-*` 是活例），
 * 也不能用子串匹配镜像（`taichu-studio` 同时是 Harbor 项目名，里面还有 sysbench/minio）。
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
  /** 目标环境名（引用 `environments[].name`） */
  /** 目标环境（旧配置必填；v3 可由 connectionEnvironments / 会话 hint 推导） */
  environment?: string
  /** 精确镜像仓库（如 `registry-dx.wair.ac.cn/taichu-studio/taichu-studio`），用于反查服务 */
  imageRepo?: string
  /** 排除的 Deployment 名（例如 canary / 临时副本） */
  exclude?: string[]
  /**
   * 显式目标覆盖（可选）：只用于镜像不可发现的场景。
   * 配置了它就不再自动发现，直接按这些目标查询。
   */
  targets?: DeployTargetRef[]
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
  /** 命中的环境名 */
  environment: string
  /** 实际查询用的 kube context（集群；未知为 null） */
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
   * - `tag`：镜像 tag 与本次构建 tag 严格相等（自动发现路径，强证据）；
   * - `none`：无法判定。
   */
  isCurrentEvidence: 'commit' | 'tag' | 'tag-window' | 'none'
}

/** 待确认的候选映射（来自构建日志） */
export interface DeployCandidateFacts {
  imageRepo: string
  tag: string | null
  commit: string | null
  namespace: string | null
  deployments: string[]
  environmentToken: string | null
}

/** 同仓库的其它服务快照（不查询 rollout，只给名字与 tag） */
export interface DeploySiblingFacts {
  namespace: string
  deployment: string
  tag: string
  commit: string | null
  image: string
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
  /** 命中的环境名（未命中时为 null） */
  environment: string | null
  /** 映射来源：会话自动识别 / 会话确认 / 全局配置；null = 未确定 */
  mappingSource: 'session-log' | 'session-confirmed' | 'global' | null
  /** true = 日志识别出候选但不确定，需要人工确认（targets 为空） */
  needsConfig: boolean
  /** 需要人工确认时的候选 */
  candidates: DeployCandidateFacts[]
  /** 本次构建实际部署的目标（自动发现或显式配置） */
  targets: DeployTargetFacts[]
  /**
   * 同镜像仓库、但 tag 不是本次构建的其它 Deployment：
   * 回答「这个应用还有哪些服务没跟着这次构建走 / 现在跑的是谁的代码」。
   */
  siblings: DeploySiblingFacts[]
  ancestry?: DeployAncestryFacts
  /** 结构化告警：镜像不可得、kubectl 超时、无权限、无匹配目标等 */
  warnings: string[]
}