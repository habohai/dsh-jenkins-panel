import { describe, expect, it, vi } from 'vitest'

import { createExternalWatch, EXTERNAL_SESSION_ID } from '../external-watch.js'
import type { TriggerRecord, TriggerRegistry } from '../registry.js'

function conversationRecord(overrides: Partial<TriggerRecord> = {}): TriggerRecord {
  return {
    id: 'rec-1',
    connection: 'ai-dx',
    jobName: 'ai-dx',
    displayName: 'ai-dx',
    buildNumber: 10,
    params: {},
    status: 'ok',
    triggeredAt: 1,
    statusUpdatedAt: 2,
    sessionId: 'session-1',
    source: 'conversation',
    workspaceId: 'ws-1',
    workspaceName: 'ai-platform',
    ...overrides,
  }
}

describe('外部构建补录', () => {
  it('只补录已知 Job 的新构建，标记 external 且不通知/不分析', async () => {
    const records: TriggerRecord[] = [conversationRecord()]
    const recordTrigger = vi.fn(async (input: Partial<TriggerRecord>) => {
      const record = {
        id: `ext-${input.buildNumber}`,
        connection: input.connection ?? 'ai-dx',
        jobName: input.jobName ?? 'ai-dx',
        displayName: input.displayName ?? 'ai-dx',
        buildNumber: input.buildNumber,
        params: {},
        status: 'running',
        triggeredAt: 1,
        statusUpdatedAt: 2,
        sessionId: input.sessionId ?? EXTERNAL_SESSION_ID,
        source: 'external',
      } as TriggerRecord
      records.push(record)
      return record
    })
    const registry = { all: records, recordTrigger, save: vi.fn(async () => {}) } as unknown as TriggerRegistry
    const getAllBuildsForJob = vi.fn(async () => [
      { number: 10, url: 'u10', building: false, result: 'SUCCESS' },
      { number: 11, url: 'u11', building: false, result: 'FAILURE' },
    ])
    const watch = createExternalWatch({
      registry,
      getClient: async () => ({ getAllBuildsForJob } as never),
      intervalMs: 60_000,
      logger: () => {},
    })
    expect(await watch.scan()).toBe(1)
    expect(recordTrigger).toHaveBeenCalledWith(expect.objectContaining({
      jobName: 'ai-dx',
      buildNumber: 11,
      sessionId: EXTERNAL_SESSION_ID,
      source: 'external',
      notify: false,
      analyze: false,
      workspaceId: 'ws-1',
    }))
    expect(records.find((r) => r.buildNumber === 11)).toMatchObject({
      source: 'external',
      status: 'fail',
      rawResult: 'FAILURE',
    })
    expect((await watch.scan())).toBe(0)
  })

  it('building 且已超过 grace 的外部构建补录为 running', async () => {
    const records: TriggerRecord[] = [conversationRecord()]
    const recordTrigger = vi.fn(async (input: Partial<TriggerRecord>) => {
      const record = {
        id: `ext-${input.buildNumber}`,
        connection: input.connection ?? 'ai-dx',
        jobName: input.jobName ?? 'ai-dx',
        displayName: 'ai-dx',
        params: input.params ?? {},
        sessionId: EXTERNAL_SESSION_ID,
        status: 'queued',
        triggeredAt: Date.now(),
        ...input,
      } as TriggerRecord
      records.push(record)
      return record
    })
    const registry = { all: records, recordTrigger, save: vi.fn(async () => {}) } as unknown as TriggerRegistry
    const getAllBuildsForJob = vi.fn(async () => [
      { number: 12, url: 'u12', building: true, result: null, timestamp: Date.now() - 120_000 },
    ])
    const watch = createExternalWatch({
      registry,
      getClient: async () => ({ getAllBuildsForJob, getBuildInfo: vi.fn(async () => ({ actions: [{ causes: [{ userName: '梁印', userId: 'liangyin' }] }] })) } as never),
      intervalMs: 60_000,
      logger: () => {},
    })
    expect(await watch.scan()).toBe(1)
    expect(records.find((r) => r.buildNumber === 12)).toMatchObject({ source: 'external', status: 'running', triggerUser: '梁印' })
  })
})
