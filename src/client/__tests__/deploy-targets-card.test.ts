import { describe, expect, it } from 'vitest'

import {
  deploySetOp,
  deployTargetsOfRows,
  emptyDeployRow,
  rowsOfDeployTargets,
  validateDeployRow,
  validateDeployRows,
  type DeployRow,
} from '../deploy-targets-card.js'

function row(patch: Partial<DeployRow> = {}): DeployRow {
  return { ...emptyDeployRow(), connection: 'ai-dx', jobName: 'ai-dx', appName: 'taichu-studio', kubeContext: 'ai-dx', namespace: 'infra', deployment: 'kubeflow-dashboard', container: '', repoPath: '', ...patch }
}

describe('rowsOfDeployTargets / deployTargetsOfRows（表单与配置互转）', () => {
  it('多目标拆成多行，再归并回一条映射', () => {
    const configs = [{
      connection: 'ai-dx',
      jobName: 'ai-dx',
      matches: { appName: 'taichu-studio' },
      kubeContext: 'ai-dx',
      targets: [
        { namespace: 'infra', deployment: 'kubeflow-dashboard' },
        { namespace: 'infra', deployment: 'taichu-studio-api', container: 'api' },
      ],
      repoPath: '/tmp/repo',
    }]
    const rows = rowsOfDeployTargets(configs)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ kubeContext: 'ai-dx', namespace: 'infra' })
    expect(deployTargetsOfRows(rows)).toEqual([{ ...configs[0], appNameParam: 'app_name' }])
  })

  it('空行被跳过，不产生空映射', () => {
    expect(deployTargetsOfRows([emptyDeployRow()])).toEqual([])
  })

  it('不同 kubeContext 不会被误合并', () => {
    const rows = [row({ kubeContext: 'ai-dx' }), row({ kubeContext: 'pre' })]
    const configs = deployTargetsOfRows(rows)
    expect(configs).toHaveLength(2)
    expect(configs.map((c) => c.kubeContext)).toEqual(['ai-dx', 'pre'])
  })
})

describe('validateDeployRow / validateDeployRows（安全校验与 kubeContext 必填）', () => {
  it('合法行通过', () => {
    expect(validateDeployRow(row())).toBeNull()
  })

  it('kubeContext 必填（防止误查宿主机当前集群）', () => {
    expect(validateDeployRow(row({ kubeContext: '' }))).toContain('kubeContext')
  })

  it('namespace/Deployment 必须是 DNS-1123', () => {
    expect(validateDeployRow(row({ namespace: 'x; rm -rf /' }))).toContain('namespace')
    expect(validateDeployRow(row({ deployment: '../../etc/passwd' }))).toContain('Deployment')
    expect(validateDeployRow(row({ container: 'Bad_Name' }))).toContain('容器')
  })

  it('整表校验带行号；空表通过', () => {
    expect(validateDeployRows([])).toBeNull()
    const error = validateDeployRows([row(), row({ namespace: 'bad name' })])
    expect(error).toContain('第 2 行')
  })
})

describe('deploySetOp（插件页根 set 保留其它字段）', () => {
  it('只覆盖 deployTargets / kubectl，保留 panel/registry', () => {
    const op = deploySetOp(
      { panel: { defaultWidth: 560 }, registry: { ttlDays: 30 } },
      { targets: [], kubectl: { binary: 'kubectl', kubeconfig: '', timeoutMs: 8000, context: 'ai-dx' } },
    )
    expect(op.path).toEqual([])
    expect(op.value).toMatchObject({ panel: { defaultWidth: 560 }, registry: { ttlDays: 30 } })
    expect(op.value.kubectl).toMatchObject({ context: 'ai-dx' })
    expect(op.value.deployTargets).toEqual([])
  })
})
