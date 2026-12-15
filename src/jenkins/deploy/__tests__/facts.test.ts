import { describe, expect, it, vi } from 'vitest'

import type { JenkinsClient } from '../../client.js'
import {
  buildWindowOf,
  collectDeployFacts,
  currentVerdict,
  podSummaryOf,
  rolloutStateOf,
} from '../facts.js'
import type { GitRunner } from '../git.js'
import type { KubectlRunner, KubectlResult } from '../kubectl.js'
import type { DeployEnvironment, DeployTargetConfig } from '../types.js'

const REPO = 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio'
const BUILD_TAG = 'dev-564fe78-202612011833-amd'
const OLD_TAG = 'dev-1111111-202611300900-amd'

/** 一个 Deployment 的最简 JSON */
function deploy(name: string, image: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    metadata: { name, generation: 3 },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: name } },
      template: { spec: { containers: [{ name: 'main', image }] } },
    },
    status: { observedGeneration: 3, updatedReplicas: 1, availableReplicas: 1, readyReplicas: 1 },
    ...extra,
  }
}

function deployList(items: Array<Record<string, unknown>>): string {
  return JSON.stringify({ items })
}

function podsJson(items: Array<{ name: string; phase: string; restarts?: number; created?: string }>): string {
  return JSON.stringify({
    items: items.map((item) => ({
      metadata: { name: item.name, creationTimestamp: item.created ?? '2026-12-01T18:37:00Z' },
      status: { phase: item.phase, containerStatuses: [{ restartCount: item.restarts ?? 0 }] },
    })),
  })
}

function buildJson(commit = 'a2e3e5637c6e7bdafb11e968887d4d898ab0dd90'): Record<string, unknown> {
  return {
    number: 5713,
    url: 'https://d.wair.ac.cn/job/ai-dx/5713/',
    result: 'SUCCESS',
    building: false,
    timestamp: 1796121156019,
    duration: 94_322,
    actions: [
      { parameters: [
        { name: 'app_name', value: 'taichu-studio' },
        { name: 'GITEE_BRANCH', value: 'dev' },
      ] },
      { lastBuiltRevision: { SHA1: commit } },
    ],
  }
}

const ENV: DeployEnvironment = { name: 'ai-dx-test', kubeContext: 'ai-dx', namespaces: ['infra'] }

function mapping(patch: Partial<DeployTargetConfig> = {}): DeployTargetConfig {
  return {
    connection: 'ai-dx',
    jobName: 'ai-dx',
    appNameParam: 'app_name',
    matches: { appName: 'taichu-studio' },
    environment: 'ai-dx-test',
    imageRepo: REPO,
    ...patch,
  }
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

/** 默认 kubectl：infra 里 5 个 taichu-studio 服务（本次 tag）+ 1 个旧 tag + 1 个同 Harbor 项目的无关镜像 */
function kubectlStub(overrides: Partial<KubectlRunner> = {}): KubectlRunner {
  const ok = (stdout: string): KubectlResult => ({ ok: true, stdout })
  const deployments = [
    deploy('kubeflow-dashboard', `${REPO}:${BUILD_TAG}`),
    deploy('kubeflow-consumer', `${REPO}:${BUILD_TAG}`),
    deploy('kubeflow-dashboard-schedule', `${REPO}:${BUILD_TAG}`),
    deploy('kubeflow-dashboard-worker', `${REPO}:${BUILD_TAG}`),
    deploy('kubeflow-watch', `${REPO}:${BUILD_TAG}`),
    deploy('kubeflow-dashboard-frontend', `${REPO}:${OLD_TAG}`),
    deploy('sysbench', 'swr.cn-central-221.ovaijisuan.com/taichu-studio/sysbench'),
  ]
  const byName = new Map(deployments.map((item) => [(item.metadata as { name: string }).name, item]))
  return {
    listDeploys: vi.fn(async () => ok(deployList(deployments))),
    getDeploy: vi.fn(async (_ns: string, name: string) => ok(JSON.stringify(byName.get(name) ?? deploy(name, `${REPO}:${BUILD_TAG}`)))),
    getPods: vi.fn(async () => ok(podsJson([{ name: 'pod-1', phase: 'Running' }]))),
    rolloutStatus: vi.fn(async () => ok('')),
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
    targets: [mapping()],
    environments: [ENV],
    kubectl: kubectlStub(),
    git: gitStub(),
    ...overrides,
  }
}

const input = { connection: 'ai-dx', jobName: 'ai-dx', buildNumber: 5713 }

describe('rolloutStateOf / podSummaryOf / buildWindowOf（纯函数）', () => {
  it('副本对齐且 observedGeneration 追平 → complete', () => {
    expect(rolloutStateOf(deploy('x', `${REPO}:${BUILD_TAG}`))).toMatchObject({ state: 'complete' })
  })

  it('可用副本不足 → progressing；ProgressDeadlineExceeded → failed', () => {
    const progressing = deploy('x', `${REPO}:${BUILD_TAG}`, {
      status: { observedGeneration: 3, updatedReplicas: 1, availableReplicas: 0, readyReplicas: 0 },
    })
    expect(rolloutStateOf(progressing).state).toBe('progressing')
    const failed = deploy('x', `${REPO}:${BUILD_TAG}`, {
      status: {
        observedGeneration: 3, updatedReplicas: 1, availableReplicas: 0, readyReplicas: 0,
        conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }],
      },
    })
    expect(rolloutStateOf(failed).state).toBe('failed')
  })

  it('Pod 汇总给最差的一个与最新部署时间', () => {
    const summary = podSummaryOf(JSON.parse(podsJson([
      { name: 'ok', phase: 'Running', restarts: 0 },
      { name: 'bad', phase: 'CrashLoopBackOff', restarts: 9, created: '2026-12-01T19:00:00Z' },
    ])))
    expect(summary).toMatchObject({ total: 2, running: 1, restarts: 9 })
    expect(summary.worst).toMatchObject({ name: 'bad' })
    expect(summary.deployedAt).toBe('2026-12-01T19:00:00Z')
  })

  it('buildWindowOf：有 timestamp/duration 才有窗口', () => {
    expect(buildWindowOf({}, 0)).toBeUndefined()
    expect(buildWindowOf({ timestamp: 1000, duration: 500 }, 0)).toEqual({ start: 1000, end: 1500 })
    expect(buildWindowOf({ timestamp: 1000, building: true }, 2000)).toEqual({ start: 1000, end: 2000 })
  })
})

describe('collectDeployFacts：自动发现（需求 v2）', () => {
  it('一次发现本次构建的 5 个服务，并把同仓库旧 tag 归为 siblings', async () => {
    const facts = await collectDeployFacts(deps(), input)
    expect(facts.configured).toBe(true)
    expect(facts.environment).toBe('ai-dx-test')
    expect(facts.build.commit).toBe('564fe78')
    expect(facts.targets.map((t) => t.deployment).sort()).toEqual([
      'kubeflow-consumer',
      'kubeflow-dashboard',
      'kubeflow-dashboard-schedule',
      'kubeflow-dashboard-worker',
      'kubeflow-watch',
    ])
    for (const target of facts.targets) {
      expect(target).toMatchObject({
        environment: 'ai-dx-test',
        cluster: 'ai-dx',
        tag: BUILD_TAG,
        commit: '564fe78',
        isCurrent: true,
        isCurrentEvidence: 'tag',
        rollout: { state: 'complete', availableReplicas: 1, replicas: 1 },
      })
    }
    expect(facts.siblings).toEqual([
      expect.objectContaining({ deployment: 'kubeflow-dashboard-frontend', tag: OLD_TAG, commit: '1111111' }),
    ])
  })

  it('精确匹配镜像仓库：同一 Harbor 项目下的 sysbench 不算本应用', async () => {
    const facts = await collectDeployFacts(deps(), input)
    expect(facts.targets.some((t) => t.deployment === 'sysbench')).toBe(false)
    expect(facts.siblings.some((s) => s.deployment === 'sysbench')).toBe(false)
  })

  it('exclude 可排除指定 Deployment', async () => {
    const facts = await collectDeployFacts(
      deps({ targets: [mapping({ exclude: ['kubeflow-watch'] })] }),
      input,
    )
    expect(facts.targets.map((t) => t.deployment)).not.toContain('kubeflow-watch')
  })

  it('环境未定义：告警且不查询', async () => {
    const kubectl = kubectlStub()
    const facts = await collectDeployFacts(
      deps({ kubectl, targets: [mapping({ environment: 'nope' })] }),
      input,
    )
    expect(kubectl.listDeploys).not.toHaveBeenCalled()
    expect(facts.warnings.join('\n')).toContain('找不到环境')
  })

  it('kube context 不存在：不查询（不静默回退 current-context）', async () => {
    const kubectl = kubectlStub({
      ensureContext: vi.fn(async () => ({ ok: false, kind: 'failed', message: 'kube context "nope" 不存在' }) as KubectlResult),
    })
    const facts = await collectDeployFacts(
      deps({ kubectl, environments: [{ ...ENV, kubeContext: 'nope' }] }),
      input,
    )
    expect(kubectl.listDeploys).not.toHaveBeenCalled()
    expect(facts.warnings.join('\n')).toContain('不可用')
    expect(facts.targets).toEqual([])
  })

  it('环境没有 namespaces：拒绝全集群扫描', async () => {
    const kubectl = kubectlStub()
    const facts = await collectDeployFacts(
      deps({ kubectl, environments: [{ ...ENV, namespaces: [] }] }),
      input,
    )
    expect(kubectl.listDeploys).not.toHaveBeenCalled()
    expect(facts.warnings.join('\n')).toContain('没有配置 namespaces')
  })

  it('环境里没有该镜像仓库的 Deployment：明确告警', async () => {
    const kubectl = kubectlStub({
      listDeploys: vi.fn(async () => ({ ok: true, stdout: deployList([deploy('other', 'registry/other/app:1')]) }) as KubectlResult),
    })
    const facts = await collectDeployFacts(deps({ kubectl }), input)
    expect(facts.targets).toEqual([])
    expect(facts.warnings.join('\n')).toContain('没有镜像仓库为')
  })

  it('无法判定本次 tag（构建没有任何 tag 在窗口内）：targets 空 + 告警，siblings 列出现状', async () => {
    const facts = await collectDeployFacts(
      deps({
        getClient: async () => clientStub({ ...buildJson(), timestamp: 1700000000000, duration: 1000 }),
      }),
      input,
    )
    expect(facts.targets).toEqual([])
    expect(facts.warnings.join('\n')).toContain('无法确定本次构建')
    expect(facts.siblings.length).toBeGreaterThan(0)
  })

  it('显式 targets 兜底：按 commit 判定 isCurrent', async () => {
    const facts = await collectDeployFacts(
      deps({
        targets: [mapping({
          imageRepo: '',
          targets: [{ namespace: 'infra', deployment: 'kubeflow-dashboard' }],
        })],
        kubectl: kubectlStub({
          getDeploy: vi.fn(async () => ({ ok: true, stdout: JSON.stringify(deploy('kubeflow-dashboard', `${REPO}:${BUILD_TAG}`)) }) as KubectlResult),
        }),
        getClient: async () => clientStub(buildJson('564fe789abcdef0123456789abcdef0123456789')),
      }),
      input,
    )
    expect(facts.targets).toHaveLength(1)
    expect(facts.targets[0]).toMatchObject({ commit: '564fe78', isCurrent: true, isCurrentEvidence: 'commit' })
  })

  it('构建失败仍返回部署事实', async () => {
    const facts = await collectDeployFacts(
      deps({ getClient: async () => clientStub({ ...buildJson(), result: 'FAILURE' }) }),
      input,
    )
    expect(facts.build.result).toBe('FAILURE')
    expect(facts.targets.length).toBe(5)
  })

  it('ancestry 用发现出的应用 commit', async () => {
    const git = gitStub()
    const facts = await collectDeployFacts(
      deps({ git, targets: [mapping({ repoPath: '/tmp/repo' })] }),
      { ...input, branch: 'dev' },
    )
    expect(git.isAncestor).toHaveBeenCalledWith({ repoPath: '/tmp/repo', commit: '564fe78', branch: 'dev' })
    expect(facts.ancestry).toMatchObject({ isAncestor: true, checkedIn: '/tmp/repo' })
  })
})

describe('构建已被 Jenkins 清理（404）', () => {
  it('返回明确告警而不是抛错', async () => {
    const client = clientStub()
    client.getBuildInfo = vi.fn(async () => { throw new Error('资源未找到（含 URL）——任务名可能是路径，尝试验证') })
    const facts = await collectDeployFacts(deps({ getClient: async () => client }), input)
    expect(facts.configured).toBe(false)
    expect(facts.targets).toEqual([])
    expect(facts.warnings.join('\n')).toContain('已不存在')
  })
})

describe('会话侧映射与日志自动学习（v3）', () => {
  const LOG = [
    '#24 pushing manifest for registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd@sha256:aa',
    "+ kubectl -n infra '--kubeconfig=dx' apply -f .",
    'deployment.apps/kubeflow-dashboard configured',
    'deployment.apps/kubeflow-watch configured',
  ].join('\n')

  it('已有会话 hint：直接按 hint 的镜像仓库发现，不再学习', async () => {
    const saveHint = vi.fn(async () => {})
    const getBuildLog = vi.fn(async () => LOG)
    const facts = await collectDeployFacts(
      deps({
        targets: [],
        connectionEnvironments: { 'ai-dx': 'ai-dx-test' },
        hintsOfSession: () => [{
          sessionId: 's1', connection: 'ai-dx', jobName: 'ai-dx', appName: 'taichu-studio',
          imageRepo: REPO, environment: 'ai-dx-test', namespace: 'infra', deployments: [],
          buildNumber: null, tag: null, confidence: 'log', learnedAt: 1,
        }],
        saveHint,
        getBuildLog,
      }),
      { ...input, sessionId: 's1' },
    )
    expect(facts.mappingSource).toBe('session-log')
    expect(facts.targets.length).toBe(5)
    expect(saveHint).not.toHaveBeenCalled()
    expect(getBuildLog).not.toHaveBeenCalled()
  })

  it('hint 带 Deployment 清单且列表未缓存：直接按名字并行取（快路径）', async () => {
    const listDeploys = vi.fn(async () => ({ ok: true as const, stdout: deployList([]) }))
    const getDeploy = vi.fn(async (_ns: string, name: string) =>
      ({ ok: true as const, stdout: JSON.stringify(deploy(name, `${REPO}:${BUILD_TAG}`)) }))
    const facts = await collectDeployFacts(
      deps({
        targets: [],
        connectionEnvironments: { 'ai-dx': 'ai-dx-test' },
        hintsOfSession: () => [{
          sessionId: 's1', connection: 'ai-dx', jobName: 'ai-dx', appName: 'taichu-studio',
          imageRepo: REPO, environment: 'ai-dx-test', namespace: 'infra',
          deployments: ['kubeflow-dashboard', 'kubeflow-watch'],
          buildNumber: null, tag: null, confidence: 'log', learnedAt: 1,
        }],
        kubectl: kubectlStub({ getDeploy, listDeploys, cachedDeploys: () => undefined }),
      }),
      { ...input, sessionId: 's1' },
    )
    expect(facts.targets.map((target) => target.deployment).sort()).toEqual(['kubeflow-dashboard', 'kubeflow-watch'])
    expect(getDeploy).toHaveBeenCalledTimes(2)
    // 后台预热列表缓存（不阻塞本次返回）
    expect(listDeploys).toHaveBeenCalledTimes(1)
  })

  it('成功构建 + 无映射：从日志学习并保存到会话', async () => {
    const saveHint = vi.fn(async () => {})
    const facts = await collectDeployFacts(
      deps({
        targets: [],
        connectionEnvironments: { 'ai-dx': 'ai-dx-test' },
        hintsOfSession: () => [],
        saveHint,
        getBuildLog: async () => LOG,
      }),
      { ...input, sessionId: 's1' },
    )
    expect(saveHint).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', imageRepo: REPO, environment: 'ai-dx-test', confidence: 'log',
      tag: BUILD_TAG, deployments: ['kubeflow-dashboard', 'kubeflow-watch'],
    }))
    expect(facts.mappingSource).toBe('session-log')
    expect(facts.targets.length).toBe(5)
  })

  it('失败构建不学习（用户决策：只在成功时学）', async () => {
    const saveHint = vi.fn(async () => {})
    const getBuildLog = vi.fn(async () => LOG)
    const facts = await collectDeployFacts(
      deps({
        targets: [],
        getClient: async () => clientStub({ ...buildJson(), result: 'FAILURE' }),
        hintsOfSession: () => [],
        saveHint,
        getBuildLog,
      }),
      { ...input, sessionId: 's1' },
    )
    expect(getBuildLog).not.toHaveBeenCalled()
    expect(saveHint).not.toHaveBeenCalled()
    expect(facts.targets).toEqual([])
  })

  it('日志多候选：不保存、needsConfig=true 并返回候选', async () => {
    const log = `${LOG}\n#24 pushing manifest for registry-dx.wair.ac.cn/taichu-studio/other:dev-9999999-202612011900-amd@sha256:aa`
    const saveHint = vi.fn(async () => {})
    const facts = await collectDeployFacts(
      deps({
        targets: [],
        connectionEnvironments: { 'ai-dx': 'ai-dx-test' },
        hintsOfSession: () => [],
        saveHint,
        getBuildLog: async () => log,
      }),
      { ...input, sessionId: 's1' },
    )
    expect(saveHint).not.toHaveBeenCalled()
    expect(facts.needsConfig).toBe(true)
    expect(facts.candidates.length).toBe(2)
    expect(facts.targets).toEqual([])
  })
})

describe('currentVerdict（显式路径的判定口径）', () => {
  const window = { start: 1796121156019, end: 1796121250341 }

  it('commit 直接相等优先', () => {
    expect(currentVerdict({ imageCommit: '564fe78', tag: BUILD_TAG, buildBranch: 'dev', pipelineCommit: '564fe789abc', window }))
      .toEqual({ isCurrent: true, evidence: 'commit' })
  })

  it('tag 时间落在窗口内 → true；窗口外 → false', () => {
    expect(currentVerdict({ imageCommit: '564fe78', tag: BUILD_TAG, buildBranch: 'dev', pipelineCommit: 'a2e3e56', window }).isCurrent).toBe(true)
    expect(currentVerdict({ imageCommit: '9999999', tag: 'dev-9999999-202612020900-amd', buildBranch: 'dev', pipelineCommit: 'a2e3e56', window }).isCurrent).toBe(false)
  })

  it('缺窗口 → null', () => {
    expect(currentVerdict({ imageCommit: null, tag: BUILD_TAG, buildBranch: 'dev', pipelineCommit: null, window: undefined }))
      .toEqual({ isCurrent: null, evidence: 'none' })
  })
})