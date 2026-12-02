# 需求：部署事实（Deploy Facts）

- 日期：2026-12-02
- 状态：待实现
- 关联：`docs/development-plan.md`（在 P2 之后新增「部署事实」阶段）
- 提出背景：ai-dx 环境的一次功能验收（微调 v2 的 ASR 数据集），AI 为了确认「这次构建到底把哪个 Deployment 换成了哪个镜像、rollout 是否完成、现在测试环境跑的是谁的代码」，连续用 `kubectl get deploy -o jsonpath`、`kubectl rollout status`、翻 Deployment 反查镜像 tag 才拼出结论。

## 1. 问题

`jenkins_*` 工具解决的是「构建」层面的事实（状态、日志、产物），但部署到集群之后的事实完全没有入口。AI 与人都要绕到 `kubectl` 自己拼，代价与风险是：

1. **映射靠猜**：`app_name`（Jenkins 参数）与 Deployment 名不总是一致。实例：`app_name=taichu-studio` 部署的是 Deployment `kubeflow-dashboard`；`app_name=taichu-web-new` 部署的是 Deployment `taichu-web-new`，但镜像仓库名是 `taichu-web`。每次都要先 `kubectl get deploy -o jsonpath='{..image}'` 反推。
2. **「构建成功」不等于「部署生效」**：构建 SUCCESS 之后仍可能是 rollout 未完成、Pod CrashLoop、或镜像被别的人后续覆盖。
3. **共享环境最大的坑——「现在跑的是谁的代码」无法回答**。测试环境是共享的，一次部署会覆盖别人的特性；判断「当前镜像里的 commit 是不是我这条分支的祖先」需要额外做 git 判断。这个判断做不出来时，只能靠人问、靠猜，历史上真的发生过「你部署了，别人的特性就不在测试环境了」。
4. **成本**：为这一条结论，AI 通常要 4–8 次工具调用（含试错），且每次都重复。

## 2. 目标

在插件里提供「构建 → 部署」这一段确定性事实，一次调用回答三件事：

- 这次构建部署到了**哪些目标**（namespace / Deployment / 容器），每个目标当前镜像是什么（含 tag 与 digest）；
- 这些目标现在**是否真的生效**（rollout 状态、可用副本、Pod 是否稳定）；
- 当前运行的镜像对应的 commit **是不是某个分支的祖先**（共享环境里「现在是谁的代码」）。

## 3. 非目标（明确不做）

- **不做业务功能验收**。「接口 200 但筛选结果不对」这类问题永远测不出来，不由本插件负责。
- **不做分支流向策略**（feat → 临时合并分支 → ff dev、不许把 dev 合回 feat、不许合 PR）。那是仓库/发布流程的约定。
- **不做任何集群写操作**：不部署、不重启、不回滚、不扩缩容、不删 Pod。只有只读查询。
- **不自动重试、不自动部署**；不在构建成功后自动触发任何东西。
- 不替换现有 `jenkins_*` 工具，也不改它们的语义。

## 4. 使用场景（谁在什么时刻用）

- **AI（主路径）**：构建被通知成功后，调用一次拿到部署事实，直接回答「生效了没有、跑的是不是我的代码」，或据此判断要不要继续做功能验收。
- **人（面板）**：在构建详情里看到这次构建对应的 Deployment、镜像、rollout 与「是否当前线上版本」，不用再开终端。
- **共享环境协调**：部署前查「当前线上是谁」，判断会不会覆盖别人；部署后查一次，确认自己是当前线上。

## 5. 能力清单

### T1 `jenkins_deploy_facts`（新 tool）

按一次构建拿部署事实。输入二选一：`triggerId`，或 `jobName` + `buildNumber`（与 `jenkins_build_wait` 的入参习惯保持一致）。

返回一份**有界**的结构化结果（裁剪规则见 §8），至少包含：

```jsonc
{
  "build": { "jobName": "ai-dx", "buildNumber": 5713, "result": "SUCCESS", "commit": "564fe78", "branch": "dev" },
  "targets": [
    {
      "connection": "dx",                      // Jenkins 连接名
      "namespace": "infra",
      "deployment": "kubeflow-dashboard",
      "image": "registry-dx.wair.ac.cn/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd",
      "tag": "dev-564fe78-202612011833-amd",
      "commit": "564fe78",                     // 从 tag 解析，解析不出为 null
      "digest": "sha256:4c188b76...",          // 若可用
      "rollout": { "state": "complete", "updatedReplicas": 1, "availableReplicas": 1, "readyReplicas": 1 },
      "pods": { "total": 1, "running": 1, "restarts": 0 },
      "deployedAt": "2026-12-01T18:33:00+08:00",
      "isCurrent": true                        // 目标当前运行的镜像与本次构建一致
    }
  ],
  "ancestry": {                                // 仅当入参给了 branch 时返回
    "branch": "dev",
    "remote": "origin",
    "checkedIn": "/path/to/repo",              // 判定所用的本地仓库
    "isAncestor": true                         // commit 是否为 branch 的祖先
  },
  "warnings": []                               // 例如 "镜像 digest 不可得"、"kubectl 超时"
}
```

参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `triggerId` | 二选一 | 触发记录 id；提供时不需要 `jobName`/`buildNumber` |
| `jobName` | 二选一 | 任务名/路径，支持与其它工具一致的模糊解析规则 |
| `buildNumber` | 否 | 缺省为最新构建 |
| `branch` | 否 | 给了才做 ancestry 判定（例如 `dev`）；**只读**，不 fetch、不改工作区 |
| `repoPath` | 否 | 做 ancestry 判定所用的本地仓库路径；缺省取「目标映射」里配置的仓库 |

### T2 面板：构建详情新增「部署」区块

- 只对**配置了部署目标**的构建显示，否则不占位。
- 展示：Deployment、镜像 tag（可复制）、rollout 状态（badge：生效 / 进行中 / 未生效 / 未知）、Pod 就绪与重启次数、是否当前线上版本、ancestry 结论。
- 失败或不可用时给出**可执行的下一步**（例如「kubectl 不可达，检查 VPN / kubeconfig」），不吞错。

### T3 「当前线上是谁」（面板 + 可被工具复用）

按 Deployment 反查：当前运行镜像 → tag → commit → 最近一次部署它的构建（如果能匹配到触发记录/构建历史）。共享环境里回答「我现在部署会不会覆盖别人」用。

## 6. 数据来源（三种可选，建议实现方选 A 起步）

- **A. 宿主机 `kubectl`（推荐 v1）**：`kubectl --kubeconfig <config> -n <ns> get deploy <name> -o json` + `kubectl rollout status`。优点：零新依赖，ai-dx 的 kubeconfig 本来就在开发机上；缺点：依赖宿主机有 kubectl 与网络可达。
- **B. 构建产物约定（推荐 v2）**：部署流水线在构建里产出一份 `deploy.json`（namespace / deployment / image / commit / 时间），插件直接读产物。优点：不需要集群凭据、事实最准；缺点：需要改各仓库的 Jenkinsfile，属于跨仓库改动。
- **C. Kubernetes API 直连**：插件内置 k8s client，读 kubeconfig/ServiceAccount。优点：不依赖宿主机二进制；缺点：依赖与凭据管理成本最高。

v1 用 A 就能把 §1 的四个问题全部解决；B 作为后续把「事实来源」交给流水线的演进，二者返回结构保持一致，实现方可用一个内部接口隔离。

## 7. 配置（新增，默认关闭）

在现有 config schema 增加（命名请按仓库既有风格，未配置时行为完全不变）：

```jsonc
{
  "deployTargets": [
    {
      "connection": "dx",                 // 对应现有 Jenkins 连接名
      "jobName": "ai-dx",                 // 匹配哪个任务的构建
      "appNameParam": "app_name",         // 可选：用构建参数区分多个目标
      "matches": { "appName": "taichu-studio" },
      "targets": [
        { "namespace": "infra", "deployment": "kubeflow-dashboard" }
      ],
      "repoPath": "/Users/xxx/code/ai-platform/feat-finetune-v2-master/taichu-studio"  // 可选，ancestry 用
    }
  ],
  "kubectl": { "binary": "kubectl", "kubeconfig": "", "timeoutMs": 8000 }
}
```

配置必须**显式**写映射，不要从 `app_name` 推导 Deployment 名（实例见 §1.1）。一个任务可以映射多个目标（一次部署多个服务）。

## 8. 安全与约束

- **只读**：只允许固定白名单子命令（`get deploy`、`get pods`、`rollout status`）；参数（namespace/deployment）必须来自配置或严格校验（`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$` 类似规则），禁止拼接 shell 字符串。
- **不信任构建参数**：`branch`/`repoPath` 来自调用方时做存在性与路径校验；ancestry 判定只跑 `git merge-base --is-ancestor`（只读），**不 fetch、不切分支、不改工作区**。
- **有界输出**：每目标最多返回 N 行关键信息（Pod 只给计数 + 最差的那一个的名字/状态/重启数），不 dump `kubectl get pods -o yaml`。
- **超时与降级**：kubectl 超时（默认 8s，可配）不抛失败，返回部分结果 + `warnings`；集群不可达时给出明确原因（VPN / kubeconfig / 权限）。
- **凭据**：不把 kubeconfig 内容写进 Config；只允许配置路径，或复用宿主机默认 context。不记录到构建通知等会推送出去的消息里。
- **不影响现有用户**：未配置 `deployTargets` 时，工具不出现在模型可见工具列表里（或调用返回明确的「未配置」），面板不渲染区块。

## 9. 边界条件（都要有明确行为）

1. 构建失败 / 被取消：仍返回目标与当前线上事实，标注 `build.result`，不要因为构建失败就不给信息。
2. 构建成功但 rollout 未完成：`rollout.state=progressing`，给出「未生效」结论。
3. `isCurrent=false`（部署后又被别人覆盖）：显式提示「已被后续部署覆盖」，并尽量给出覆盖者的 commit/tag。
4. 多容器 / initContainer：以主容器镜像为准（可在配置里指定 `container`），其余只在 warnings 里说明。
5. 镜像被 GC 或 digest 不可得：`digest=null` + warning，不报错。
6. 非部署类构建（例如只跑测试的任务）：无匹配目标时返回 `targets: []` + 明确说明，而不是猜测。
7. kubeconfig 无权限：返回该 namespace 的具体错误（Forbidden），不重试。
8. 同一 Deployment 被多个 job 映射：按配置顺序全部返回，`isCurrent` 各自判定。

## 10. 验收标准（可逐条核对）

1. **真实用例**：ai-dx 连接、`jobName=ai-dx`、`buildNumber=5713`（2026-12-01 的 taichu-studio 部署构建），按 §7 配置映射到 `infra/kubeflow-dashboard`，调用 `jenkins_deploy_facts` 返回：
   - `targets[0].image` 含 `taichu-studio:dev-564fe78-202612011833-amd`
   - `targets[0].commit == "564fe78"`
   - `rollout.state == "complete"`，`availableReplicas == updatedReplicas`
   - `isCurrent` 与集群实际一致：验证时它仍是线上版本则为 `true`；若已被后续部署覆盖则为 `false` 并在 `warnings` 里给出覆盖者（这条断言的目的是「结果必须反映真实」，不是「必须是 true」）。
2. **命中「名字不一致」的第二个目标**：`buildNumber=5712`（`app_name=taichu-web-new`）应解析到 namespace `infra`、Deployment `taichu-web-new`，而镜像仓库是 `taichu-web:dev-8537505-202612011833-amd` —— 用于证明实现没有从 `app_name` 推导 Deployment/镜像名。
3. **ancestry**：同一调用带 `branch=dev`、`repoPath` 指向 taichu-studio 工作区，返回 `isAncestor: true`；换一个未合入 dev 的 commit 构造用例时返回 `false`。
4. **面板**：该构建详情页出现「部署」区块，字段与工具返回一致；未配置映射的构建看不到该区块。
5. **未配置**：清空 `deployTargets` 后，工具不会误导调用（不存在或明确回「未配置」），面板无区块，现有 26 个 `jenkins_*` 工具行为完全不变。
6. **安全**：构造 `deployment="../../etc/passwd"`、`namespace="x; rm -rf /"` 之类的入参，被拒绝且没有任何子进程带这些值执行。
7. **降级**：把 `kubectl.binary` 指向不存在路径，返回结构化错误 + 可执行建议，不抛未捕获异常、不重试。
8. **回归**：`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build` 全绿（现有 499 个测试不减少）。
9. `docs/development-plan.md` 更新：新增阶段与「明确不做」，并在 README 功能列表补一行。

## 11. 测试要求

- 单元测试 mock 子进程与 HTTP，不依赖真实集群、不需要 VPN：正常、rollout 未完成、镜像不匹配（被覆盖）、kubectl 超时、Forbidden、无匹配目标各一条。
- ancestry 判定用临时 git 仓库（`git init` + 两个 commit + 一条分支）构造，不依赖外部网络。
- 解析 tag → commit：`name:dev-<sha7>-<timestamp>-amd` 这类格式要覆盖，解析不出时返回 null 而不是猜。
- 面板区块用现有 client 测试方式覆盖渲染分支。

## 12. 分阶段

- **v1（本次）**：A 路径（kubectl）+ T1 工具 + T2 面板区块 + 配置 + 单测。
- **v2**：T3「当前线上是谁」反查最近构建；ancestry 支持 Gitee API 比对（不依赖本地仓库）；B 路径（构建产物 `deploy.json`）作为可选事实来源。
- **v3（可选）**：多构建批量视图（一个页签看多个环境当前版本）。

## 13. 给实现者的约束

- 这是**可选能力**：默认关闭、未配置不影响任何现有行为与工具列表。
- 不引入需要真实集群/内网才能跑通的 CI 依赖；测试全部 mock。
- 命令执行走统一封装（单点白名单、超时、输出上限），不要在各 call site 各拼一次。
- 文档用中文；在 `docs/development-plan.md` 里记录取舍（尤其是为什么 v1 选 kubectl 而不是 k8s client）。
