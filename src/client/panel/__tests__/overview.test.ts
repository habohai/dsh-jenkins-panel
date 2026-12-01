/**
 * 总览视图纯函数单测（CLIENT-M2-03 阶段 6）
 *
 * 覆盖：状态过滤多选（matchesFilter：空选 = 全部）、状态点类映射（statusDotClass）、
 * 触发时间格式化（formatRecordTime）、triggered.list 查询构造（buildListQuery：
 * 空选不带 status）。
 */
import { describe, expect, it } from 'vitest'

import { buildListQuery, formatRecordTime, hasInFlightRecords, isExternalRecord, isSubagentRecord, matchesFilter, sessionSourceLabel, shortSessionId, overviewBranch, overviewJobPathVisible, overviewRecordLabel, overviewVersion, statusDotClass, workspaceFilterNotice } from '../overview-view.js'
import type { TriggerStatus } from '../../api.js'

describe('matchesFilter（状态过滤多选）', () => {
  it('empty selection means all', () => {
    expect(matchesFilter('ok', new Set())).toBe(true)
    expect(matchesFilter('running', new Set())).toBe(true)
  })

  it('single/multi selection filters', () => {
    expect(matchesFilter('running', new Set<TriggerStatus>(['running']))).toBe(true)
    expect(matchesFilter('ok', new Set<TriggerStatus>(['running']))).toBe(false)
    expect(matchesFilter('fail', new Set<TriggerStatus>(['running', 'fail']))).toBe(true)
    expect(matchesFilter('queued', new Set<TriggerStatus>(['running', 'fail']))).toBe(false)
  })
})

describe('statusDotClass（状态点映射）', () => {
  it('maps each trigger status to a dot class', () => {
    expect(statusDotClass('ok')).toBe('jenkins_stOk')
    expect(statusDotClass('fail')).toBe('jenkins_stFail')
    expect(statusDotClass('running')).toBe('jenkins_stRun')
    expect(statusDotClass('queued')).toBe('jenkins_stQueued')
    expect(statusDotClass('aborted')).toBe('jenkins_stAborted')
  })
})

describe('formatRecordTime（触发时间显示）', () => {
  it('formats epoch ms to local HH:MM:SS', () => {
    expect(formatRecordTime(1_700_000_000_000)).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('falls back to dash for invalid input', () => {
    expect(formatRecordTime(undefined)).toBe('—')
    expect(formatRecordTime(0)).toBe('—')
    expect(formatRecordTime(Number.NaN)).toBe('—')
    expect(formatRecordTime(Number.POSITIVE_INFINITY)).toBe('—')
  })
})

describe('buildListQuery（triggered.list 查询构造）', () => {
  it('omits status when selection is empty (all)', () => {
    expect(buildListQuery(new Set(), 50)).toEqual({ limit: 50 })
  })

  it('passes selected statuses in canonical order', () => {
    const selected = new Set<TriggerStatus>(['fail', 'queued'])
    expect(buildListQuery(selected, 50)).toEqual({ status: ['queued', 'fail'], limit: 50 })
  })
})

describe('workspaceFilterNotice（P0-b：当前工作区未解析时必须吭声）', () => {
  it('current + 未解析（false）→ 出提示', () => {
    expect(workspaceFilterNotice('current', false)).toContain('未能解析当前工作区')
  })

  it('current + 已解析 / 旧后端未标注 → 不提示', () => {
    expect(workspaceFilterNotice('current', true)).toBeNull()
    expect(workspaceFilterNotice('current', undefined)).toBeNull()
  })

  it('all → 永不提示（用户主动选了全部）', () => {
    expect(workspaceFilterNotice('all', false)).toBeNull()
    expect(workspaceFilterNotice('all', true)).toBeNull()
  })
})


describe('overviewRecordLabel（app_name 优先）', () => {
  it('prefixes app_name when present', () => {
    expect(overviewRecordLabel({ displayName: 'ai-dx', jobName: 'ai-dx', params: { app_name: 'taichu-web-new' } })).toBe(
      'taichu-web-new.ai-dx',
    )
  })

  it('keeps the display name when app_name is absent or already included', () => {
    expect(overviewRecordLabel({ displayName: 'ai-dx', jobName: 'ai-dx', params: {} })).toBe('ai-dx')
    expect(
      overviewRecordLabel({ displayName: 'taichu-web-new.ai-dx', jobName: 'ai-dx', params: { app_name: 'taichu-web-new' } }),
    ).toBe('taichu-web-new.ai-dx')
  })
})


describe('overviewBranch（第二行分支信息）', () => {
  it('prefers GITEE_BRANCH and strips origin/refs prefixes', () => {
    expect(overviewBranch({ params: { GITEE_BRANCH: 'dev' } })).toBe('dev')
    expect(overviewBranch({ params: { GIT_BRANCH: 'origin/release/1.2' } })).toBe('release/1.2')
    expect(overviewBranch({ params: { BRANCH_NAME: 'refs/heads/main' } })).toBe('main')
  })

  it('returns undefined when no branch parameter exists', () => {
    expect(overviewBranch({ params: {} })).toBeUndefined()
    expect(overviewBranch({ params: { GITEE_BRANCH: '   ' } })).toBeUndefined()
  })
})


describe('overviewVersion（Tag / 分支 / Commit）', () => {
  it('prefers tag, then branch, then commit', () => {
    expect(overviewVersion({ params: { TAG_NAME: 'v1.2.3', GITEE_BRANCH: 'dev', GIT_COMMIT: 'abcdef123456' } })).toEqual({
      kind: 'tag',
      value: 'v1.2.3',
    })
    expect(overviewVersion({ params: { GITEE_BRANCH: 'origin/dev' } })).toEqual({ kind: 'branch', value: 'dev' })
  })

  it('shortens commit hashes and strips ref prefixes', () => {
    expect(overviewVersion({ params: { GIT_COMMIT: 'abcdef1234567890' } })).toEqual({ kind: 'commit', value: 'abcdef12' })
    expect(overviewVersion({ params: { GIT_TAG: 'refs/tags/v2' } })).toEqual({ kind: 'tag', value: 'v2' })
  })
})


describe('overviewJobPathVisible（避免第二行重复）', () => {
  it('hides the job path when it equals the connection or is already in the label', () => {
    expect(overviewJobPathVisible({ connection: 'ai-dx', jobName: 'ai-dx' }, 'taichu-studio.ai-dx')).toBe(false)
    expect(overviewJobPathVisible({ connection: 'prod', jobName: 'ai-dx' }, 'taichu-studio.ai-dx')).toBe(false)
  })

  it('keeps a distinct folder path', () => {
    expect(overviewJobPathVisible({ connection: 'prod', jobName: 'folder/ai-dx' }, 'taichu-studio.ai-dx')).toBe(true)
  })
})


describe('isSubagentRecord（面板子任务标识）', () => {
  it('marks records whose session differs from the active session', () => {
    expect(isSubagentRecord({ agent: 'subagent' }, 'parent')).toBe(true)
    expect(isSubagentRecord({ agent: 'main' }, 'parent')).toBe(false)
    expect(isSubagentRecord({}, undefined)).toBe(false)
  })
})


describe('isExternalRecord（外部构建标识）', () => {
  it('marks only source=external records', () => {
    expect(isExternalRecord({ source: 'external' })).toBe(true)
    expect(isExternalRecord({ source: 'conversation' })).toBe(false)
  })
})


describe('sessionSourceLabel（记录来源）', () => {
  it('distinguishes external, subagent parent, and main session', () => {
    expect(sessionSourceLabel({ source: 'external', sessionId: 'x' })).toBe('外部构建')
    expect(sessionSourceLabel({ source: 'conversation', agent: 'subagent', sessionId: 'child', parentSessionId: 'abcdef123456' })).toBe('父会话 abcdef12')
    expect(sessionSourceLabel({ source: 'conversation', agent: 'subagent', sessionId: 'child', parentSessionId: 'abcdef123456' }, (id) => id === 'abcdef123456' ? '大模型训练重构' : undefined)).toBe('父会话 大模型训练重构')
    expect(sessionSourceLabel({ source: 'conversation', agent: 'main', sessionId: 'main123456' })).toBe('会话 main1234')
    expect(sessionSourceLabel({ source: 'conversation', agent: 'main', sessionId: 'main123456' }, () => '训练重构')).toBe('会话 训练重构')
    expect(shortSessionId(undefined)).toBe('—')
  })
})


describe('hasInFlightRecords（自动强制刷新判定）', () => {
  it('true only for queued/running records', () => {
    expect(hasInFlightRecords([{ status: 'queued' }])).toBe(true)
    expect(hasInFlightRecords([{ status: 'ok' }, { status: 'running' }])).toBe(true)
    expect(hasInFlightRecords([{ status: 'ok' }, { status: 'fail' }])).toBe(false)
  })
})
