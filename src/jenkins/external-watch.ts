/**
 * 外部构建补录：Jenkins UI 直接触发的构建没有触发工具记录，也没有 session。
 * 只扫描插件已经用过的 Job（registry 中出现的 job），把比已知最大 buildNumber 更新的构建
 * 以 source='external'、session='external' 补入总览；不发送通知、不做失败自动分析。
 */
import type { JenkinsClient } from './client.js'
import { triggerUserOf } from './cause.js'
import type { BuildInfo } from './types.js'
import type { TriggerRecord, TriggerRegistry, TriggerStatus } from './registry.js'
import { UNKNOWN_WORKSPACE_ID } from './registry.js'

export const EXTERNAL_SESSION_ID = 'dsh-jenkins-panel:external'
const MAX_IMPORTS_PER_JOB = 20
/** 给插件触发记录落盘留出时间，避免把刚触发的构建误判为外部。
 * 大部分服务 1 分钟内完成，90s 会让外部构建延迟到下一轮才可见；15s 足够覆盖记录落盘，
 * 配合 queueId 去重进一步避免误判。 */
const EXTERNAL_GRACE_MS = 15_000

export interface ExternalWatchOptions {
  registry: TriggerRegistry
  getClient: (connection?: string) => Promise<JenkinsClient>
  intervalMs: number
  logger?: (message: string) => void
}

export interface ExternalWatch {
  start(): void
  stop(): void
  /** 立即扫描一次；返回补录条数（测试/手动刷新用） */
  scan(): Promise<number>
}

/** 从 ParametersAction 还原构建参数（外部构建没有触发工具入参）。 */
export function buildParamsOf(info: BuildInfo | null | undefined): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const action of info?.actions ?? []) {
    for (const p of action.parameters ?? []) {
      if (typeof p.name === 'string' && p.name !== '') params[p.name] = p.value
    }
  }
  return params
}

/** 回填历史记录缺失的 Jenkins 触发用户/外部构建参数（启动/扫描共用）。 */
export async function backfillTriggerMeta(
  registry: TriggerRegistry,
  getClient: (connection?: string) => Promise<JenkinsClient>,
  limit = 20,
): Promise<void> {
  const missing = registry.all
    .filter((record) =>
      record.metaResolved !== true &&
      record.buildNumber !== undefined &&
      record.buildNumber > 0 &&
      (record.triggerUser === undefined ||
        (record.source === 'external' && Object.keys(record.params).length === 0)),
    )
    .slice(0, limit)
  for (const record of missing) {
    let changed = true
    record.metaResolved = true
    try {
      const client = await getClient(record.connection)
      const details = await client.getBuildInfo(record.jobName, record.buildNumber)
      const user = triggerUserOf(details)
      if (user !== undefined && record.triggerUser !== user) {
        record.triggerUser = user
        changed = true
      }
      if (record.source === 'external' && Object.keys(record.params).length === 0) {
        const params = buildParamsOf(details)
        if (Object.keys(params).length > 0) {
          record.params = params
          changed = true
        }
      }
      if (changed) await registry.save()
    } catch {
      // 构建已被 Jenkins 清理（404）或瞬时失败：只记 metaResolved，避免每轮重复请求
    }
    if (changed) {
      try {
        await registry.save()
      } catch {
        // 写盘失败不影响扫描/启动
      }
    }
  }
}

function statusOf(info: BuildInfo): TriggerStatus {
  if (info.building === true) return 'running'
  if (info.result === 'FAILURE') return 'fail'
  if (info.result === 'ABORTED' || info.result === 'NOT_BUILT') return 'aborted'
  if (info.result === 'SUCCESS' || info.result === 'UNSTABLE') return 'ok'
  return 'running'
}

interface JobGroup {
  connection: string
  jobName: string
  displayName: string
  workspaceId?: string
  workspaceName?: string
  maxBuild: number
}

/** 从已有记录聚合出插件用过的 Job 与已知最大构建号。 */
function groupsOf(records: readonly TriggerRecord[]): JobGroup[] {
  const groups = new Map<string, JobGroup>()
  for (const record of records) {
    const key = `${record.connection}\u0000${record.jobName}`
    const group = groups.get(key) ?? {
      connection: record.connection,
      jobName: record.jobName,
      displayName: record.displayName,
      workspaceId: record.workspaceId,
      workspaceName: record.workspaceName,
      maxBuild: 0,
    }
    if (record.buildNumber !== undefined && record.buildNumber > group.maxBuild) group.maxBuild = record.buildNumber
    if (group.workspaceId === undefined && record.workspaceId !== undefined && record.workspaceId !== UNKNOWN_WORKSPACE_ID) {
      group.workspaceId = record.workspaceId
      group.workspaceName = record.workspaceName
    }
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function createExternalWatch(options: ExternalWatchOptions): ExternalWatch {
  const logger = options.logger ?? ((message: string) => console.log(message))
  let timer: ReturnType<typeof setInterval> | undefined
  let running = false

  const scan = async (): Promise<number> => {
    if (running) return 0
    running = true
    let imported = 0
    try {
      await backfillTriggerMeta(options.registry, options.getClient)


      for (const group of groupsOf(options.registry.all)) {
        try {
          const client = await options.getClient(group.connection)
          const builds = await client.getAllBuildsForJob(group.jobName, 50)
          const candidates = builds
            .filter((build) => build.number > group.maxBuild)
            .sort((a, b) => a.number - b.number)
            .slice(-MAX_IMPORTS_PER_JOB)
          for (const build of candidates) {
            // 同一 job/build 已有记录（插件 trigger/delegate）时绝不再造一条 external。
            if (options.registry.all.some((record) =>
              record.connection === group.connection &&
              record.jobName === group.jobName &&
              record.buildNumber === build.number,
            )) continue
            // 构建刚开始的 90 秒内不补录：插件触发记录可能还没落盘。
            // 但 building 本身不能跳过——Jenkins UI 触发的在途外部构建也要出现在面板，
            // 之后由 registry 的 in-flight 轮询更新终态。
            if (build.timestamp !== undefined && Date.now() - build.timestamp < EXTERNAL_GRACE_MS) continue
            const status = statusOf(build)
            let details: BuildInfo | undefined
            try {
              details = await client.getBuildInfo(group.jobName, build.number)
            } catch {
              // 详情只用于用户/参数展示，取不到仍按汇总补录
            }
            // 队列项 id 是比时间窗更强的去重键：插件触发的构建记录一定带 queueId。
            if (details?.queueId !== undefined &&
              options.registry.all.some((record) => record.queueId === details?.queueId)) continue
            const triggerUser = triggerUserOf(details)
            const params = buildParamsOf(details)
            const record = await options.registry.recordTrigger({
              connection: group.connection,
              jobName: group.jobName,
              displayName: group.displayName,
              buildNumber: build.number,
              params,
              sessionId: EXTERNAL_SESSION_ID,
              workspaceId: group.workspaceId,
              workspaceName: group.workspaceName,
              notify: false,
              analyze: false,
              source: 'external',
              agent: 'main',
            })
            record.status = status
            if (triggerUser !== undefined) record.triggerUser = triggerUser
            record.metaResolved = true
            record.rawResult = build.result
            record.statusUpdatedAt = Date.now()
            if (build.timestamp !== undefined) record.triggeredAt = build.timestamp
            if (build.duration !== undefined) record.durationMs = build.duration
            if (build.url !== undefined) record.buildUrl = build.url
            await options.registry.save()
            imported += 1
          }
        } catch (err) {
          logger(`[dsh-jenkins-panel] 外部构建扫描失败（${group.jobName}）：${err instanceof Error ? err.message : String(err)}`)
        }
      }
    } finally {
      running = false
    }
    return imported
  }

  return {
    start(): void {
      if (timer !== undefined) return
      void scan()
      timer = setInterval(() => { void scan() }, Math.max(10_000, options.intervalMs))
      timer.unref?.()
    },
    stop(): void {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    },
    scan,
  }
}
