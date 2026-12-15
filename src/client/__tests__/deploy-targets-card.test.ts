import { describe, expect, it } from 'vitest'

import {
  connectionEnvironmentsOfRows,
  deploySetOp,
  emptyConnEnvRow,
  rowsOfConnectionEnvironments,
  deployTargetsOfRows,
  emptyDeployRow,
  emptyEnvRow,
  environmentsOfRows,
  rowsOfDeployTargets,
  rowsOfEnvironments,
  validateConfigRows,
  validateDeployRow,
  validateEnvRow,
  type DeployRow,
  type EnvRow,
} from '../deploy-targets-card.js'

function envRow(patch: Partial<EnvRow> = {}): EnvRow {
  return { ...emptyEnvRow(), name: 'ai-dx-test', kubeContext: 'ai-dx', kubeconfig: '', namespaces: 'infra', ...patch }
}

function row(patch: Partial<DeployRow> = {}): DeployRow {
  return {
    ...emptyDeployRow(),
    connection: 'ai-dx',
    jobName: 'ai-dx',
    appName: 'taichu-studio',
    environment: 'ai-dx-test',
    imageRepo: 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio',
    exclude: '',
    repoPath: '',
    ...patch,
  }
}

describe('环境行 ↔ 配置', () => {
  it('namespaces 逗号/空白分隔，空值丢弃', () => {
    expect(environmentsOfRows([envRow({ namespaces: 'infra, embodied-ai  ,' })])).toEqual([
      { name: 'ai-dx-test', kubeContext: 'ai-dx', namespaces: ['infra', 'embodied-ai'] },
    ])
  })

  it('往返保持', () => {
    const configs = [{ name: 'ai-dx-test', kubeContext: 'ai-dx', namespaces: ['infra'] }]
    expect(environmentsOfRows(rowsOfEnvironments(configs))).toEqual(configs)
  })

  it('kubeContext 必填、至少一个 namespace', () => {
    expect(validateEnvRow(envRow({ kubeContext: '' }), ['ai-dx-test'])).toContain('kubeContext')
    expect(validateEnvRow(envRow({ namespaces: '' }), ['ai-dx-test'])).toContain('namespace')
    expect(validateEnvRow(envRow({ namespaces: 'Bad_NS' }), ['ai-dx-test'])).toContain('不合法')
  })

  it('环境名重复要报错', () => {
    expect(validateEnvRow(envRow(), ['ai-dx-test', 'ai-dx-test'])).toContain('重复')
  })
})

describe('映射行 ↔ 配置', () => {
  it('一个映射 = 一个环境 + 一个镜像仓库（不含 targets）', () => {
    expect(deployTargetsOfRows([row()])).toEqual([{
      connection: 'ai-dx',
      jobName: 'ai-dx',
      appNameParam: 'app_name',
      matches: { appName: 'taichu-studio' },
      environment: 'ai-dx-test',
      imageRepo: 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio',
    }])
  })

  it('exclude 逗号分隔并去空；repoPath 空则省略', () => {
    expect(deployTargetsOfRows([row({ exclude: 'canary, copy ,', repoPath: '/tmp/repo' })])[0]).toMatchObject({
      exclude: ['canary', 'copy'],
      repoPath: '/tmp/repo',
    })
  })

  it('空行跳过', () => {
    expect(deployTargetsOfRows([emptyDeployRow()])).toEqual([])
  })

  it('往返保持（含 exclude / repoPath）', () => {
    const configs = deployTargetsOfRows([row({ exclude: 'canary', repoPath: '/tmp/repo' })])
    expect(deployTargetsOfRows(rowsOfDeployTargets(configs))).toEqual(configs)
  })
})

describe('validateDeployRow（映射校验）', () => {
  it('合法行通过', () => {
    expect(validateDeployRow(row(), ['ai-dx-test'])).toBeNull()
  })

  it('环境必须已定义', () => {
    expect(validateDeployRow(row({ environment: 'nope' }), ['ai-dx-test'])).toContain('未定义')
  })

  it('镜像仓库必填且不能含 tag', () => {
    expect(validateDeployRow(row({ imageRepo: '' }), ['ai-dx-test'])).toContain('镜像仓库必填')
    expect(validateDeployRow(row({ imageRepo: 'registry/ns/app:dev-abc' }), ['ai-dx-test'])).toContain('格式不合法')
  })

  it('exclude 名必须是 DNS-1123', () => {
    expect(validateDeployRow(row({ exclude: 'Bad_Name' }), ['ai-dx-test'])).toContain('exclude')
  })

  it('整表校验带行号', () => {
    expect(validateConfigRows([envRow()], [row()])).toBeNull()
    const error = validateConfigRows([envRow()], [row(), row({ environment: 'nope' })])
    expect(error).toContain('映射第 2 行')
  })
})

describe('deploySetOp（插件页根 set 保留其它字段）', () => {
  it('只覆盖 environments / deployTargets / kubectl', () => {
    const op = deploySetOp(
      { panel: { defaultWidth: 560 }, registry: { ttlDays: 30 } },
      {
        environments: [],
        connectionEnvironments: { 'ai-dx': 'ai-dx-test' },
        targets: [],
        kubectl: { binary: 'kubectl', kubeconfig: '', timeoutMs: 8000, context: '' },
      },
    )
    expect(op.path).toEqual([])
    expect(op.value).toMatchObject({ panel: { defaultWidth: 560 }, registry: { ttlDays: 30 } })
    expect(op.value.environments).toEqual([])
    expect(op.value.deployTargets).toEqual([])
  })
})


describe('连接 → 环境 映射行', () => {
  it('往返保持，空值丢弃', () => {
    const map = { 'ai-dx': 'ai-dx-test', 'dx-2': 'pre' }
    expect(connectionEnvironmentsOfRows(rowsOfConnectionEnvironments(map))).toEqual(map)
    expect(connectionEnvironmentsOfRows([emptyConnEnvRow()])).toEqual({})
  })
})
