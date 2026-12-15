import { describe, expect, it, vi } from 'vitest'

import {
  assertKubeName,
  assertLabelSelector,
  classifyKubectlError,
  createKubectlRunner,
  parseKubectlJson,
  type ExecFileFn,
} from '../kubectl.js'

const config = { binary: 'kubectl', kubeconfig: '', timeoutMs: 8_000, context: '' }

function okExec(stdout: string): ExecFileFn {
  return vi.fn(async () => ({ stdout, stderr: '' }))
}

describe('assertKubeName（需求 §10.6：非法入参必须被拒绝）', () => {
  it('接受合法 DNS-1123 label', () => {
    expect(assertKubeName('kubeflow-dashboard', 'deployment')).toBe('kubeflow-dashboard')
    expect(assertKubeName('infra', 'namespace')).toBe('infra')
  })

  it('拒绝路径穿越、命令注入、大小写与空值', () => {
    expect(() => assertKubeName('../../etc/passwd', 'deployment')).toThrow()
    expect(() => assertKubeName('x; rm -rf /', 'namespace')).toThrow()
    expect(() => assertKubeName('Deploy', 'deployment')).toThrow()
    expect(() => assertKubeName('', 'deployment')).toThrow()
    expect(() => assertKubeName('-leading', 'deployment')).toThrow()
  })
})

describe('assertLabelSelector', () => {
  it('接受 k=v 列表', () => {
    expect(assertLabelSelector('app=demo,tier=web')).toBe('app=demo,tier=web')
  })

  it('拒绝空片段与非法字符', () => {
    expect(() => assertLabelSelector('')).toThrow()
    expect(() => assertLabelSelector('app')).toThrow()
    expect(() => assertLabelSelector('app=demo;rm')).toThrow()
  })
})

describe('createKubectlRunner（参数数组、无 shell、白名单）', () => {
  it('get deploy 生成固定参数形态并带 kubeconfig', async () => {
    const exec = okExec('{}')
    const runner = createKubectlRunner({ ...config, kubeconfig: '/tmp/kubeconfig' }, exec)
    const result = await runner.getDeploy('infra', 'kubeflow-dashboard')
    expect(result.ok).toBe(true)
    expect(exec).toHaveBeenCalledWith(
      'kubectl',
      ['--kubeconfig', '/tmp/kubeconfig', '--request-timeout', '8s', '-n', 'infra', 'get', 'deploy', 'kubeflow-dashboard', '-o', 'json'],
      expect.objectContaining({ timeout: 8_000 }),
    )
  })

  it('非法 namespace/deployment 时绝不启动子进程（需求 §10.6）', async () => {
    const exec = vi.fn<ExecFileFn>(async () => ({ stdout: '{}', stderr: '' }))
    const runner = createKubectlRunner(config, exec)
    const bad = await runner.getDeploy('x; rm -rf /', '../../etc/passwd')
    expect(bad.ok).toBe(false)
    expect(exec).not.toHaveBeenCalled()

    const badSelector = await runner.getPods('infra', 'app=demo;rm')
    expect(badSelector.ok).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })

  it('get pods 使用 -l selector', async () => {
    const exec = okExec('{"items":[]}')
    const runner = createKubectlRunner(config, exec)
    await runner.getPods('infra', 'app=demo')
    expect(exec).toHaveBeenCalledWith(
      'kubectl',
      ['--request-timeout', '8s', '-n', 'infra', 'get', 'pods', '-l', 'app=demo', '-o', 'json'],
      expect.anything(),
    )
  })

  it('超时 → timeout 分类，不重试', async () => {
    const exec = vi.fn<ExecFileFn>(async () => {
      throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', stderr: '' })
    })
    const runner = createKubectlRunner(config, exec)
    const result = await runner.getDeploy('infra', 'demo')
    expect(result).toMatchObject({ ok: false, kind: 'timeout' })
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('Forbidden → forbidden 分类（需求 §9.7）', async () => {
    const exec = vi.fn<ExecFileFn>(async () => {
      throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'Error from server (Forbidden): deployments.apps "demo" is forbidden' })
    })
    const runner = createKubectlRunner(config, exec)
    await expect(runner.getDeploy('infra', 'demo')).resolves.toMatchObject({ ok: false, kind: 'forbidden' })
  })

  it('kubectl 不存在 → unavailable 且提示检查 binary（需求 §10.7）', async () => {
    const exec = vi.fn<ExecFileFn>(async () => {
      throw Object.assign(new Error('spawn kubectl ENOENT'), { code: 'ENOENT', stderr: '' })
    })
    const runner = createKubectlRunner({ ...config, binary: '/nope/kubectl' }, exec)
    const result = await runner.getDeploy('infra', 'demo')
    expect(result).toMatchObject({ ok: false, kind: 'unavailable' })
    if (!result.ok) expect(result.message).toContain('kubectl.binary')
  })
})

describe('classifyKubectlError', () => {
  it('区分 not-found / 集群不可达 / 通用失败', () => {
    expect(classifyKubectlError({ stderr: 'Error from server (NotFound): deployments.apps "x" not found' }).kind).toBe('not-found')
    expect(classifyKubectlError({ stderr: 'Unable to connect to the server: dial tcp: i/o timeout' }).kind).toBe('unavailable')
    expect(classifyKubectlError({ stderr: 'weird failure' }).kind).toBe('failed')
  })
})

describe('listDeploys 缓存（避免面板 5s 刷新放大集群查询）', () => {
  it('TTL 内复用结果，避免重复调用 kubectl', async () => {
    const exec = okExec('{"items":[]}')
    const runner = createKubectlRunner(config, exec)
    await runner.listDeploys('infra', { context: 'ai-dx' })
    await runner.listDeploys('infra', { context: 'ai-dx' })
    expect(exec).toHaveBeenCalledTimes(1)
    // 不同 context / namespace 视为不同 key
    await runner.listDeploys('infra', { context: 'pre' })
    await runner.listDeploys('other', { context: 'ai-dx' })
    expect(exec).toHaveBeenCalledTimes(3)
  })

  it('失败不缓存（下轮立即重试）', async () => {
    let calls = 0
    const exec = vi.fn<ExecFileFn>(async () => {
      calls += 1
      throw Object.assign(new Error('boom'), { code: 1, stderr: 'error' })
    })
    const runner = createKubectlRunner(config, exec)
    await runner.listDeploys('infra', { context: 'ai-dx' })
    await runner.listDeploys('infra', { context: 'ai-dx' })
    expect(calls).toBe(2)
  })
})

describe('parseKubectlJson', () => {
  it('非法 JSON 返回 undefined', () => {
    expect(parseKubectlJson<{ a: number }>('{"a":1}')).toEqual({ a: 1 })
    expect(parseKubectlJson('<html>')).toBeUndefined()
  })
})