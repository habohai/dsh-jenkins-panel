/**
 * 部署目标匹配（部署事实；需求 §7 配置、§9.6 非部署构建）
 *
 * 匹配规则（全部显式、不做推导）：
 * 1. `connection` 缺省 = 任意连接；给了就必须与构建连接同名（大小写不敏感）；
 * 2. `jobName` 必须等于任务 fullName 或短名（`folder/job` 的末段）；
 * 3. 配了 `matches.appName` 时，构建参数 `appNameParam`（默认 `app_name`）必须相等。
 *
 * 无匹配 → 返回空数组（调用方据此返回 `targets: []` + 说明，而不是猜一个目标）。
 */
import type { DeployTargetConfig } from './types.js'

/** 匹配上下文 */
export interface DeployMatchContext {
  connection: string
  /** 解析后的任务 fullName */
  jobName: string
  params: Record<string, unknown>
}

/** 任务短名（`project/deploy` → `deploy`） */
export function shortJobName(jobName: string): string {
  const parts = jobName.split('/').filter((part) => part !== '')
  return parts[parts.length - 1] ?? jobName
}

/** 该构建命中的部署目标配置（保持配置顺序；需求 §9.8） */
export function matchDeployTargets(
  configs: readonly DeployTargetConfig[],
  context: DeployMatchContext,
): DeployTargetConfig[] {
  const short = shortJobName(context.jobName)
  return configs.filter((config) => {
    if (config.connection !== undefined && config.connection.trim() !== '') {
      if (config.connection.trim().toLowerCase() !== context.connection.trim().toLowerCase()) return false
    }
    const job = config.jobName.trim()
    if (job !== context.jobName && job !== short) return false
    const expected = config.matches?.appName
    if (expected === undefined) return true
    const paramName = config.appNameParam?.trim() || 'app_name'
    const actual = context.params[paramName]
    return typeof actual === 'string' && actual === expected
  })
}

/** 从构建参数取 app_name（面板/工具提示用） */
export function appNameOf(params: Record<string, unknown>, paramName = 'app_name'): string | null {
  const value = params[paramName]
  return typeof value === 'string' && value !== '' ? value : null
}