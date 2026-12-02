import { describe, expect, it, vi } from 'vitest'

import type { JenkinsClient } from '../../client.js'
import { collectDeployFacts, podSummaryOf, rolloutStateOf } from '../facts.js'
import type { GitRunner } from '../git.js'
import type { KubectlRunner, KubectlResult } from '../kubectl.js'
import type { DeployTargetConfig } from '../types.js'

/** 构造 Deployment JSON */
function deploymentJson(options: {
  image?: string
  replicas?: number
  updated?: number
  available?: number
  ready?: number
  generation?: number
  observed?: number
  condition?: { status: string; reason: string }
  selector?: Record<string, string>
  containerName?: string
} = {}): string {
  const {
    image = 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd',
    replicas = 1,
    updated = 1,
    available = 1,
    ready = 1,
    generation = 3,
    observed = 3,
    condition,
    selector = { app: 'kubeflow-dashboard' },
    containerName = 'main',
  } = options
  return JSON.stringify({
    metadata: { name: 'kubeflow-dashboard', generation },
    spec: {
      replicas,
      selector: { matchLabels: selector },
      template: { spec: { containers: [{ name: containerName, image }] } },
    },
    status: {
      observedGeneration: observed,
      updatedReplicas: updated,
      availableReplicas: available,
      readyReplicas: ready,
      conditions: condition === undefined ? [] : [{ type: 'Progressing', ...condition }],
    },
  })
}

function podsJson(items: Array<{ name: string; phase: string; restarts?: number; created?: string }>): string {
  return JSON.stringify({
    items: items.map((item) => ({
      metadata: { name: item.name, creationTimestamp: item.created ?? '2026-12-01T18:33:00Z' },
      status: { phase: item.phase, containerStatuses: [{ restartCount: item.restarts ?? 0 }] },
    })),
  })
}

/** 构建 JSON：commit 564fe78、参数 app_name=taichu-studio、分支 dev */
function buildJson(commit = '564fe789abcdef0123456789abcdef0123456789'): Record<string, unknown> {
  return {
    number: 5713,
    url: 'https://d.wair.ac.cn/job/ai-dx/5713/',
    result: 'SUCCESS',
    building: false,
    // 与 ai-dx 真实 #5713 对齐：2026-12-01 18:32:36 +08，耗时 94s
    timestamp: 1796121156019,
    duration: 94_322,
    actions: [
      { _class: 'hudson.model.ParametersAction', parameters: [
        { name: 'app_name', value: 'taichu-studio' },
        { name: 'GITEE_BRANCH', value: 'dev' },
      ] },
      { _class: 'hudson.plugins.git.util.BuildData', lastBuiltRevision: { SHA1: commit } },
    ],
  }
}

const TARGET: DeployTargetConfig = {
  connection: 'ai-dx',
  jobName: 'ai-dx',
  appNameParam: 'app_name',
  matches: { appName: 'taichu-studio' },
  targets: [{ namespace: 'infra', deployment: 'kubeflow-dashboard' }],
  repoPath: '/tmp/repo',
}

function clientStub(build: Record<string, unknown> = buildJson()): JenkinsClient {
  return {
    getAllJobsRecursive: vi.fn(async () => [
      { name: 'ai-dx', fullName: 'ai-dx', displayName: 'ai-dx', url: 'https://d.wair.ac.cn/job/ai-dx/' },
    ]),
    getBuildStatus: vi.fn(async () => build),
    getBuildInfo: vi.fn(async () => build),
  } as unknown as JenkinsClient
}

function kubectlStub(overrides: Partial<KubectlRunner> = {}): KubectlRunner {
  const ok = (stdout: string): KubectlResult => ({ ok: true, stdout })
  return {
    getDeploy: vi.fn(async () => ok(deploymentJson())),
    getPods: vi.fn(async () => ok(podsJson([{ name: 'kubeflow-dashboard-abc', phase: 'Running' }]))),
    rolloutStatus: vi.fn(async () => ok('deployment "kubeflow-dashboard" successfully rolled out')),
    ensureContext: vi.fn(async () => ok('ai-dx')),
    ...overrides,
  }
}

function gitStub(): GitRunner {
  return { isAncestor: vi.fn(async () => ({ isAncestor: true })) }
}

function deps(overrides: Partial<Parameters<typeof collectDeployFacts>[0]> = {}) {
  return {
    getClient: async () => clientStub(),
    targets: [TARGET],
    kubectl: kubectlStub(),
    git: gitStub(),
    ...overrides,
  }
}

describe('rolloutStateOf（纯函数）', () => {
  it('副本对齐且 observedGeneration 追平 → complete', () => {
    const state = rolloutStateOf(JSON.parse(deploymentJson()))
    expect(state).toMatchObject({ state: 'complete', replicas: 1, updated: 1, available: 1, ready: 1 })
  })

  it('可用副本不足 → progressing（需求 §9.2）', () => {
    const state = rolloutStateOf(JSON.parse(deploymentJson({ available: 0, ready: 0 })))
    expect(state.state).toBe('progressing')
  })

  it('ProgressDeadlineExceeded → failed', () => {
    const state = rolloutStateOf(
      JSON.parse(deploymentJson({ condition: { status: 'False', reason: 'ProgressDeadlineExceeded' } })),
    )
    expect(state.state).toBe('failed')
  })

  it('缩容到 0 → complete', () => {
    const state = rolloutStateOf(JSON.parse(deploymentJson({ replicas: 0, updated: 0, available: 0, ready: 0 })))
    expect(state.state).toBe('complete')
  })
})

describe('podSummaryOf（纯函数）', () => {
  it('计数、重启总数与最差 Pod', () => {
    const summary = podSummaryOf(
      JSON.parse(podsJson([
        { name: 'ok-1', phase: 'Running', restarts: 0 },
        { name: 'bad-1', phase: 'CrashLoopBackOff', restarts: 7, created: '2026-12-01T19:00:00Z' },
      ])),
    )
    expect(summary).toMatchObject({ total: 2, running: 1, restarts: 7 })
    expect(summary.worst).toMatchObject({ name: 'bad-1', phase: 'CrashLoopBackOff' })
    expect(summary.deployedAt).toBe('2026-12-01T19:00:00Z')
  })

  it('空 PodList 不报错', () => {
    expect(podSummaryOf({ items: [] })).toMatchObject({ total: 0, worst: null, deployedAt: null })
  })
})

describe('collectDeployFacts（需求 §10 验收口径）', () => {
  it('正常：镜像/commit/rollout/当前线上都对得上', async () => {
    const facts = await collectDeployFacts(deps(), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 })
    expect(facts.configured).toBe(true)
    expect(facts.build).toMatchObject({ commit: '564fe78', branch: 'dev', result: 'SUCCESS', buildNumber: 5713 })
    expect(facts.targets).toHaveLength(1)
    expect(facts.targets[0]).toMatchObject({
      namespace: 'infra',
      deployment: 'kubeflow-dashboard',
      commit: '564fe78',
      isCurrent: true,
      rollout: { state: 'complete', availableReplicas: 1, replicas: 1 },
      pods: { total: 1, running: 1, restarts: 0 },
      isCurrentEvidence: 'commit',
    })
    expect(facts.targets[0].image).toContain('taichu-studio:dev-564fe78-202612011833-amd')
  })

  it('名字不一致的第二个目标按配置解析（不推导）', async () => {
    const kubectl = kubectlStub({
      getDeploy: vi.fn(async () =>
        ({ ok: true, stdout: deploymentJson({ image: 'registry-dx.wair.ac.cn/taichu-web/taichu-web:dev-8537505-202612011833-amd' }) }) as KubectlResult),
    })
    const facts = await collectDeployFacts(
      deps({
        kubectl,
        targets: [{
          connection: 'ai-dx',
          jobName: 'ai-dx',
          matches: { appName: 'taichu-web-new' },
          targets: [{ namespace: 'infra', deployment: 'taichu-web-new' }],
        }],
        getClient: async () =>
          clientStub({
            ...buildJson('8537505abcdef0123456789abcdef012345678'),
            actions: [
              { parameters: [
                { name: 'app_name', value: 'taichu-web-new' },
                { name: 'GITEE_BRANCH', value: 'dev' },
              ] },
              { lastBuiltRevision: { SHA1: '8537505abcdef0123456789abcdef012345678' } },
            ],
          }),
      }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5712 },
    )
    expect(facts.targets[0]).toMatchObject({ deployment: 'taichu-web-new', commit: '8537505', isCurrent: true })
  })

  it('流水线仓库构建：pipeline commit 与应用 commit 不同，靠 tag 窗口判定（ai-dx 真实形态）', async () => {
    const facts = await collectDeployFacts(
      deps({
        getClient: async () =>
          clientStub({
            ...buildJson('a2e3e5637c6e7bdafb11e968887d4d898ab0dd90'),
            actions: [
              { parameters: [{ name: 'app_name', value: 'taichu-studio' }, { name: 'GITEE_BRANCH', value: 'dev' }] },
              { lastBuiltRevision: { SHA1: 'a2e3e5637c6e7bdafb11e968887d4d898ab0dd90' } },
            ],
          }),
      }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(facts.build).toMatchObject({ commit: '564fe78', pipelineCommit: 'a2e3e56' })
    expect(facts.targets[0]).toMatchObject({ commit: '564fe78', isCurrent: true, isCurrentEvidence: 'tag-window' })
  })

  it('被后续部署覆盖：isCurrent=false 且给出覆盖者（需求 §9.3）', async () => {
    const facts = await collectDeployFacts(
      deps({
        kubectl: kubectlStub({
          getDeploy: vi.fn(async () =>
            ({ ok: true, stdout: deploymentJson({ image: 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-9999999-202612020900-amd' }) }) as KubectlResult),
        }),
      }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(facts.targets[0].isCurrent).toBe(false)
    expect(facts.targets[0].isCurrentEvidence).toBe('tag-window')
    expect(facts.warnings.join('\n')).toContain('已被后续部署覆盖')
    expect(facts.warnings.join('\n')).toContain('dev-9999999')
  })

  it('rollout 未完成 → progressing（需求 §9.2）', async () => {
    const facts = await collectDeployFacts(
      deps({ kubectl: kubectlStub({ getDeploy: vi.fn(async () => ({ ok: true, stdout: deploymentJson({ available: 0, ready: 0 }) }) as KubectlResult) }) }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(facts.targets[0].rollout.state).toBe('progressing')
  })

  it('kubectl 超时：返回条目 + 告警，不抛错', async () => {
    const facts = await collectDeployFacts(
      deps({ kubectl: kubectlStub({ getDeploy: vi.fn(async () => ({ ok: false, kind: 'timeout', message: 'kubectl 超时' }) as KubectlResult) }) }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(facts.targets[0].rollout.state).toBe('unknown')
    expect(facts.warnings.join('\n')).toContain('kubectl 超时')
  })

  it('Forbidden：返回具体错误，不重试（需求 §9.7）', async () => {
    const getDeploy = vi.fn(async () => ({ ok: false, kind: 'forbidden', message: 'kubectl 无权限（Forbidden）' }) as KubectlResult)
    const facts = await collectDeployFacts(
      deps({ kubectl: kubectlStub({ getDeploy }) }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(getDeploy).toHaveBeenCalledTimes(1)
    expect(facts.warnings.join('\n')).toContain('Forbidden')
  })

  it('无匹配目标：targets 为空 + 说明，不猜（需求 §9.6）', async () => {
    const facts = await collectDeployFacts(deps(), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713, branch: undefined })
    expect(facts.targets).toHaveLength(1)

    const missed = await collectDeployFacts(
      deps({ getClient: async () => clientStub({ ...buildJson(), actions: [{ parameters: [{ name: 'app_name', value: 'other' }] }] }) }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(missed.configured).toBe(false)
    expect(missed.targets).toEqual([])
    expect(missed.warnings.join('\n')).toContain('没有匹配的部署目标')
  })

  it('未配置 deployTargets：configured=false + 明确说明', async () => {
    const facts = await collectDeployFacts(deps({ targets: [] }), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 })
    expect(facts.configured).toBe(false)
    expect(facts.warnings.join('\n')).toContain('未配置 deployTargets')
  })

  it('ancestry：给了 branch 才判定，且用配置的 repoPath', async () => {
    const git = gitStub()
    const withBranch = await collectDeployFacts(deps({ git }), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713, branch: 'dev' })
    expect(git.isAncestor).toHaveBeenCalledWith({ repoPath: '/tmp/repo', commit: '564fe78', branch: 'dev' })
    expect(withBranch.ancestry).toMatchObject({ branch: 'dev', remote: 'origin', checkedIn: '/tmp/repo', isAncestor: true })

    const withoutBranch = await collectDeployFacts(deps({ git }), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 })
    expect(withoutBranch.ancestry).toBeUndefined()
  })

  it('kubeContext：显式配置时带 context 查询并回显集群', async () => {
    const kubectl = kubectlStub()
    const facts = await collectDeployFacts(
      deps({ kubectl, targets: [{ ...TARGET, kubeContext: 'ai-dx' }] }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(kubectl.ensureContext).toHaveBeenCalledWith('ai-dx')
    expect(kubectl.getDeploy).toHaveBeenCalledWith('infra', 'kubeflow-dashboard', { context: 'ai-dx' })
    expect(facts.targets[0].cluster).toBe('ai-dx')
  })

  it('kubeContext 不存在：告警且不查询（绝不静默回退 current-context）', async () => {
    const kubectl = kubectlStub({
      ensureContext: vi.fn(async () => ({ ok: false, kind: 'failed', message: 'kube context "nope" 不存在（可用：ai-dx, pre）' }) as KubectlResult),
    })
    const facts = await collectDeployFacts(
      deps({ kubectl, targets: [{ ...TARGET, kubeContext: 'nope' }] }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(kubectl.getDeploy).not.toHaveBeenCalled()
    expect(facts.warnings.join('\n')).toContain('kube context nope 不可用')
  })

  it('未配置 kubeContext：按宿主机 context 查询并给出显式 warning', async () => {
    const kubectl = kubectlStub()
    const facts = await collectDeployFacts(deps({ kubectl }), { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 })
    expect(kubectl.getDeploy).toHaveBeenCalledWith('infra', 'kubeflow-dashboard', undefined)
    expect(facts.warnings.join('\n')).toContain('未配置 kubeContext')
  })

  it('kubectl.context 作为默认值（目标未配时）', async () => {
    const kubectl = kubectlStub()
    const facts = await collectDeployFacts(
      deps({ kubectl, defaultContext: 'pre' }),
      { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 },
    )
    expect(kubectl.getDeploy).toHaveBeenCalledWith('infra', 'kubeflow-dashboard', { context: 'pre' })
    expect(facts.targets[0].cluster).toBe('pre')
  })

  it('构建失败仍返回目标与事实（需求 §9.1）', async () => {
    const build = { ...buildJson(), result: 'FAILURE' }
    const facts = await collectDeployFacts(deps({ getClient: async () => clientStub(build) }), {
      connection: 'ai-dx',
      jobName: 'ai-dx',
      buildNumber: 5713,
    })
    expect(facts.build.result).toBe('FAILURE')
    expect(facts.targets).toHaveLength(1)
  })
})