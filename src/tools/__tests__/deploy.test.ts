import { describe, expect, it, vi } from 'vitest'

import { defineDeployTools } from '../deploy.js'
import type { TriggerRecord } from '../../jenkins/registry.js'
import type { KubectlRunner, KubectlResult } from '../../jenkins/deploy/kubectl.js'
import { runTool } from './helpers.js'

const JOB = { name: 'ai-dx', fullName: 'ai-dx', displayName: 'ai-dx', url: 'https://d.wair.ac.cn/job/ai-dx/' }

const BUILD = {
  number: 5713,
  url: 'https://d.wair.ac.cn/job/ai-dx/5713/',
  result: 'SUCCESS',
  building: false,
  timestamp: 1796121156019,
  duration: 94_322,
  actions: [
    { parameters: [{ name: 'app_name', value: 'taichu-studio' }, { name: 'GITEE_BRANCH', value: 'dev' }] },
    { lastBuiltRevision: { SHA1: '564fe789abcdef0123456789abcdef0123456789' } },
  ],
}

function kubectl(): KubectlRunner {
  const ok = (stdout: string): KubectlResult => ({ ok: true, stdout })
  return {
    getDeploy: vi.fn(async () => ok(JSON.stringify({
      metadata: { name: 'kubeflow-dashboard', generation: 1 },
      spec: { replicas: 1, selector: { matchLabels: { app: 'x' } }, template: { spec: { containers: [{ name: 'main', image: 'reg/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd' }] } } },
      status: { observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1, readyReplicas: 1 },
    }))),
    getPods: vi.fn(async () => ok(JSON.stringify({ items: [] }))),
    rolloutStatus: vi.fn(async () => ok('')),
    ensureContext: vi.fn(async () => ({ ok: true as const, stdout: 'ai-dx' })),
    listDeploys: vi.fn(async () => ({ ok: true as const, stdout: JSON.stringify({ items: [{ metadata: { name: 'kubeflow-dashboard', generation: 1 }, spec: { replicas: 1, selector: { matchLabels: { app: 'x' } }, template: { spec: { containers: [{ name: 'main', image: 'reg/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd' }] } } }, status: { observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1, readyReplicas: 1 } }] }) })),
  }
}

function deps(overrides: Record<string, unknown> = {}) {
  const client = {
    getAllJobsRecursive: vi.fn(async () => [JOB]),
    getBuildStatus: vi.fn(async () => BUILD),
    getBuildInfo: vi.fn(async () => BUILD),
  }
  return {
    getClient: async () => client,
    environments: [{ name: 'ai-dx-test', kubeContext: 'ai-dx', namespaces: ['infra'] }],
    targets: [{ connection: 'ai-dx', jobName: 'ai-dx', matches: { appName: 'taichu-studio' }, environment: 'ai-dx-test', imageRepo: 'reg/taichu-studio/taichu-studio' }],
    kubectl: kubectl(),
    git: { isAncestor: vi.fn(async () => ({ isAncestor: true })) },
    client,
    ...overrides,
  }
}

function toolOf(bed: ReturnType<typeof deps>) {
  const tools = defineDeployTools(bed as never)
  return new Map(tools.map((tool) => [tool.name, tool]))
}

describe('jenkins_deploy_facts', () => {
  it('按 jobName/buildNumber 返回部署事实', async () => {
    const bed = deps()
    const value = await runTool(toolOf(bed).get('jenkins_deploy_facts')!, { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 }) as {
      configured: boolean
      targets: Array<{ deployment: string; commit: string | null; isCurrent: boolean | null }>
    }
    expect(value.configured).toBe(true)
    expect(value.targets[0]).toMatchObject({ deployment: 'kubeflow-dashboard', commit: '564fe78', isCurrent: true })
  })

  it('triggerId 可替代 jobName/buildNumber（沿用 wait 的入参习惯）', async () => {
    const bed = deps()
    const record = {
      id: 'rec-1',
      connection: 'ai-dx',
      jobName: 'ai-dx',
      displayName: 'ai-dx',
      params: {},
      sessionId: 's1',
      source: 'conversation',
      status: 'ok',
      buildNumber: 5713,
      triggeredAt: Date.now(),
    } as TriggerRecord
    const value = await runTool(
      toolOf({ ...bed, triggerRegistry: { all: [record] } } as never).get('jenkins_deploy_facts')!,
      { triggerId: 'rec-1' },
    ) as { build: { buildNumber: number | null }; targets: unknown[] }
    expect(value.build.buildNumber).toBe(5713)
    expect(value.targets).toHaveLength(1)
  })

  it('未知 triggerId 报错（不静默）', async () => {
    const bed = deps({ triggerRegistry: { all: [] } })
    await expect(
      runTool(toolOf(bed).get('jenkins_deploy_facts')!, { triggerId: 'missing' }),
    ).rejects.toThrow(/没有找到触发记录/)
  })

  it('既无 jobName 也无 triggerId 时报错', async () => {
    const bed = deps()
    await expect(runTool(toolOf(bed).get('jenkins_deploy_facts')!, {})).rejects.toThrow(/需要 jobName/)
  })
})