# dsh-jenkins-panel 开发计划

> 基线：`0.2.0-rc.1`，当前 `main` 已包含右侧栏面板、触发记录、失败分析与构建完成通知。
> 本文记录“已实现 / 待实现 / 明确不做”，避免重复讨论和误实现。

## dsh 0.4.0-rc.1 适配

- 验证目标：0.4.0-rc.1（当前桌面运行版本 0.3.0-rc.5 仍保持兼容）。
- `engines.dsh` 扩为 `^0.3.0-rc.1 || ^0.4.0-rc.1`；peerDependencies 同步双系列；devDependencies 换成 0.4.0-rc.1 类型、cordis 4.3.0、schemastery 3.21.0（pnpm overrides 同步）。
- 对照 upgrade-guide（v0.3.0-rc.1 → v0.4.0-rc.1）：
  - `v0.4.0-alpha.3/llm-type-map-declarations`：`declare module '@deepseek-ai/dsh-llm'` 迁到 `@deepseek-ai/dsh-llm/types`（修复 3 个 MessageSource 类型错误；运行时无变化）。
  - `v0.4.0-alpha.1/cordis-associate-colon`：0.4 将关联服务键点号规范化为冒号，0.3 只认点号；`inject` 暂保留 `remote.credentials`，等放弃 0.3 后再迁移。
  - 其余影响面（agent 工厂、subagent outputSchema、tool registry selector、session/workspace API）本插件未使用，已核对无需改动。
- 验证：0.4.0-rc.1 类型下 typecheck / test 602 / build / lint 通过；0.3.0-rc.1 类型下 typecheck / test 602 / build 也通过（临时 worktree）。当前 0.3.0-rc.5 插件重载后启用。

## dsh 0.3.0-rc.1 适配

- 运行版本 0.3.0-rc.1；插件 `engines.dsh` 声明 `^0.3.0-rc.1`（此前无 engines，依赖 peer `^0.2.0-rc.2`，被 0.3 拒绝加载）。
- peer 依赖同步到 0.3 系列；本地 devDependencies 安装 0.3 类型用于 typecheck。
- 对照 upgrade-guide（v0.2.0-rc.2 → v0.3.0-alpha.1）：WebServer 路由默认 `auth: required`（本插件面板路由本就要求登录，无需匿名声明）；工具注册 `ctx.tools.register` 仍可用；客户端模块元信息为可选，旧式自注入 `<style>` 仍被支持。
- profile 配置行 id 修正为 bundle 行 id `@developerdh/dsh-jenkins-panel`（此前写成 `jenkins-panel`，配置从未生效）。
- 验证：插件重载成功、27 个工具可见；`jenkins_deploy_facts` 对 #5927 真实验证（日志学习 + 发现 + kubectl）。

## 部署事实（v1，可选能力）

- 需求：`docs/requirements/20261202-deploy-facts.md`（用户提出：主 agent 为回答「这次构建换了哪个镜像、生效没有、现在跑的是谁的代码」，要 4–8 次 kubectl 试错）。
- v1 交付：`jenkins_deploy_facts` 工具 + 构建详情「部署」区块 + `deployTargets`/`kubectl` 配置 + 单测。
- v1.1（同日）：集群维度改为显式 `kubeContext`，强制 `--context`，杜绝按宿主机 current-context 误查。
- v2（同日，用户提出「环境绑定 + 服务枚举不全」）：新增 `environments` 实体（kubeContext + namespaces），
  映射改为「环境 + 精确镜像仓库」，服务由 `kubectl get deploy` **自动发现**并按本次构建 tag 收敛；
  `isCurrent` 升级为 tag 严格相等；新增 `siblings`（同仓库落后服务）与面板配置区。
  实测发现 `--context ai-dx` 走 Rancher 模拟账号，一次列 Deployment 可达 ~60s，故加
  `--request-timeout` 与 15s 列表缓存，避免面板 5s 刷新放大成查询风暴。
- 取舍：v1 选宿主机 kubectl（零新依赖、kubeconfig 已在开发机），不选 k8s client（凭据与依赖成本高）；
  v2 再把事实源交给流水线产物 `deploy.json`（返回结构不变，实现层隔离）。
- rollout 结论从 Deployment status 推导（一次 `get deploy`，天然有界），不调 `rollout status` 等完成。
- `isCurrent` 强证据 = commit 直接相等；ai-dx 的流水线仓库构建用镜像 tag 的「分支 + 时间窗口」判定，
  证据记在 `isCurrentEvidence`，避免把流水线仓库 commit 误当成应用 commit。
- 集群维度：每映射显式 `kubeContext`，强制 `--context`，context 不存在 → 只告警不查询（防止按宿主机
  current-context 读到别的集群的事实）；面板设置卡片可编辑映射与 kubectl 配置。
- v3（同日，用户提出「映射应放会话侧、从日志自动学」）：
  - 全局只保留 `environments` + `connectionEnvironments` + `kubectl`（kubeContext 或 kubeconfig 均可）；
  - 会话侧 `deployHints`（存 registry，随 TTL 清理）：成功构建后从日志解析「镜像仓库/tag/namespace/
    Deployment 清单」，唯一则自动记录，多个候选则面板人工确认；
  - 失败/取消构建不学习（用户决策）；
  - 解析优先级：会话确认 > 会话日志 > 全局旧配置；
  - 实测 #5713 日志可完整解析出 5 个 Deployment，自动学习 + 发现端到端通过；
  - 无 `configEditor` 时部署配置落 `deploy.json` 并即时生效；构建被清理（404）时返回告警而非抛错；
  - 性能优化：hint 快路径（按 Session 学到的 Deployment 名并行 get，不列 namespace）、
    列表缓存 30s 并后台预热、部署事实 10s 缓存、复用列表里的 Deployment 本体、并行 Pod 查询。
- 明确不做：集群写操作、自动重试/部署、业务功能验收、分支流向策略。

## 当前状态

已完成：

- 右侧栏「Jenkins面板」页签，和「会话信息 / 任务」同属官方右侧栏；
- 构建取消 / 强制终止（stop → term → kill）能力，面板「强制终止」走 `/kill`；
- `jenkins_build_wait` 事件驱动等待（triggerId / 手动构建），支持超时和取消；
- subagent 构建模式：`jenkins_build_delegate` 自动创建子 agent，子 agent 用 `mode=wait` + wait，主 agent 只收摘要；面板从父会话/触发记录反推子会话工作区。
- 总览/任务/构建详情、日志、产物、工作空间；
- 多连接、凭据服务、设置页/插件页连接配置；
- 触发记录注册表（持久化、TTL、并发去重）；
- 失败自动分析（只读任务书）；
- 构建完成主动通知（默认成功，失败走 analysis）；
- 同会话 2 秒内完成合并；
- `triggerId` / `queueUrl` / 脱敏参数返回；
- 排队超过 30 秒的 `build_started`；
- 完成通知带 `triggerId`、版本、耗时、URL、失败阶段；
- 失败分析可建议重试，但只有用户明确要求才执行，禁止自动连续重试。

验证基线：

```text
lint / typecheck / test / build 通过
601 tests
```

## P0 / P1（已完成）

| 项 | 状态 |
|---|---|
| trigger 返回 triggerId/queueUrl/脱敏参数 | ✅ |
| 工具描述禁止 sleep/轮询 | ✅ |
| 构建完成通知（默认成功） | ✅ |
| 失败仍走 analysis，不重复通知 | ✅ |
| 排队 > 30s 的 build_started | ✅ |
| 完成通知补 triggerId / failureStage | ✅ |
| 失败分析给出重试建议但不自动重试 | ✅ |

## 已完成（续）

- subagent 构建模式与 wait；
- trigger 的 `mode=async|wait|fire` 与 `analyze` 开关；
- 通知离线 pending + 限次重试；
- 面板默认当前会话 + 直接 subagent；有在途构建时每 5s 强制刷新 Jenkins；真实来源标题/ID、外部/subagent 标识；
- 参数入口脱敏。

## P2（未实现）

### 1. 排队位置通知

- 面板已显示 queued 的 `why/stuck/blocked` 和「第 N/M 位」；
- 位置通过 `queue.list` 计算；
- 排队通知消息本身暂未带位置，避免额外唤醒。

### 2. 多构建批量策略

- 当前 2 秒内完成合并；
- 更长窗口/“等全部完成再通知”需要显式策略，不能默认等待全部，避免长构建阻塞。

### 3. 通知配置 UI（大部分完成）

- 插件页已暴露总开关、成功、失败、取消、开始；
- 开始阈值/debounce 已提供数值输入与保存；
- 与 `analysis.enabled` 同源。

## 其他已知缺口

- Jenkins CSRF crumb 已支持 403 自动重试（带 crumb + session cookie）；
- **外部构建补录**：插件用过的 Job 会补录 Jenkins UI 新构建；已有记录/queueId 跳过，构建开始 15 秒后补录；从未被插件使用的 Job 不补录；
- **多实例 registry 覆盖**：同一 profile 多实例同时写 registry.json 会互相覆盖，尚无文件锁/单写者模式；
- **失败摘要不落通知**：只给 `failureStage`，日志由模型调用 `jenkins_build_log`；
- **插件 host 日志无模型工具**：模型可读 Jenkins 构建日志，但读不到插件内部 host 日志；
- **成功/失败构建 wait E2E 已完成**（#5638 SUCCESS / #5607 FAILURE，failureStage=docker_login）；
- 通知重试使用 30s 起的指数退避（上限 5min，最多 5 次）。

## 里程碑

1. **M1（当前）**：右侧栏 UI、触发/通知闭环；
2. **M2**：通知配置 UI；
3. **M3**：排队位置/原因与可观测性；
4. **M4**：通知退避策略、队列位置。

## 设计约束

- 触发恒不等待；工具返回 `nextAction` 即时约束，首次使用后按 agent 懒注册系统提示（不污染其他会话）；
- 构建失败不自动重试；
- 通知投递重试 ≠ 构建重试；
- 参数响应/通知必须脱敏；
- 失败分析只读查日志，重试需用户明确要求；
- 通知默认只回 DSH Session；
- 同一构建只通知一次，通知带 `triggerId` / `buildNumber`。
