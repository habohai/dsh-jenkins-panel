import { describe, expect, it } from 'vitest'

import { parseDeployLog, pickHint } from '../learn.js'

/** 取自 ai-dx #5713 的真实日志片段 */
const LOG = `
[2026-12-01T10:33:42Z] #24 pushing manifest for registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd@sha256:3c0065de 1.0s done
[2026-12-01T10:33:45Z] + kubectl -n infra '--kubeconfig=dx' apply -f .
[2026-12-01T10:33:57Z] deployment.apps/kubeflow-consumer configured
[2026-12-01T10:33:59Z] deployment.apps/kubeflow-dashboard configured
[2026-12-01T10:34:01Z] deployment.apps/kubeflow-dashboard-schedule configured
[2026-12-01T10:34:04Z] deployment.apps/kubeflow-watch configured
[2026-12-01T10:34:06Z] deployment.apps/kubeflow-dashboard-worker configured
[2026-12-01T10:34:07Z] + mkdir -pv ../cloud-native/ai-dx/taichu-studio
`

describe('parseDeployLog（真实 #5713 日志）', () => {
  it('解析出镜像仓库、tag、namespace、5 个服务和环境线索', () => {
    const result = parseDeployLog(LOG, { branch: 'dev' })
    expect(result.ambiguous).toBe(false)
    expect(result.buildTag).toBe('dev-564fe78-202612011833-amd')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]).toMatchObject({
      imageRepo: 'registry-dx.wair.ac.cn/taichu-studio/taichu-studio',
      tag: 'dev-564fe78-202612011833-amd',
      commit: '564fe78',
      namespace: 'infra',
      environmentToken: 'ai-dx',
      strength: 'manifest',
    })
    expect(result.candidates[0].deployments).toEqual([
      'kubeflow-consumer',
      'kubeflow-dashboard',
      'kubeflow-dashboard-schedule',
      'kubeflow-watch',
      'kubeflow-dashboard-worker',
    ])
  })

  it('分支不匹配的 tag 不被采纳', () => {
    const result = parseDeployLog(LOG, { branch: 'release' })
    expect(result.candidates).toHaveLength(0)
  })

  it('commit 不匹配的 tag 不被采纳', () => {
    expect(parseDeployLog(LOG, { branch: 'dev', commit: '8537505' }).candidates).toHaveLength(0)
  })

  it('多仓库 + 多 tag → ambiguous，交给人工确认', () => {
    const log = `${LOG}
#24 pushing manifest for registry-dx.wair.ac.cn/taichu-studio/other-app:dev-9999999-202612011900-amd@sha256:aa`
    const result = parseDeployLog(log, { branch: 'dev' })
    expect(result.candidates.length).toBe(2)
    expect(result.ambiguous).toBe(true)
    expect(pickHint(result)).toBeNull()
  })

  it('非部署日志：没有候选，不猜', () => {
    const result = parseDeployLog('[Pipeline] End of Pipeline\nFinished: SUCCESS', { branch: 'dev' })
    expect(result.candidates).toEqual([])
    expect(pickHint(result)).toBeNull()
  })

  it('只有 image: 行（无 manifest）也能识别，但强度较弱', () => {
    const result = parseDeployLog(
      "+ sed -i 's#image:.*#image: registry-dx.wair.ac.cn/taichu-studio/taichu-web:dev-8537505-202612011833-amd#g' x.yaml",
      { branch: 'dev' },
    )
    expect(result.candidates[0]).toMatchObject({
      imageRepo: 'registry-dx.wair.ac.cn/taichu-studio/taichu-web',
      strength: 'image',
    })
  })
})
