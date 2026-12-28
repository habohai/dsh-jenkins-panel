<p align="center">
  <img src="./assets/logo.svg" width="112" height="112" alt="dsh-jenkins-panel logo">
</p>

# dsh-jenkins-panel

面向 Jenkins 的 [DeepSeek Harness](https://www.deepseek.com) (dsh) 插件：让 dsh 里的 AI 直接触发、跟踪、排查 Jenkins 构建，并提供一个 dsh 官方右侧栏可视化面板。

> DeepSeek Harness (dsh) plugin for Jenkins: AI-invocable `jenkins_*` tools, a panel on the dsh official right-sidebar, connection & token settings card, and automatic build-failure analysis pushed back into the triggering session.

## 功能

- **部署事实（可选，默认关闭）**：配置部署环境后新增 `jenkins_deploy_facts` 工具——一次调用回答「这次构建部署到哪些 Deployment、当前镜像 tag/commit、rollout 是否生效、Pod 是否稳定、现在线上是不是我的代码」，并可选做 `git merge-base --is-ancestor` 的 ancestry 判定。全局只配「环境（kubeContext/namespaces）」和「Jenkins 连接 → 环境」，服务清单由每个会话的成功构建日志自动学习，不用手写 Deployment。只读（`kubectl get deploy/get pods`），不部署/不重启/不回滚。
- **AI 工具（host 半）**：26 个 `jenkins_*` 工具对模型可见；配置了部署环境后额外注册 `jenkins_deploy_facts`（共 27 个）——构建触发/状态/日志/历史/产物、任务搜索与智能解析（多候选停下询问）、队列/工作空间/连接测试等；触发成功自动写入触发记录注册表（持久化，跨重启保留）。
- **右侧栏面板（client 半）**：接入 dsh 官方右侧栏，含总览（默认当前会话及其直接 subagent 的构建记录；可切换全部会话；状态过滤实时刷新）、任务（多连接切换 + 多层级折叠树 + 搜索）、构建详情（日志 tail/分段/自动跟随/复制，操作按钮在日志框上方；产物页同时展示本次构建的部署镜像与 Jenkins 归档产物；工作空间路径/清理；取消 / 强制终止）。
- **工作空间路径**：Pipeline 跑在 Kubernetes 临时 Pod 上时控制器 `/ws` 不可达，插件会回退解析最近构建日志里的 `Running on <pod> in <path>` / `WORKSPACE=`，并展示运行节点；这类流水线的工作空间清理可能无效。
- **失败自动分析**：对话触发的构建失败（FAILURE）后，自动向触发会话回推一条分析任务书，由会话内 AI 只读排查日志并输出结构化失败总结（结论 / 关键报错 / 可能原因 / 修复建议）。可在配置中关闭。
- **构建完成主动通知**：插件触发的构建成功后默认主动回推触发会话一条短通知（任务、应用、版本、耗时、链接），模型可直接结束 turn，无需 sleep/轮询；`notify=false` 可对单次触发关闭。失败默认仍走自动分析，避免重复唤醒。
- **外部构建补录**：插件会扫描已经用过的 Job，把 Jenkins UI 直接触发的新构建以「外部」记录补入总览；已有记录/queueId 跳过；构建开始 15 秒后补录（在途显示为构建中），避免与 delegate/trigger 竞态。不通知、不自动分析。
- **自动 build subagent**：`jenkins_build_delegate` 直接创建独立 subagent，子 agent 内完成 `trigger(mode=wait) → wait → 失败日志分析`，主 agent 只收摘要。
- **构建等待**：`jenkins_build_wait` 事件驱动等待终态，不轮询、不消耗模型等待 token；优先按 `triggerId` 等待，也可按 `jobName + buildNumber` 等手动构建。
- **触发元信息**：`jenkins_build_trigger` / `jenkins_build_retry` 立即返回 `triggerId`、`queueId`、`queueUrl`、`jobName`、`status` 和脱敏后的参数，模型不再为了拿构建链接而轮询。
- **连接与凭据**：多 Jenkins 连接管理走 dsh 官方设置页分区；每连接 Token 存 dsh 凭据服务（credential-ref），明文不落配置。
- **通知配置**：插件页可开关总通知、成功/失败/取消/开始，配置开始阈值与 debounce；离线通知按指数退避重试。
- **插件页配置**：在 dsh 插件管理页可直接查看并配置本插件（`plugins.bundle.config` / `plugins.row.config` 槽位）——连接管理、默认连接、失败自动分析开关，与设置页卡片同源同款；配置持久化到 profile patch（经宿主 ConfigEditor 校验/持久化）。
- **dsh 0.3 / 0.4**：插件用 `engines.dsh: ^0.3.0-rc.1 || ^0.4.0-rc.1` 声明兼容范围，peer 同步 0.3/0.4 系列；已分别在 0.3.0-rc.1 和 0.4.0-rc.1 类型下通过 typecheck / test / build。0.4 的 LLM 自定义消息来源声明已迁移到 `@deepseek-ai/dsh-llm/types`。

## 部署事实（可选，v3）

默认关闭；未配置时不注册 `jenkins_deploy_facts`、面板不显示部署区块。

**全局只配「环境」和「连接 ↔ 环境」**：

```jsonc
{
  "environments": [
    { "name": "ai-dx-test", "kubeContext": "ai-dx", "kubeconfig": "", "namespaces": ["infra"] }
  ],
  "connectionEnvironments": { "ai-dx": "ai-dx-test" },
  "kubectl": { "binary": "kubectl", "kubeconfig": "", "timeoutMs": 8000, "context": "" }
}
```

- `kubeContext` 或 `kubeconfig` 二选一都可：填 context 名就强制 `--context`；填具体 `.yaml`
  路径就用该文件。两者都不填时只允许显式环境，不依赖宿主机 current-context。
- `kubectl.context` 是可选默认值，环境里的 `kubeContext` 优先。

**服务映射不再是全局配置**：每个会话编译的服务不同，插件在**该会话首次成功构建**后，从构建日志
自动识别「镜像仓库 + tag + namespace + Deployment 清单」，存为**会话侧映射**：

```text
pushing manifest for registry-dx.../taichu-studio:dev-564fe78-...-amd@sha256:...
+ kubectl -n infra '--kubeconfig=dx' apply -f .
deployment.apps/kubeflow-dashboard configured        ← 服务清单直接来自日志
```

- 识别唯一 → 直接记录（`mappingSource=session-log`），下次构建复用；
- 识别出多个候选 → 不猜：面板显示候选，人工点「使用此映射」后才生效（`session-confirmed`）；
- 失败/取消的构建不学习（用户决策：只学成功构建）；
- 会话侧映射存在插件 registry 文件里（`deployHints`），随 TTL 清理，不污染 profile 配置。
- 性能：列表结果缓存 30s；会话 hint 已带 Deployment 清单时走快路径（按名字并行 get，不列整个
  namespace，实测 5 个服务 ~0.45s，而列 namespace 在 Rancher context 上一次可达数十秒），
  后台预热列表缓存；同一构建的部署事实缓存 10s；多 namespace / 多目标的 kubectl 调用并行。

`jenkins_deploy_facts` 解析优先级：`会话确认 > 会话日志学习 > 全局 deployTargets（旧配置兜底）`。
返回里 `targets` 是本次构建实际部署的服务（按镜像仓库自动发现、tag 严格相等），`siblings` 是同仓库
但 tag 更旧的服务（回答「谁没跟上 / 现在跑的是谁的代码」）。

面板「设置 → Jenkins 连接 → 部署环境」只编辑环境 / 连接映射 / kubectl；候选确认在构建详情的
「产物」页里完成（部署信息与 Jenkins 归档产物同页）。当前运行环境若没有 `configEditor` 服务，保存会退回写成
`<DSH_HOME>/dsh-jenkins-panel/deploy.json` 并即时生效（下次启动自动加载）。

构建已被 Jenkins 清理（Discard old builds）时，`jenkins_deploy_facts` 返回 `configured=false` +
明确告警，不抛 404。

## 安装

前置：dsh **0.3.0-rc.1 ~ 0.4.x**（web/desktop profile）。插件通过 `engines.dsh: ^0.3.0-rc.1 || ^0.4.0-rc.1` 声明兼容范围，peer 同步为 0.3/0.4 系列。安装/升级时请显式指定版本（例如 `@0.4.0-rc.1`），勿依赖 `latest` 标签（当前可能滞后）。

```sh
# npm 发布版（推荐，构建产物随包分发）
dsh plugin --profile <name> add dsh-jenkins-panel@<version>
```

也可以直接从 GitHub 安装（仓库内 `prepare` 脚本会在安装时自动构建）：

```sh
npm install github:developerdh/dsh-jenkins-panel
```

每次版本发布（`v*` tag）会由 CI 自动构建并挂到 [Releases](https://github.com/developerdh/dsh-jenkins-panel/releases)，可下载 `dsh-jenkins-panel-<版本>.tgz` 后 `npm install <tgz 路径>` 安装。

安装后在 dsh 设置页「Jenkins 连接」分区配置连接（URL/用户名/超时）与每连接 Token，重载页面即可在右侧栏页签中打开面板。

> 手写 profile patch 时，本插件的行 id 是 `@developerdh/dsh-jenkins-panel`（bundle patch 里 insert 的行 id），不要写成 `jenkins-panel`，否则配置不会生效。

## 配置速览

| 配置段 | 默认值 | 说明 |
|---|---|---|
| `defaultConnection` | `default` | 缺省连接名 |
| `connections` | `[]` | 连接清单（name/url/username/timeout；name 参与凭据 ref 派生，需唯一） |
| `registry.maxPerSession` | `200` | 每会话保留的触发记录条数 |
| `registry.ttlDays` | `30` | 触发记录保留天数 |
| `registry.pollIntervalMs` | `5000` | 在途构建状态轮询间隔 |
| `registry.trackExternal` | `true` | 补录 Jenkins UI 直接触发的外部构建 |
| `registry.externalScanIntervalMs` | `30000` | 外部构建扫描间隔 |
| `analysis.enabled` | `true` | 构建失败自动分析总开关（含常驻轮询） |
| `analysis.tailLines` | `100` | 分析任务书建议的首拉日志行数 |
| `notifications.enabled` | `true` | 构建完成主动通知总开关 |
| `notifications.onSuccess` | `true` | 成功构建回推通知 |
| `notifications.onFailure` | `false` | 失败回推（默认走 analysis，避免双唤醒） |
| `notifications.onAborted` | `false` | 取消构建回推 |
| `notifications.onStarted` | `true` | 排队超过阈值后回推构建开始 |
| `notifications.startedThresholdMs` | `30000` | 开始通知的排队阈值 |
| `notifications.debounceMs` | `2000` | 同一会话内多构建完成通知的合并窗口 |
| `environments` | `[]` | 部署环境（kubeContext + namespaces） |
| `connectionEnvironments` | `{}` | Jenkins 连接 → 部署环境 |
| `deployTargets` | `[]` | 旧版全局映射（兼容，最低优先级） |
| `kubectl.binary` | `kubectl` | kubectl 可执行文件路径 |
| `kubectl.kubeconfig` | `""` | 可选 kubeconfig 路径（空 = 宿主机默认 ~/.kube/config） |
| `kubectl.context` | `""` | 可选默认 context（环境里 `kubeContext` 优先） |
| `kubectl.timeoutMs` | `8000` | 单次 kubectl 超时 |

## 触发与通知行为

- 触发工具支持 `mode=async|wait|fire`；`wait` 自动关闭 notify/analyze 并返回 `nextAction=call_jenkins_build_wait`；
- 某个 agent 首次调用 Jenkins 触发/重试后，插件才给**该 agent** 注册 `Jenkins 构建是异步的` 系统提示；不会给所有会话增加固定上下文；
- 面板默认只看当前会话及其直接 subagent；有在途构建时每 5s 强制刷新 Jenkins，空闲时只读缓存；
- 普通构建只发一条完成通知；
- 排队超过 `startedThresholdMs`（默认 30s）才补一条「构建已开始」通知；
- 失败默认由 `analysis` 任务书处理：模型只读查日志，给出「建议重试 / 不建议重试」；**只有用户明确要求才执行 retry，不自动连续重试**；
- 通知只回触发它的 DSH Session，不发飞书群；
- 会话离线时保留 pending，后台按指数退避重试（30s 起，上限 5min，最多 5 次）；
- Jenkins 卡住的步骤：先 `/stop`，无效时面板「强制终止」走 `/kill`；
- 通知投递失败/离线 pending 已支持指数退避重试；排队原因/位置已在面板显示，排队通知消息仍未带位置。

## 取消构建

Jenkins 的取消不是“立即终止”，分三层：

| 方式 | Jenkins 端点 | 行为 |
|---|---|---|
| 取消 | `POST .../stop` | 请求中断；Pipeline 会等当前步骤返回，卡住的 Docker/nuitka 步骤可能一直不结束 |
| 强制终止（工具） | `POST .../term` | 强制终止当前运行步骤，仍可能留下等待清理的 Pipeline |
| 强制终止（面板） | `POST .../kill` | 硬杀整条 Pipeline；最有效，也最彻底，请确认后再用 |

POST 遇 403 时会自动尝试 Jenkins CSRF crumb 并以同一 session cookie 重试一次。

- 面板运行中会同时显示「取消」和「强制终止」；
- 「取消」走 `/stop`，提示“若 30 秒后仍在运行，可强制终止”；
- 「强制终止」走 `/kill`，用于 `/stop` 后仍卡住的构建；
- 工具 `jenkins_build_cancel` 支持 `mode: stop | term | kill`，默认 `stop`；
- 排队中的构建走取消排队，不涉及 stop/kill。

## Subagent 构建模式

每个构建任务交给独立 subagent，主 agent 只接收最终摘要：

```text
主 agent
  → jenkins_build_delegate(job, params)
      → 自动创建 subagent
          → jenkins_build_trigger(mode=wait)
          → jenkins_build_wait(triggerId)
          → 失败时 jenkins_build_log
          → 返回摘要
  ← subagent 完成通知
```

- subagent 在 `wait` 期间不会提前结束，主 agent 不会提前收到“子任务完成”；
- 面板会优先从 subagent 的父会话解析工作区，失败时再从触发记录反推，避免子会话显示“未归属工作区 / 全部工作区”；
- 总览默认只显示当前 DSH 会话及其直接 subagent 的构建；
- 详情和总览列表显示 Jenkins 构建触发用户（`actions[].causes` 的 `UserIdCause`，无用户时回退 cause 描述）；外部构建显示 Jenkins UI 用户及其构建参数（含分支），插件构建通常显示连接 Token 对应用户；
- 记录显示真实来源：主会话标题、subagent 的父会话标题（缺省回退短 ID）和完整会话 ID；外部构建单独标识；
- subagent 列表标签包含应用/分支；
- 主 agent 新建构建默认必须使用 `jenkins_build_delegate`；例外直连时必须 `mode=wait` 并调用 `jenkins_build_wait(triggerId)`，禁止通用 wait/sleep。
- 构建完成时由 registry 终态事件立即唤醒 wait；
- `mode=wait` 自动关闭完成通知与失败自动分析，避免重复唤醒；
- 默认最多等 30 分钟，超时返回 `timeout`，可再次 wait。

## 多实例限制

同一个 profile 不建议同时运行多个 DSH Web/桌面实例：

```text
多个实例共享 ~/.dsh/dsh-jenkins-panel/registry.json
每个实例都会写整份快照
后写者可能覆盖前写者
```

典型症状：

- 刚触发的 subagent 构建记录突然变成 `source=external`；
- 面板当前会话看不到刚触发的 #build；
- 另一个实例启动后旧记录消失。

测试或日常使用请只保留一个 writer 实例；如果必须多开，需要后续加 registry 文件锁/单写者模式。

## 本地开发

```sh
pnpm install
pnpm build      # host 半（tsup）+ client 半（esbuild → ModuleLoader 协议产物）
pnpm test       # vitest 单测
pnpm lint       # eslint
pnpm typecheck  # tsc 双 tsconfig
```

挂载调试：`cordis.patch.yml` 向 profile 组合插入本插件（`dsh web --patch ./cordis.patch.yml`）；profile 里配置本插件时行 id 用 `@developerdh/dsh-jenkins-panel`。

## 开发计划与已知边界

- [开发计划](./docs/development-plan.md)
- 已知缺口：从未被插件使用过的 Job，其 Jenkins UI 构建不会自动补录。
- 已知缺口：同一 profile 多实例共享 registry 时没有单写者锁，可能互相覆盖。
- 通知投递重试只重发消息，绝不重跑构建。

## 商标与归属

- **Jenkins®** 是 [LF Charities, Inc.](https://www.linuxfoundation.org/)（Linux Foundation 关联非营利机构）的注册商标。
- 本插件为独立的第三方工具，与 Jenkins 官方项目及 LF Charities 无隶属或背书关系；名称与图标仅用于指示对 Jenkins 的兼容与集成。
- 插件内使用的 Jenkins 图标取自 [jenkins.io](https://www.jenkins.io/) 官方资产，依据 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) 许可分发，署名 Jenkins 项目（来源：https://jenkins.io/ ）。
- `assets/logo.svg` 是本项目原创的抽象标识，不使用 Jenkins 官方头像。

## License

[MIT](./LICENSE)
