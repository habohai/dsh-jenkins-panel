/**
 * 构建类工具（HOST-M1-06）：trigger/status/info/log/history/history_all/retry/cancel/delete/artifacts/wait（11 个）
 *
 * 契约来源：docs/interface-and-data-model.md §3/§4/§7。
 * - build_trigger 顺序（architecture §2.3）：解析名称 → 现拉参数 → 校验/合并 → 触发；
 *   成功后写触发记录注册表（recordTriggered，会话上下文缺失则跳过）；
 *   **不提供 wait 入口（用户要求取消）**：恒不等待、触发即返回 { queueId? }；
 * - build_retry 恒不等待（与 trigger 一致）：/rebuild 后立即返回，由通知或 wait 跟进；
 * - jenkins_build_wait：triggerId 事件驱动，手动 jobName+buildNumber 走 host 轮询；
 * - build_log：tail/limit 必带其一（无则拒绝，验收口径），超限追加分页提示。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

import { getAllBuildHistory } from '../jenkins/all-build-history.js'
import type { TriggerRecord, TriggerWaitResult } from '../jenkins/registry.js'
import type { BuildResult, ParameterDefinition } from '../jenkins/types.js'
import { redactParams } from '../jenkins/params.js'
import { ensureAsyncBuildPrompt, NEXT_ACTION_FIRE_AND_FORGET, NEXT_ACTION_NO_NOTIFICATION, NEXT_ACTION_WAIT_NOTIFICATION, triggerNotice } from '../prompts.js'
import { asJson, queueIdFromUrl, recordTriggered, resolveJobPath, sleep, textContent, type JenkinsToolsDeps } from './shared.js'

/** 参数合并：默认值（非空）打底 + 模型提供值覆盖（校验/合并口径） */
function mergeParams(
  definitions: ParameterDefinition[],
  provided?: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  for (const def of definitions) {
    const fallback = def.defaultParameterValue?.value
    if (fallback !== undefined && fallback !== null && fallback !== '') {
      merged[def.name] = fallback
    }
  }
  if (provided) {
    for (const [key, value] of Object.entries(provided)) merged[key] = value
  }
  return merged
}

const DEFAULT_WAIT_TIMEOUT_MS = 30 * 60_000
const MAX_WAIT_TIMEOUT_MS = 4 * 60 * 60_000
const MANUAL_POLL_MS = 5_000

function waitTimeoutOf(value: number | undefined): number {
  const requested = value ?? DEFAULT_WAIT_TIMEOUT_MS
  return Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1_000, Math.floor(requested)))
}

function resultForStatus(status: TriggerRecord['status']): string {
  if (status === 'ok') return 'SUCCESS'
  if (status === 'fail') return 'FAILURE'
  return 'ABORTED'
}

function terminalWaitPayload(record: TriggerRecord): Record<string, unknown> {
  return {
    triggerId: record.id,
    ...(record.queueId === undefined ? {} : { queueId: record.queueId }),
    ...(record.buildNumber === undefined ? {} : { buildNumber: record.buildNumber }),
    state: record.status,
    result: record.rawResult ?? resultForStatus(record.status),
    ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
    ...(record.buildUrl === undefined ? {} : { url: record.buildUrl }),
    ...(record.failureStage === undefined ? {} : { failureStage: record.failureStage }),
    timedOut: false,
    message: `构建已结束：${record.status}`,
  }
}

function waitResultPayload(result: TriggerWaitResult, triggerId: string | undefined, timeoutMs: number): Record<string, unknown> {
  if (result.kind === 'terminal') return terminalWaitPayload(result.record)
  if (result.kind === 'timeout') {
    return { ...(triggerId === undefined ? {} : { triggerId }), state: 'timeout', timedOut: true, timeoutMs, message: `等待超时（${timeoutMs}ms），构建可能仍在运行；可再次调用 jenkins_build_wait` }
  }
  if (result.kind === 'cancelled') {
    return { ...(triggerId === undefined ? {} : { triggerId }), state: 'cancelled', timedOut: false, message: '等待已取消' }
  }
  return { ...(triggerId === undefined ? {} : { triggerId }), state: 'not_found', timedOut: false, message: '未找到触发记录' }
}

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, Math.max(0, ms))
    timer.unref?.()
    function done(): void {
      signal?.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

async function waitForManualBuild(
  deps: JenkinsToolsDeps,
  args: { connection?: string; jobName: string; buildNumber: number; timeoutMs: number },
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const client = await deps.getClient(args.connection)
  const { fullName } = await resolveJobPath(client, args.jobName)
  const deadline = Date.now() + args.timeoutMs
  for (;;) {
    if (signal?.aborted === true) {
      return { state: 'cancelled', timedOut: false, message: '等待已取消' }
    }
    const info = await client.getBuildStatus(fullName, args.buildNumber)
    if (info.building !== true && info.result !== undefined) {
      const status = info.result === 'SUCCESS' || info.result === 'UNSTABLE'
        ? 'ok'
        : info.result === 'FAILURE' ? 'fail' : 'aborted'
      let failureStage: string | undefined
      if (status === 'fail') {
        try {
          const stages = await client.getBuildStages(fullName, args.buildNumber)
          failureStage = stages.find((stage) => stage.status.toUpperCase() === 'FAILED')?.name
        } catch {
          // 阶段接口不可用不阻断结果
        }
      }
      return {
        state: status,
        result: info.result,
        buildNumber: info.number ?? args.buildNumber,
        ...(info.duration === undefined ? {} : { durationMs: info.duration }),
        ...(info.url === undefined ? {} : { url: info.url }),
        ...(failureStage === undefined ? {} : { failureStage }),
        timedOut: false,
        message: `构建已结束：${status}`,
      }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return { state: 'timeout', timedOut: true, timeoutMs: args.timeoutMs, message: `等待超时（${args.timeoutMs}ms），构建可能仍在运行` }
    }
    await sleepWithSignal(Math.min(MANUAL_POLL_MS, remaining), signal)
  }
}

export function defineBuildTools(deps: JenkinsToolsDeps): ToolDefinition[] {
  return [
    defineTool({
      name: 'jenkins_build_delegate',
      description: '主 agent 新建 Jenkins 构建的默认且首选入口：交给独立 subagent，子 agent 内部 trigger(mode=wait) + wait + 失败日志分析，构建上下文不污染主会话。调用成功后必须立即结束本轮，等待 subagent 完成通知，不要调用 wait/jenkins_build_wait/sleep。需要 subagent 服务已接线。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径（多候选时由子 agent 停下询问）', required: true },
        parameters: { type: 'object', additionalProperties: true, description: '构建参数（覆盖默认值）' },
        name: { type: 'string', description: 'subagent 名称（可选，1-32 小写字母/数字/连字符）' },
      },
      output: { schema: { type: 'json', description: '{ subagent, childId, nextAction }' }, render: (_args, value) => textContent(value) },
      async execute(args, exec) {
        if (deps.startBuildSubagent === undefined) throw new Error('subagent 服务未接线，无法创建 build subagent')
        if (exec.agent === undefined) throw new Error('当前工具调用没有 agent，无法创建 subagent')
        if (typeof args.jobName !== 'string' || args.jobName === '') throw new Error('需要 jobName')
        ensureAsyncBuildPrompt(exec.agent)
        const child = await deps.startBuildSubagent({
          connection: args.connection,
          jobName: args.jobName,
          parameters: args.parameters,
          name: args.name,
        }, exec.agent, exec.signal)
        return asJson({
          subagent: child.name,
          childId: child.childId,
          nextAction: 'end_turn_wait_for_subagent_result',
          notice: 'subagent 已创建。请立即结束本轮，等待 subagent 完成通知；不要调用通用 wait、jenkins_build_wait 或 sleep。',
        })
      },
    }),

    defineTool({
      name: 'jenkins_build_trigger',
      description:
        '触发Jenkins任务构建。**主 agent 不应直接调用**：新建构建请用 jenkins_build_delegate；只有 build subagent 内部使用 mode=wait + jenkins_build_wait。直连触发后必须用 jenkins_build_wait({triggerId}) 等待，禁止通用 wait/sleep/轮询。内部顺序：解析名称 → 现拉参数 → 校验/合并 → 触发；成功后写入触发记录。恒不等待、立即返回。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径（多候选时停下询问）', required: true },
        parameters: { type: 'object', additionalProperties: true, description: '构建参数（覆盖默认值；缺省用任务默认参数）' },
        delay: { type: 'integer', description: '延迟触发（秒）' },
        mode: { type: 'string', description: 'async=完成通知（默认）；wait=不发通知并调用 wait；fire=不通知、不分析、不等待' },
        notify: { type: 'boolean', description: '构建完成时主动回推当前会话（mode=async 时生效，默认 true）' },
        analyze: { type: 'boolean', description: '失败时自动回推分析任务书（mode=async 时生效，默认 true）' },
      },
      output: { schema: { type: 'json', description: '{ triggerId?, queueId?, queueUrl?, jobName, displayName, status, notify, params }' }, render: (_args, value) => textContent(value) },
      async execute(args, exec) {
        const client = await deps.getClient(args.connection)
        const { fullName, displayName } = await resolveJobPath(client, args.jobName)
        const definitions = await client.getJobParams(fullName)
        const merged = mergeParams(definitions, args.parameters)
        const mode = args.mode === 'wait' ? 'wait' : args.mode === 'fire' ? 'fire' : 'async'
        const notify = mode === 'async' && deps.notifyDefault !== false && args.notify !== false
        const analyze = mode === 'async' && args.analyze !== false
        if (args.delay && args.delay > 0) await sleep(args.delay * 1000)
        const { queueUrl } = await client.triggerBuild(fullName, merged)
        const queueId = queueIdFromUrl(queueUrl)
        // 用户要求：取消 wait——恒不等待，触发即返回。triggerId 供后续通知幂等关联。
        const record = await recordTriggered(deps, exec, {
          connection: args.connection ?? deps.registry.defaultConnection,
          jobName: fullName,
          displayName: displayName ?? fullName,
          queueId,
          params: merged,
          notify,
          analyze,
        })
        ensureAsyncBuildPrompt(exec.agent)
        return asJson({
          ...(record === undefined ? {} : { triggerId: record.id }),
          ...(queueId === undefined ? {} : { queueId }),
          ...(queueUrl === undefined ? {} : { queueUrl }),
          jobName: fullName,
          displayName: displayName ?? fullName,
          status: 'queued',
          mode,
          notify,
          params: redactParams(merged),
          nextAction: mode === 'fire'
            ? NEXT_ACTION_FIRE_AND_FORGET
            : notify ? NEXT_ACTION_WAIT_NOTIFICATION : NEXT_ACTION_NO_NOTIFICATION,
          ...(record !== undefined && !notify && mode !== 'fire'
            ? { wait: { tool: 'jenkins_build_wait', arguments: { triggerId: record.id, timeoutMs: 1_800_000 } } }
            : {}),
          notice: notify
            ? triggerNotice(true)
            : '构建已异步触发；请立即调用 jenkins_build_wait({ triggerId }) 等待终态，不要使用通用 wait/sleep。',
        })
      },
    }),

    defineTool({
      name: 'jenkins_build_wait',
      description: '等待 Jenkins 构建进入终态（事件驱动，不轮询、不消耗模型等待 token）。优先传 triggerId；也可用 jobName+buildNumber 等手动构建。默认最多等 30 分钟，超时返回 timeout，可再次调用。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        triggerId: { type: 'string', description: '触发记录 id（jenkins_build_trigger 返回；优先使用）' },
        jobName: { type: 'string', description: '任务名或路径（无 triggerId 时用）' },
        buildNumber: { type: 'integer', description: '构建号（无 triggerId 时用）' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数（默认 1800000 = 30 分钟，最大 14400000）' },
      },
      output: { schema: { type: 'json', description: '{ state, result?, triggerId?, buildNumber?, durationMs?, url?, failureStage?, timedOut, message }' }, render: (_args, value) => textContent(value) },
      async execute(args, exec) {
        const timeoutMs = waitTimeoutOf(args.timeoutMs)
        if (args.triggerId !== undefined && args.triggerId !== '') {
          if (deps.triggerRegistry === undefined) throw new Error('触发记录注册表未接线，无法按 triggerId 等待')
          const result = await deps.triggerRegistry.waitForTerminal(args.triggerId, { timeoutMs, signal: exec.signal })
          return asJson(waitResultPayload(result, args.triggerId, timeoutMs))
        }
        if (args.jobName === undefined || args.buildNumber === undefined || args.buildNumber <= 0) {
          throw new Error('需要 triggerId，或 jobName + buildNumber')
        }
        return asJson(await waitForManualBuild(deps, {
          connection: args.connection,
          jobName: args.jobName,
          buildNumber: args.buildNumber,
          timeoutMs,
        }, exec.signal))
      },
    }),

    defineTool({
      name: 'jenkins_build_status',
      description: '获取Jenkins构建状态（BuildInfo；buildNumber 缺省为最新构建）。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号（缺省最新）' },
      },
      output: { schema: { type: 'json', description: 'BuildInfo' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        return asJson(await client.getBuildStatus(fullName, args.buildNumber))
      },
    }),

    defineTool({
      name: 'jenkins_build_info',
      description: '获取Jenkins构建详情（BuildInfo 全量原始 JSON：含参数 actions/产物 artifacts/变更集 changeSet，以 Jenkins 返回为准）。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号（缺省最新）' },
      },
      output: { schema: { type: 'json', description: 'BuildInfo（含原始扩展字段）' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        return asJson(await client.getBuildInfo(fullName, args.buildNumber))
      },
    }),

    defineTool({
      name: 'jenkins_build_log',
      description:
        '获取Jenkins构建日志（LogOutput：jobName/buildNumber/log/totalLines）。必须指定 tail 或 limit 之一（防止全量拉取）；超限时提示用 startLine/limit 分页。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号（缺省最新）' },
        startLine: { type: 'integer', description: '起始行号（0-based）' },
        limit: { type: 'integer', description: '从起始行向后取多少行' },
        tail: { type: 'integer', description: '取末尾 N 行（与 startLine/limit 互斥）' },
      },
      output: { schema: { type: 'json', description: 'LogOutput' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        if (args.limit == null && args.tail == null) {
          throw new Error('build_log 必须指定 tail 或 limit 之一（防止全量拉取日志；可用 startLine/limit 分页）')
        }
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        const out = await client.getBuildLog(fullName, args.buildNumber, {
          startLine: args.startLine,
          limit: args.limit,
          tail: args.tail,
        })
        const shown = out.log.split('\n').length
        if (out.totalLines > shown) {
          out.log += `\n…（日志共 ${out.totalLines} 行，已显示 ${shown} 行；可用 startLine/limit 分页查看更多）`
        }
        return asJson(out)
      },
    }),

    defineTool({
      name: 'jenkins_build_history',
      description: '获取Jenkins构建历史（BuildHistory：builds 摘要列表 + totalCount；支持状态过滤/数量限制）。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        limit: { type: 'integer', description: '最多返回条数（默认 20）' },
        status: { type: 'string', enum: ['SUCCESS', 'FAILURE', 'UNSTABLE', 'ABORTED', 'NOT_BUILT', 'IN_PROGRESS'], description: '按构建结果过滤' },
      },
      output: { schema: { type: 'json', description: 'BuildHistory' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        return asJson(await client.getBuildHistory(fullName, { limit: args.limit ?? 20, status: args.status as BuildResult | undefined }))
      },
    }),

    defineTool({
      name: 'jenkins_build_history_all',
      description:
        '分页获取当前 connection 下全部 Job 的历史构建摘要。跨 Job 按构建时间倒序归并；仅支持页码分页，不做结果/时间/时长过滤。单个 Job 的扫描窗口受 perJobLimit 限制，返回 scan.truncated 表示可能存在更早记录。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        page: { type: 'integer', description: '页码，从 1 开始（默认 1）' },
        pageSize: { type: 'integer', description: '每页返回条数（默认 100，最大 500）' },
        perJobLimit: { type: 'integer', description: '单 Job 最大扫描窗口（默认 500，最大 1000）' },
      },
      output: { schema: { type: 'json', description: 'AllBuildHistoryResult' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const connection = args.connection?.trim() || deps.registry.defaultConnection
        const client = await deps.getClient(connection)
        return asJson(
          await getAllBuildHistory(client, connection, {
            page: args.page,
            pageSize: args.pageSize,
            perJobLimit: args.perJobLimit,
          }),
        )
      },
    }),

    defineTool({
      name: 'jenkins_build_retry',
      description:
        '重试Jenkins构建（复用上次构建参数，POST /rebuild；成功后写触发记录）。**恒不等待**，立即返回。禁止 sleep/轮询；subagent wait 模式用 mode=wait，并调用 jenkins_build_wait。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        mode: { type: 'string', description: 'async=完成通知（默认）；wait=不发通知并调用 wait；fire=不通知、不分析、不等待' },
        notify: { type: 'boolean', description: '构建完成时主动回推当前会话（mode=async 时生效，默认 true）' },
        analyze: { type: 'boolean', description: '失败时自动回推分析任务书（mode=async 时生效，默认 true）' },
      },
      output: { schema: { type: 'json', description: '{ triggerId?, queueId?, queueUrl?, jobName, displayName, status, notify, params }' }, render: (_args, value) => textContent(value) },
      async execute(args, exec) {
        const client = await deps.getClient(args.connection)
        const { fullName, displayName } = await resolveJobPath(client, args.jobName)
        const mode = args.mode === 'wait' ? 'wait' : args.mode === 'fire' ? 'fire' : 'async'
        const notify = mode === 'async' && deps.notifyDefault !== false && args.notify !== false
        const analyze = mode === 'async' && args.analyze !== false
        const retry = await client.retryBuild(fullName)
        const queueUrl = retry?.queueUrl
        const queueId = queueIdFromUrl(queueUrl)
        // 用户要求：retry 同 trigger 取消 wait——恒不等待，重试即返回。
        const record = await recordTriggered(deps, exec, {
          connection: args.connection ?? deps.registry.defaultConnection,
          jobName: fullName,
          displayName: displayName ?? fullName,
          queueId,
          params: {},
          notify,
          analyze,
        })
        return asJson({
          ...(record === undefined ? {} : { triggerId: record.id }),
          ...(queueId === undefined ? {} : { queueId }),
          ...(queueUrl === undefined ? {} : { queueUrl }),
          jobName: fullName,
          displayName: displayName ?? fullName,
          status: 'queued',
          mode,
          notify,
          params: {},
          nextAction: mode === 'fire'
            ? NEXT_ACTION_FIRE_AND_FORGET
            : notify ? NEXT_ACTION_WAIT_NOTIFICATION : NEXT_ACTION_NO_NOTIFICATION,
          ...(record !== undefined && !notify && mode !== 'fire'
            ? { wait: { tool: 'jenkins_build_wait', arguments: { triggerId: record.id, timeoutMs: 1_800_000 } } }
            : {}),
          notice: notify
            ? triggerNotice(true)
            : '构建已异步触发；请立即调用 jenkins_build_wait({ triggerId }) 等待终态，不要使用通用 wait/sleep。',
        })
      },
    }),

    defineTool({
      name: 'jenkins_build_cancel',
      description: '停止（取消）正在运行的Jenkins构建任务。默认 mode=stop；若 stop 后构建仍卡在步骤中，用 mode=term 强制终止步骤；mode=kill 是最后手段（硬杀整条 Pipeline）。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号', required: true },
        mode: { type: 'string', description: '停止方式：stop（默认）/ term（强制终止步骤）/ kill（硬杀 Pipeline）' },
      },
      output: { schema: { type: 'json', description: '{ ok, message }' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        const mode = args.mode === 'term' || args.mode === 'kill' ? args.mode : 'stop'
        await client.cancelBuild(fullName, args.buildNumber, mode)
        const message = mode === 'term'
          ? `已请求强制终止运行步骤 ${fullName} #${args.buildNumber}`
          : mode === 'kill'
            ? `已请求硬终止 Pipeline ${fullName} #${args.buildNumber}`
            : `已请求停止 ${fullName} #${args.buildNumber}；若仍卡住可改用 mode=term`
        return asJson({ ok: true, message })
      },
    }),

    defineTool({
      name: 'jenkins_build_delete',
      description: '删除Jenkins构建记录。返回操作结果。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号', required: true },
      },
      output: { schema: { type: 'json', description: '{ ok, message }' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        await client.deleteBuild(fullName, args.buildNumber)
        return asJson({ ok: true, message: `已删除构建 ${fullName} #${args.buildNumber}` })
      },
    }),

    defineTool({
      name: 'jenkins_build_artifacts',
      description: '获取Jenkins构建产物列表（Artifact[]：displayPath/fileName/relativePath）。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径', required: true },
        buildNumber: { type: 'integer', description: '构建号（缺省最新）' },
      },
      output: { schema: { type: 'json', description: 'Artifact[]' }, render: (_args, value) => textContent(value) },
      async execute(args) {
        const client = await deps.getClient(args.connection)
        const { fullName } = await resolveJobPath(client, args.jobName)
        return asJson(await client.getBuildArtifacts(fullName, args.buildNumber))
      },
    }),
  ]
}
