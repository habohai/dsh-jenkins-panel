import { describe, expect, it, vi } from 'vitest'

import type { Context } from '@deepseek-ai/cordis'
import type { JenkinsClient } from '../../jenkins/client.js'
import { createConnectionRegistry } from '../../jenkins/connection.js'
import { registerJenkinsTools } from '../index.js'
import type { JenkinsToolsDeps } from '../shared.js'
import type { KubectlRunner } from '../../jenkins/deploy/kubectl.js'

/** 收集注册到的工具名（effect 立即执行） */
function collector() {
  const names: string[] = []
  const disposers: Array<() => void> = []
  const dispose = vi.fn(() => {
    for (const fn of disposers.reverse()) fn()
  })
  const ctx = {
    tools: {
      register: (tool: { name: string }) => {
        names.push(tool.name)
        const off = vi.fn()
        disposers.push(off)
        return off
      },
    },
    effect: (fn: () => unknown) => {
      const off = fn()
      return () => {
        if (typeof off === 'function') (off as () => void)()
        dispose()
      }
    },
  } as unknown as Context
  return { ctx, names }
}

function baseDeps(): JenkinsToolsDeps {
  return {
    registry: createConnectionRegistry({
      defaultConnection: 'prod',
      connections: [{ name: 'prod', url: 'https://jenkins.example.com', timeout: 30_000 }],
    }),
    getClient: async () => ({}) as JenkinsClient,
  }
}

const kubectl: KubectlRunner = {
  getDeploy: vi.fn(async () => ({ ok: true, stdout: '{}' }) as const),
  getPods: vi.fn(async () => ({ ok: true, stdout: '{}' }) as const),
  rolloutStatus: vi.fn(async () => ({ ok: true, stdout: '' }) as const),
  ensureContext: vi.fn(async () => ({ ok: true, stdout: 'ai-dx' }) as const),
  listDeploys: vi.fn(async () => ({ ok: true, stdout: '{"items":[]}' }) as const),
}

const git = { isAncestor: vi.fn(async () => ({ isAncestor: true })) }

describe('registerJenkinsTools 的条件注册（需求 §8/§10.5）', () => {
  it('未接线 deploy 时不注册 jenkins_deploy_facts，其余工具数量不变', () => {
    const { ctx, names } = collector()
    registerJenkinsTools(ctx, baseDeps())
    expect(names).toHaveLength(26)
    expect(names).not.toContain('jenkins_deploy_facts')
  })

  it('接线 deploy 后多一个 jenkins_deploy_facts', () => {
    const { ctx, names } = collector()
    registerJenkinsTools(ctx, {
      ...baseDeps(),
      deploy: { getClient: baseDeps().getClient, targets: [], environments: [], kubectl, git },
    })
    expect(names).toHaveLength(27)
    expect(names).toContain('jenkins_deploy_facts')
  })
})