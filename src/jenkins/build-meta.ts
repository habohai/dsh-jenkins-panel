/**
 * 构建元信息提取（参数、commit、分支）
 *
 * 从 Jenkins `build.status` 的原始 actions 里取确定性事实，供「部署事实」与外部构建
 * 补录共用：
 * - `buildParamsOf`：`hudson.model.ParametersAction.parameters` → `{ name: value }`；
 * - `buildCommitOf`：Git 插件 `hudson.plugins.git.util.BuildData.lastBuiltRevision.SHA1`；
 * - `buildBranchOf`：优先构建参数里的分支参数（`GITEE_BRANCH` / `BRANCH` / `GIT_BRANCH`）。
 */
import type { BuildInfo } from './types.js'

/** 分支参数优先级（与触发工具的参数约定保持一致） */
const BRANCH_PARAMS = ['GITEE_BRANCH', 'BRANCH', 'GIT_BRANCH', 'branch'] as const

/** 从 ParametersAction 还原构建参数 */
export function buildParamsOf(info: BuildInfo | null | undefined): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const action of info?.actions ?? []) {
    for (const p of action.parameters ?? []) {
      if (typeof p.name === 'string' && p.name !== '') params[p.name] = p.value
    }
  }
  return params
}

/** 构建产出的 commit（前 7 位小写）；拿不到为 null */
export function buildCommitOf(info: BuildInfo | null | undefined): string | null {
  const actions = (info?.actions ?? []) as Array<Record<string, unknown>>
  for (const action of actions) {
    const revision = action['lastBuiltRevision'] as { SHA1?: unknown } | undefined
    const sha = revision?.SHA1
    if (typeof sha === 'string' && /^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7).toLowerCase()
  }
  return null
}

/** 构建分支：优先参数，其次 Git BuildData 的 branch 名（去掉 `refs/remotes/origin/` 前缀） */
export function buildBranchOf(
  info: BuildInfo | null | undefined,
  params: Record<string, unknown> = buildParamsOf(info),
): string | null {
  for (const key of BRANCH_PARAMS) {
    const value = params[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  const actions = (info?.actions ?? []) as Array<Record<string, unknown>>
  for (const action of actions) {
    const revision = action['lastBuiltRevision'] as { branch?: Array<{ name?: unknown }> } | undefined
    const name = revision?.branch?.[0]?.name
    if (typeof name === 'string' && name !== '') {
      return name.replace(/^refs\/remotes\/[^/]+\//, '').replace(/^refs\/heads\//, '')
    }
  }
  return null
}