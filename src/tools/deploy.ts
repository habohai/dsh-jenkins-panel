/**
 * 部署事实工具（需求 §5 T1）
 *
 * 只有配置了 `deployTargets` 才会注册（需求 §8「未配置时工具不出现在模型可见工具列表里」）。
 * 入参与 `jenkins_build_wait` 保持一致：`triggerId` 或 `jobName`(+`buildNumber`)。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

import type { TriggerRegistry } from '../jenkins/registry.js'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { collectDeployFacts, type DeployFactsDeps } from '../jenkins/deploy/facts.js'
import { asJson, textContent } from './shared.js'

/** 部署事实工具依赖 */
export interface DeployToolsDeps extends DeployFactsDeps {
  triggerRegistry?: TriggerRegistry
  /** 当前会话（会话侧映射隔离用；缺省取 exec.agent.id） */
  sessionIdOf?: (exec: ToolRunContext) => string | undefined
}

/** 构造 `jenkins_deploy_facts`（未配置目标时返回空数组，由接线方决定是否注册） */
export function defineDeployTools(deps: DeployToolsDeps): ToolDefinition[] {
  return [
    defineTool({
      name: 'jenkins_deploy_facts',
      description:
        '读取一次构建的部署事实（只读）：部署到哪些 namespace/Deployment、当前镜像 tag 与 commit、rollout 是否完成、Pod 是否稳定、当前线上镜像是否就是本次构建的 commit；可选 ancestry 判定「这个 commit 是不是某分支的祖先」。不部署、不重启、不回滚。未配置 deployTargets 时返回未配置说明。',
      parameters: {
        connection: { type: 'string', description: '连接名（缺省走默认连接）' },
        jobName: { type: 'string', description: '任务名或路径（支持与其它工具一致的模糊解析；有 triggerId 时可省略）' },
        buildNumber: { type: 'integer', description: '构建号（缺省最新构建）' },
        triggerId: { type: 'string', description: '触发记录 id（提供时不需要 jobName/buildNumber）' },
        branch: { type: 'string', description: '给了才做 ancestry 判定（例如 dev）；只读，不 fetch' },
        repoPath: { type: 'string', description: 'ancestry 判定所用本地仓库路径；缺省取配置里的 repoPath' },
      },
      output: {
        schema: { type: 'json', description: '{ configured, build, targets[], ancestry?, warnings[] }' },
        render: (_args, value) => textContent(value),
      },
      async execute(args, exec) {
        // triggerId → 触发记录（沿用 wait 的习惯：id 优先，缺失时退回 jobName/buildNumber）
        let jobName = args.jobName
        let buildNumber = args.buildNumber
        let connection = args.connection
        if (args.triggerId !== undefined) {
          const record = deps.triggerRegistry?.all.find((item) => item.id === args.triggerId)
          if (record === undefined) throw new Error(`没有找到触发记录 ${args.triggerId}`)
          jobName = jobName ?? record.jobName
          buildNumber = buildNumber ?? record.buildNumber
          connection = connection ?? record.connection
        }
        if (jobName === undefined || jobName === '') throw new Error('需要 jobName（或提供 triggerId）')

        const sessionId = deps.sessionIdOf?.(exec) ?? exec.agent?.id
        const facts = await collectDeployFacts(deps, {
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(connection === undefined ? {} : { connection }),
          jobName,
          ...(buildNumber === undefined ? {} : { buildNumber }),
          ...(args.branch === undefined ? {} : { branch: args.branch }),
          ...(args.repoPath === undefined ? {} : { repoPath: args.repoPath }),
        })
        return asJson(facts)
      },
    }),
  ]
}