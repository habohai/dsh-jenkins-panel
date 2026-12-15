/**
 * dsh-jenkins-panel host 入口（docs/architecture.md §2.1/§6）
 *
 * - `Config`：Schemastery Schema（defaultConnection/connections/panel/registry/analysis 五段，
 *   HOST-M1-01 落地；连接名字符集由 `.pattern()` 校验，fail-loud）；
 * - `assertConnectionNamesUnique`：连接名**大小写不敏感唯一**校验（fail-loud，重名清单）；
 * - `apply()`（FIN-M3-01 完整接线）：① 唯一性校验 → ② `createConnectionRegistry`（M1-03）
 *   → ③ `clientFor` 绑定 → ④ 触发记录注册表（createTriggerRegistry，数据目录 = `$DSH_HOME`，
 *   见 HOST-M1-08 变更记录：ctx.baseDir 非标准键，profile 数据目录经 DSH_HOME 计算）
 *   → ⑤ `registerJenkinsTools`（triggerRegistry 接线：build_trigger/retry 写总览记录）
 *   → ⑥ `registerJenkinsRoutes`（/jenkins/api/*：面板取数 + session.cwd 最佳努力接线）
 *   → ⑦ 设置持久化（0.2.0 存储归一：Config（profile patch）为唯一事实源，settings.json
 *   一次性收编/兜底，见 jenkins/settings.ts adoptOrMigrateSaved）；
 *   失败自动分析（analysis.enabled 默认开）：ctx.agents 回推触发会话，注册表 onBuildFailed
 *   → failure-analysis.handle → agent.followup 注入分析任务书（见 jenkins/failure-analysis.ts）。
 */
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  adoptOrMigrateSaved,
  archiveSettings,
  saveSettings,
  settingsFile,
  deployFile,
  loadDeployConfigFile,
  saveDeployConfigFile,
  writeConnectionsToConfig,
  writeDeployConfigToConfig,
  type ConfigEditorFace,
} from './jenkins/settings.js'

import { clientFor, createConnectionRegistry, listConnections, type JenkinsConnectionMeta } from './jenkins/connection.js'
import { createFailureAnalysis, type AnalysisAgentLike } from './jenkins/failure-analysis.js'
import { createBuildNotifications } from './jenkins/notifications.js'
import { backfillTriggerMeta, createExternalWatch } from './jenkins/external-watch.js'
import { collectDeployFacts } from './jenkins/deploy/facts.js'
import { createGitRunner } from './jenkins/deploy/git.js'
import { createKubectlRunner } from './jenkins/deploy/kubectl.js'
import type { DeployEnvironment, DeployTargetConfig, KubectlConfig } from './jenkins/deploy/types.js'
import { migrateLegacyDataDir } from './jenkins/legacy-migration.js'
import { createTriggerRegistry, registryFile, type TriggerRecord } from './jenkins/registry.js'
import { resolveWorkspaceIdOfSession, type WorkspaceRegistryLike } from './jenkins/workspace-resolve.js'
import { registerJenkinsRoutes } from './routes.js'
import { registerJenkinsTools } from './tools/index.js'

export const name = 'dsh-jenkins-panel'

/**
 * host 依赖注入（服务键均已在 dsh 0.1.1-rc.2 实测存在）：
 * - tools：@deepseek-ai/dsh-tools 提供的 ctx.tools（defineTool 注册表）
 * - credentials：@deepseek-ai/dsh-credentials 提供的 ctx.credentials（V4 方案 A：resolve(ref) 取 token）
 * - webServer：@deepseek-ai/dsh-host-webserver 提供的 ctx.webServer（/jenkins/api/* 路由；
 *   architecture §2.1 记 'http' 不存在，实测键为 webServer——HOST-M1-01 勘误）
 * - sessions：@deepseek-ai/dsh-session 提供的 ctx.sessions（session.cwd 取当前会话工作目录）
 * - workspaceRegistry：@deepseek-ai/dsh-workspace 提供的 ctx.workspaceRegistry（工作区 id/名解析）
 * - agents：dsh core agent 注册表 ctx.agents（失败自动分析回推触发会话用；
 *   服务缺失时分析功能降级为跳过，不影响插件其余能力）
 */
export const inject = ['tools', 'credentials', 'webServer', 'sessions', 'workspaceRegistry', 'agents']

/** profile 数据目录（HOST-M1-08 口径：ctx.baseDir 非标准键；经 DSH_HOME 计算，与 dsh-home-paths 默认一致） */
function profileDataDir(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 插件配置形状（token 不入 Config；凭据走 ctx.credentials，见 architecture §6） */
export interface ConfigShape {
  defaultConnection: string
  connections: JenkinsConnectionMeta[]
  panel: {
    defaultWidth: number
  }
  registry: {
    maxPerSession: number
    ttlDays: number
    pollIntervalMs: number
    /** 是否扫描插件用过的 Job，补录 Jenkins UI 直接触发的构建 */
    trackExternal: boolean
    /** 外部构建扫描间隔 */
    externalScanIntervalMs: number
  }
  analysis: {
    /** 失败自动分析总开关（默认开；同时控制注册表轮询常驻 watchAlways） */
    enabled: boolean
    /** 初始拉取日志的行数提示（注入会话的分析任务书带给模型） */
    tailLines: number
  }
  /** 部署事实：部署环境（kube context + 命名空间范围） */
  environments: DeployEnvironment[]
  /** 连接 → 部署环境名（全局只配这个对应关系） */
  connectionEnvironments: Record<string, string>
  /** 部署事实：显式「构建 → 环境/镜像仓库」映射（旧配置/兜底；为空时走会话侧自动学习） */
  deployTargets: DeployTargetConfig[]
  /** kubectl 只读查询配置（部署事实 v1） */
  kubectl: KubectlConfig
  notifications: {
    /** 构建完成主动通知（默认开；会话在线时回推一条 notice） */
    enabled: boolean
    onSuccess: boolean
    /** 失败默认走 analysis，避免重复唤醒 */
    onFailure: boolean
    onAborted: boolean
    /** 排队超过阈值的构建开始时回推（正常快速开始不打扰） */
    onStarted: boolean
    /** 排队多久后才发开始通知 */
    startedThresholdMs: number
    /** 同一会话内多构建完成通知的合并窗口 */
    debounceMs: number
  }
}

/** 配置即 Schemastery Schema：非法配置 fail-loud（architecture §2.1/§6 双重校验之一：字符集） */
export const Config: Schema<ConfigShape> = Schema.object({
  defaultConnection: Schema.string().default('default'),
  connections: Schema.array(
    Schema.object({
      // 连接名 = 凭据 ref 名派生的一部分（JENKINS_TOKEN_<NAME>，V4 方案 A），必须符合命名规范。
      // 注：schemastery 3.18.1 的 .pattern() 仅接受 RegExp（无自定义 message 参数），
      // fail-loud 文案由 assertConnectionNamesUnique 与 Schema 校验共同承担（HOST-M1-01 勘误）。
      name: Schema.string()
        .pattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/)
        .required(),
      url: Schema.string().required(),
      username: Schema.string(),
      timeout: Schema.number().default(30_000),
    }),
  ).default([]),
  // 面板（client 半读取）；对象字段默认值由 schemastery 自动填充（无需 .default({})）
  panel: Schema.object({
    defaultWidth: Schema.number().default(560), // 面板默认宽度 px（可拖动调宽并持久化）
  }),
  // 触发记录注册表（host 半）
  registry: Schema.object({
    maxPerSession: Schema.number().default(200), // 每会话最多保留的触发记录条数
    ttlDays: Schema.number().default(30), // 记录保留天数（超期清理）
    pollIntervalMs: Schema.number().default(5_000), // 在途记录（排队/构建中）状态轮询间隔
    trackExternal: Schema.boolean().default(true), // 补录 Jenkins UI 触发的外部构建
    externalScanIntervalMs: Schema.number().default(30_000),
  }),
  // 构建失败自动分析（host 半：回推触发会话，见 jenkins/failure-analysis.ts）
  analysis: Schema.object({
    enabled: Schema.boolean().default(true), // 默认开：失败后自动在触发会话里分析原因
    tailLines: Schema.number().default(100), // 分析任务书建议的首拉日志行数
  }),
  // 部署事实（可选，默认关闭）：环境 = kube context + 命名空间范围
  environments: Schema.array(
    Schema.object({
      name: Schema.string().required(),
      kubeContext: Schema.string().required(),
      kubeconfig: Schema.string(),
      namespaces: Schema.array(Schema.string()).default([]),
    }),
  ).default([]),
  // 连接 → 环境名（全局只配这条对应关系；映射由会话侧从构建日志自动学习）
  connectionEnvironments: Schema.dict(Schema.string()).default({}),
  // 部署映射（旧配置/兜底）：按 imageRepo 自动发现服务，绝不从 app_name 推导 Deployment
  deployTargets: Schema.array(
    Schema.object({
      connection: Schema.string(),
      jobName: Schema.string().required(),
      appNameParam: Schema.string().default('app_name'),
      matches: Schema.object({ appName: Schema.string() }),
      environment: Schema.string().required(),
      imageRepo: Schema.string().required(),
      exclude: Schema.array(Schema.string()).default([]),
      targets: Schema.array(
        Schema.object({
          namespace: Schema.string().required(),
          deployment: Schema.string().required(),
          container: Schema.string(),
        }),
      ),
      repoPath: Schema.string(),
    }),
  ).default([]),
  // kubectl 只读执行配置（部署事实 v1）
  kubectl: Schema.object({
    binary: Schema.string().default('kubectl'),
    kubeconfig: Schema.string().default(''),
    timeoutMs: Schema.number().default(8_000),
    context: Schema.string().default(''),
  }),
  // 构建完成主动通知（成功/取消默认回推；失败仍走 analysis，避免双重唤醒）
  notifications: Schema.object({
    enabled: Schema.boolean().default(true),
    onSuccess: Schema.boolean().default(true),
    onFailure: Schema.boolean().default(false),
    onAborted: Schema.boolean().default(false),
    onStarted: Schema.boolean().default(true),
    startedThresholdMs: Schema.number().default(30_000),
    debounceMs: Schema.number().default(2_000),
  }),
})

/**
 * 连接名大小写不敏感唯一校验（双重校验之二；architecture §6）。
 * `prod` 与 `Prod` 视为重名（大小写不敏感唯一）——连接名参与凭据 ref 派生
 * （`JENKINS_TOKEN_<NAME>`，V4 方案 A）与 URL/conn.list，必须唯一。
 * @throws 发现重名时抛错，文案含全部重名清单（fail-loud，供用户修正）
 */
export function assertConnectionNamesUnique(connections: readonly JenkinsConnectionMeta[]): void {
  const seen = new Map<string, string[]>()
  for (const conn of connections) {
    const key = conn.name.toLowerCase()
    const list = seen.get(key) ?? []
    list.push(conn.name)
    seen.set(key, list)
  }
  const dupes = [...seen.values()].filter((list) => list.length > 1)
  if (dupes.length > 0) {
    const detail = dupes.map((list) => `[${list.join(' / ')}]`).join('、')
    throw new Error(
      `连接名大小写不敏感重复：${detail}。连接名参与凭据 ref 派生（JENKINS_TOKEN_<NAME>）与 URL/conn.list，必须唯一（fail-loud）`,
    )
  }
}

/** 宿主 ConfigEditor 宽松读取（dsh-base 提供；不进 inject——服务缺失时降级为 JSON 文件持久化） */
function configEditorOf(ctx: Context): ConfigEditorFace | undefined {
  try {
    return (ctx as unknown as { configEditor?: ConfigEditorFace }).configEditor
  } catch {
    return undefined
  }
}

/** 错误信息归一（日志口径） */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function apply(ctx: Context, config: ConfigShape): Promise<void> {
  // ⓪ 旧数据目录一次性迁移（包名 dsh-jenkins → dsh-jenkins-panel；必须在任何读盘之前，
  //   把 $DSH_HOME/dsh-jenkins/{settings,registry}.json 整体搬到 $DSH_HOME/dsh-jenkins-panel/）
  await migrateLegacyDataDir(profileDataDir())
  const file = settingsFile(profileDataDir())
  // ① 启动设置收编（0.2.0 存储归一）：settings.json → 插件 Config（profile patch）。
  //    configEditor 可用 → 一次性收编（edit 覆盖连接字段、保留其余手改字段）并归档文件
  //    （写入经 Loader reconcile 会触发本插件重载，文件已归档故幂等）；不可用/失败 →
  //    降级为 0.1.x 文件优先内存合并。之后 Config（form.state.value 同源）是唯一事实源。
  const editor = configEditorOf(ctx)
  const { settings: adopted } = await adoptOrMigrateSaved({
    file,
    config,
    editor,
    ownPackageName: name,
    logger: (m) => console.log(`[dsh-jenkins-panel] ${m}`),
  })
  let currentSettings = adopted
  // ① 连接名双重校验：字符集（Config.pattern）+ 大小写不敏感唯一（均 fail-loud）
  assertConnectionNamesUnique(currentSettings.connections)
  // ② 连接注册表构造（M1-03）：只含端点元数据（无 token），提供 resolve/has/reload
  const registry = createConnectionRegistry(currentSettings)
  // ③ 客户端工厂绑定（M1-03 签名：clientFor(registry, credentials, name?)；无 token 抛 NoCredentialError）
  const getClient = (name?: string) => clientFor(registry, ctx.credentials, name)
  // ④ 工作区解析接线（V7 决策：工具/路由共用同一解析。P0-a 起不再依赖内存会话，见 jenkins/workspace-resolve.ts）
  const getSessionCwd = async (sessionId: string): Promise<string | undefined> => {
    try {
      const session = ctx.sessions.get(sessionId as never) as { cwd?: string; header?: { cwd?: string } } | undefined
      const cwd = session?.cwd ?? session?.header?.cwd
      return typeof cwd === 'string' ? cwd : undefined
    } catch {
      return undefined
    }
  }
  const getParentSessionId = async (sessionId: string): Promise<string | undefined> => {
    try {
      const session = ctx.sessions.get(sessionId as never) as
        | { parentSession?: string; header?: { parentSession?: string } }
        | undefined
      const parent = session?.parentSession ?? session?.header?.parentSession
      return typeof parent === 'string' && parent !== '' ? parent : undefined
    } catch {
      return undefined
    }
  }
  const workspaceRegistry = (ctx as unknown as {
    workspaceRegistry?: WorkspaceRegistryLike & {
      get: (id: string) => { title: string } | undefined
    }
  }).workspaceRegistry
  /**
   * 会话 → 工作区 id（工具写记录 + 路由过滤共用同一口径）。
   * P0-a：两级解析——① 会话 cwd → resolveByPath（既有）；② workspace.sessionIds 索引兜底
   * （来自持久会话头投影，**不依赖会话在本进程内存里**，即"重启后"场景）。两级都解析不到
   * 返回 undefined，由调用方如实呈现（路由置 workspaceResolved=false，不再静默放宽为"全部"）。
   */
  const resolveWorkspaceId = (sessionId: string): Promise<string | undefined> =>
    resolveWorkspaceIdOfSession(sessionId, { getSessionCwd, workspaceRegistry, getParentSessionId })
  const workspaceNameOf = (workspaceId: string | undefined, fallback?: string): string | undefined => {
    if (!workspaceId) return undefined
    try {
      return workspaceRegistry?.get(workspaceId)?.title ?? fallback
    } catch {
      return fallback
    }
  }
  const workspaceOf = async (sessionId: string): Promise<{ id: string; name: string } | undefined> => {
    const id = await resolveWorkspaceId(sessionId)
    if (!id) return undefined
    return { id, name: workspaceNameOf(id) ?? '' }
  }
  // ⑤ 失败自动分析的回推通道（dsh core ctx.agents 服务键；服务缺失/异常时降级为跳过：
  //   记录保持 not_analyzed，面板总览的 fail 记录兜底——见 jenkins/failure-analysis.ts 头注）
  const agentsRegistry = (ctx as unknown as { agents?: { get: (id: string) => AnalysisAgentLike | undefined } }).agents
  const getAgent = (sessionId: string): AnalysisAgentLike | undefined => {
    try {
      return agentsRegistry?.get(sessionId)
    } catch {
      return undefined
    }
  }
  // subagent 服务（可选）：用于 jenkins_build_delegate；未接线时该工具报错，其余工具不受影响。
  let subagentsService: {
    startActivation: (spec: unknown) => Promise<{ name: string; childId: string }>
  } | undefined
  ctx.inject(['subagents'], (subagentCtx) => {
    const service = (subagentCtx as unknown as {
      subagents?: { startActivation: (spec: unknown) => Promise<{ name: string; childId: string }> }
    }).subagents
    if (service !== undefined) subagentsService = service
  })

  // ⑥ 触发记录注册表（M1-08）：数据目录 = $DSH_HOME（HOST-M1-08 口径），file = $DSH_HOME/dsh-jenkins-panel/registry.json
  //   analysis.enabled（默认开）双职责：注册表 watchAlways 常驻轮询（面板关闭也能发现失败）
  //   + 在途→fail 流转瞬间回调分析推送器（handleBuildFailed 指向后置赋值，轮询定时器晚于此生效）
  let handleBuildFailed: ((record: TriggerRecord) => Promise<void>) | undefined
  const notifierRef: { current?: ReturnType<typeof createBuildNotifications> } = {}
  const triggerRegistry = await createTriggerRegistry({
    file: registryFile(profileDataDir()),
    maxPerSession: config.registry.maxPerSession,
    ttlDays: config.registry.ttlDays,
    pollIntervalMs: config.registry.pollIntervalMs,
    getClient,
    // 失败分析或完成通知任一开启，都要在面板关闭时继续轮询。
    watchAlways: config.analysis.enabled || config.notifications.enabled,
    onBuildStarted: (record) => notifierRef.current?.handleStarted(record),
    onBuildTerminal: (record, previous, next) => notifierRef.current?.handle(record, previous, next),
    onBuildFailed: config.analysis.enabled
      ? (record) => (record.analyze === false ? undefined : handleBuildFailed ? handleBuildFailed(record) : undefined)
      : undefined,
  })
  if (config.analysis.enabled) {
    handleBuildFailed = createFailureAnalysis(triggerRegistry, {
      getAgent,
      tailLines: config.analysis.tailLines,
    }).handle
  }
  // 构建完成主动通知（只回 DSH Session；失败默认仍走 analysis，避免重复唤醒）
  notifierRef.current = createBuildNotifications({
    ...config.notifications,
    registry: triggerRegistry,
    getAgent,
  })
  // 外部构建补录：只扫描插件用过的 Job，不通知、不自动分析。
  const externalWatch = config.registry.trackExternal
    ? createExternalWatch({
        registry: triggerRegistry,
        getClient,
        intervalMs: config.registry.externalScanIntervalMs,
      })
    : undefined
  // ⑦ 轮询（在途记录状态流转）+ 每日 sweep；卸载时释放定时器
  ctx.effect(() => {
    triggerRegistry.start()
    notifierRef.current?.start()
    void backfillTriggerMeta(triggerRegistry, getClient)
    externalWatch?.start()
    void externalWatch?.scan()
    return () => {
      externalWatch?.stop()
      notifierRef.current?.dispose()
      triggerRegistry.dispose()
    }
  }, 'dsh-jenkins-panel: trigger registry lifecycle')
  // 部署事实（可选，默认关闭）：kubectl/git 只读执行器 + 配置映射；未配置时不注册工具。
  // 配置来源：Config（profile patch）优先；无 ConfigEditor 时退回 deploy.json 文件（可在设置页保存）。
  const savedDeploy = await loadDeployConfigFile(deployFile(profileDataDir()), (m) => console.log(`[dsh-jenkins-panel] ${m}`))
  let currentEnvironments = (savedDeploy?.environments.length ?? 0) > 0
    ? (savedDeploy?.environments as typeof config.environments)
    : config.environments
  let currentConnectionEnvironments = Object.keys(savedDeploy?.connectionEnvironments ?? {}).length > 0
    ? savedDeploy!.connectionEnvironments
    : config.connectionEnvironments
  let currentKubectl = (savedDeploy?.kubectl as typeof config.kubectl | undefined) ?? config.kubectl
  const deployConfigured = config.deployTargets.length > 0 || currentEnvironments.length > 0
  const buildKubectlRunner = () => createKubectlRunner({
    binary: currentKubectl.binary,
    kubeconfig: currentKubectl.kubeconfig,
    timeoutMs: currentKubectl.timeoutMs,
    context: currentKubectl.context,
  })
  let kubectlRunner = buildKubectlRunner()
  const gitRunner = createGitRunner((file, args, options) => new Promise((resolve, reject) => {
    // 与 kubectl 同一执行约定：参数数组、无 shell、超时与输出上限由调用方给定
    execFile(file, [...args], { timeout: options.timeout, maxBuffer: options.maxBuffer, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  }))
  // 部署事实短缓存：同一构建反复打开详情/刷新时避免重复 kubectl；映射或环境变化时失效
  const deployFactsCache = new Map<string, { at: number; facts: Awaited<ReturnType<typeof collectDeployFacts>> }>()
  const DEPLOY_FACTS_TTL_MS = 10_000
  const clearDeployFactsCache = () => deployFactsCache.clear()
  const collectFacts = (input: Parameters<typeof collectDeployFacts>[1]) => {
    const key = [
      input.connection ?? '', input.jobName, input.buildNumber ?? '', input.sessionId ?? '',
      input.branch ?? '', input.repoPath ?? '',
    ].join('\u0000')
    const hit = deployFactsCache.get(key)
    if (hit !== undefined && Date.now() - hit.at < DEPLOY_FACTS_TTL_MS) return Promise.resolve(hit.facts)
    return collectDeployFacts(
      {
        getClient,
        targets: config.deployTargets,
        environments: currentEnvironments,
        connectionEnvironments: currentConnectionEnvironments,
        hintsOfSession: (sessionId) => triggerRegistry.deployHintsOf(sessionId),
        saveHint: (hint) => {
          clearDeployFactsCache()
          return triggerRegistry.recordDeployHint(hint)
        },
        getBuildLog: async (connection, jobName, buildNumber, tail) => {
          const client = await getClient(connection)
          return (await client.getBuildLog(jobName, buildNumber, { tail })).log
        },
        kubectl: kubectlRunner,
        git: gitRunner,
        defaultContext: currentKubectl.context.trim() === '' ? undefined : currentKubectl.context.trim(),
      },
      input,
    ).then((facts) => {
      deployFactsCache.set(key, { at: Date.now(), facts })
      return facts
    })
  }
  // ⑧ 工具注册（triggerRegistry 接线：build_trigger/retry 成功时写总览记录 + 工作区解析；
  //   listConnections 接线：jenkins_connection_list 枚举连接清单，与 conn.list 路由同源）
  registerJenkinsTools(ctx, {
    registry,
    getClient,
    triggerRegistry,
    workspaceOf,
    notifyDefault: config.notifications.enabled,
    startBuildSubagent: async (input, parent, signal) => {
      if (subagentsService === undefined) throw new Error('DSH subagent 服务未接线；请使用 jenkins_build_trigger + jenkins_build_wait')
      const parameters = input.parameters ?? {}
      const app = typeof parameters.app_name === 'string' ? parameters.app_name : ''
      const branch = typeof parameters.GITEE_BRANCH === 'string'
        ? parameters.GITEE_BRANCH
        : typeof parameters.BRANCH === 'string' ? parameters.BRANCH : ''
      const params = input.parameters === undefined ? '（无）' : JSON.stringify(input.parameters)
      const label = `Jenkins: ${app !== '' ? app : input.jobName}${branch !== '' ? ` @ ${branch}` : ''}`
      const prompt = [
        '你是 Jenkins 构建 subagent。严格执行一次构建，不要创建更多 subagent，不要修改仓库。',
        `连接：${input.connection ?? '默认连接'}`,
        `任务：${input.jobName}`,
        `参数：${params}`,
        '步骤：',
        '1. 调用 jenkins_build_trigger，带相同 connection/jobName/parameters，mode=wait。',
        '2. 从返回结果取 triggerId，调用 jenkins_build_wait({ triggerId, timeoutMs: 1800000 })。',
        '3. state=fail 时调用 jenkins_build_log（tail=100）读取关键错误；state=ok 不要拉日志。',
        '4. 不要 sleep、不要轮询 jenkins_build_status、不要在 wait 前结束。',
        '5. 最终只返回：triggerId、buildNumber、state、result、durationMs、url、failureStage、关键错误摘要。',
      ].join('\n')
      return subagentsService.startActivation({
        provider: 'spawn',
        label: label.slice(0, 120),
        ...(input.name === undefined ? {} : { name: input.name }),
        prompt: [{ type: 'text', text: prompt }],
        parent: parent as never,
        signal,
        delivery: 'parent',
      })
    },
    listConnections: () => listConnections(registry, ctx.credentials),
    sessionIdOf: (exec) => exec.agent?.id,
    ...(deployConfigured
      ? {
          deploy: {
            getClient,
            targets: config.deployTargets,
            environments: config.environments,
            connectionEnvironments: config.connectionEnvironments,
            hintsOfSession: (sessionId) => triggerRegistry.deployHintsOf(sessionId),
            saveHint: (hint) => {
              clearDeployFactsCache()
              return triggerRegistry.recordDeployHint(hint)
            },
            getBuildLog: async (connection, jobName, buildNumber, tail) => {
              const client = await getClient(connection)
              return (await client.getBuildLog(jobName, buildNumber, { tail })).log
            },
            kubectl: kubectlRunner,
            git: gitRunner,
            sessionIdOf: (exec) => exec.agent?.id,
            ...(config.kubectl.context.trim() === '' ? {} : { defaultContext: config.kubectl.context.trim() }),
          },
        }
      : {}),
  })
  // ⑨ /jenkins/api/* 路由（HOST-M1-09）：面板取数；workspace='current' 解析当前工作区，conn.list 数据源 = listConnections 绑定
  registerJenkinsRoutes(ctx, {
    registry,
    getClient,
    triggerRegistry,
    listConnections: () => listConnections(registry, ctx.credentials),
    getSessionCwd,
    resolveWorkspaceId,
    workspaceNameOf,
    deploy: {
      facts: collectFacts,
      getConfig: () => ({
        environments: currentEnvironments,
        connectionEnvironments: currentConnectionEnvironments,
        targets: config.deployTargets,
        kubectl: currentKubectl,
      }),
      hints: {
        list: (sessionId) => triggerRegistry.deployHintsOf(sessionId),
        confirm: (hint) => {
          clearDeployFactsCache()
          return triggerRegistry.recordDeployHint(hint)
        },
        remove: (sessionId, key) => {
          clearDeployFactsCache()
          return triggerRegistry.deleteDeployHints(sessionId, key)
        },
      },
      updateConfig: async (next) => {
        const environments = ((next as { environments?: unknown }).environments ?? []) as typeof config.environments
        const connectionEnvironments = ((next as { connectionEnvironments?: unknown }).connectionEnvironments ?? {}) as typeof config.connectionEnvironments
        const kubectl = next.kubectl as typeof config.kubectl
        if (editor !== undefined) {
          await writeDeployConfigToConfig(editor, name, {
            environments,
            connectionEnvironments,
            deployTargets: next.targets,
            kubectl,
          })
        } else {
          // 无 ConfigEditor（部分运行环境）：写入 deploy.json，并即时生效（无需重载）
          await saveDeployConfigFile(deployFile(profileDataDir()), {
            environments,
            connectionEnvironments,
            kubectl: kubectl as unknown as Record<string, unknown>,
          }, (m) => console.log(`[dsh-jenkins-panel] ${m}`))
        }
        currentEnvironments = environments
        currentConnectionEnvironments = connectionEnvironments
        currentKubectl = kubectl
        kubectlRunner = buildKubectlRunner()
        clearDeployFactsCache()
      },
    },
    settings: {
      get: async () => currentSettings,
      update: async (next) => {
        assertConnectionNamesUnique(next.connections)
        currentSettings = next
        registry.reload(next)
        if (editor) {
          // 0.2.0 存储归一：持久化目标 = 插件 Config 条目（profile patch；经 ConfigEditor
          // 校验/持久化，普通字段会触发本插件重载重放 apply，新实例从 Config 读到 next）。
          // 不 await：路由响应先回、重载随后发生（重载会卸载本路由，await 可能中断 HTTP 响应）；
          // 写入失败兜底回写 JSON 文件（下次启动 adoptOrMigrateSaved 重试收编）。
          void writeConnectionsToConfig(editor, name, next)
            .then(() => archiveSettings(file, (m) => console.log(`[dsh-jenkins-panel] ${m}`)))
            .catch(async (err) => {
              console.log(`[dsh-jenkins-panel] 配置写入 profile patch 失败（${messageOf(err)}），已内存生效；回退 JSON 文件持久化`)
              await saveSettings(file, next, (m) => console.log(`[dsh-jenkins-panel] ${m}`)).catch(() => {})
            })
        } else {
          await saveSettings(file, next)
        }
      },
    },
  })
}
