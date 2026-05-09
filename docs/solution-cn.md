# 方案说明

## 项目定位

`codex-manager-adapter` 是一个本地优先、可查询、可 hack 的主从管理层。

它不是新的 agent 平台，也不是通用 orchestrator。它只解决一个具体工作流：

- 你和 `Codex` 对需求
- `Codex` 作为唯一上级负责规划、派活、验收
- `Codex` 可选使用一个 supervisor subagent 做发包、查状态、收证据
- 下游 worker 负责受限执行
- MCP server 负责代理、过滤、规则收敛、状态与日志落盘

一句话：这是给 `Codex` 用的本地 delegation control plane，不是平台产品。

## 当前最简闭环

今天已经跑通的最简闭环是：

1. `Codex` 通过 `delegate_task` 签发任务
2. 可选的 `Codex supervisor subagent` 负责发包后的查状态、查日志、查事件、收证据
3. 下游通过 `Claude CLI/Desktop` 执行
4. 任务状态、原始日志、事件、结构化结果落本地
5. `Codex` 通过 MCP 查询结果、日志、事件、通知
6. `Codex` 决定取消、拒绝、应用补丁，或继续观察

这条链路的重点不是“自动化越多越好”，而是：

- 上下级边界清楚
- 证据可追溯
- 出错时可收敛
- manager 上下文不被小活持续污染

## 人工介入日志

现在补充一层专门给人工值守看的干净控制面日志：

- 全局日志：`$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- 会话日志：`$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

这个日志只写需要人工快速判断的主生命周期节点，例如：

- 任务进入 control plane
- worker 启动
- `permission_request`
- `completed` / `failed` / `cancelled` / `blocked_by_policy`
- `suspected_stall` / `no_progress` / `advisory_needed`
- archive / notification acknowledged

它的目标不是替代全量审计，而是让你先看一眼就知道要不要介入。

全量证据仍然保留并可查：

- task 事件流
- 结构化 result
- 原始 worker output

## 当前已经稳定的能力

已验收能力：

- 会话级 task / worker 所有权
- `attach_task` 显式跨会话接管
- 本地日志、事件、结果查询
- `permission_request` 作为一等阻塞结果
- 取消语义具备权威性，不会被晚到的进程退出覆盖
- 本地通知收件箱，可列出和确认已读
- watchdog + reconcile 作为确定性的本地规则层

这些能力组成了当前的最小可用控制面。

## 当前推荐工作流

当前推荐把“监督任务”放在 `Codex` 工作流里，而不是放在 server 高频轮询里：

- 主线程负责规划和最终验收
- 最多允许一个 `Codex supervisor subagent`
- supervisor 负责发包、查状态、收证据、必要时回报
- MCP server 保持“笨而稳”，主要负责状态、日志、事件、通知、规则收敛

硬约束：

- 禁止 supervisor 递归
- 最大可见监督层级只有一层：`manager -> supervisor`
- 下游如果内部再用 subagent，只能算执行细节，不能影响最终返回责任

## 当前仍然是人工或半人工的部分

当前有意保留人工介入的部分：

- 没有真正的 push 唤醒到指定 `Codex` 会话
- 长任务完成后，manager 对话有时仍需要你手动唤醒
- 规则层只处理“确定性较强”的状态，不替 manager 做主观判断
- worker 不会自行提权，只会上报阻塞
- `Codex supervisor subagent` 的调度策略仍是 workflow 规则，不是 server 内建能力

针对唤醒问题，最新对照实验已经可以确认：

- `wait_agent` 能恢复，是因为主线程本来就在等
- subagent 完成事件可以进入 thread transcript
- 但主线程在 idle 状态下不会因为这个事件自动续跑
- MCP inbox 通知更弱，只能查询，不会自己注入 thread event

所以当前不能把“自动唤醒 manager 主线程”当成已验收能力。

当前建议的唤醒策略也要更明确：

- 如果 manager 这一轮就需要结果，而且预计等待时间短，优先走显式 `wait_agent`
- 如果是中长任务，默认 `supervisor-first + heartbeat`，由 supervisor 轮询 MCP 状态、看通知、看日志，主线程按定时器回来看是否需要继续或接管
- 不要因为后台任务还在跑，就默认把人叫进来盯
- 只有进入真正需要 manager 动作的状态，而且没有已验证的 delivery bridge 时，才退回人工唤醒

另外，重启后的实际验证已经确认 clean control-plane feed 会记录关键里程碑，例如 `task_created`、`worker_started`、`task_completed`、`task_blocked`、`task_archived`、`notification_acknowledged`。

这不是缺陷掩饰，而是当前边界设计的一部分：

- server 负责收敛和降噪
- manager 负责决策
- worker 负责执行

还要额外保持两套生命周期视图都干净：

- server 侧只保留 adapter / Claude worker 的关键控制面日志
- `Codex` supervisor subagent 的生命周期保留在 Codex 线程上下文里，用摘要表达，不要和 server 原始日志混在一起

这样历史会话回看时才不会被低价值细节淹没。

## 控制权原则

权限链必须单向：

- `manager -> worker`
- `manager -> observer`

下游不能：

- 自己提权
- 改策略
- 反向控制上级
- 自己衍生新的 manager

MCP server 也不扮演 planner，它只做：

- 任务代理
- 状态管理
- 事件记录
- 规则收敛
- 噪音过滤

它不是主监督器。主监督流程优先在 `Codex` / `Codex supervisor subagent` 侧完成。

## 当前工程边界

当前不做：

- 通用 `A2A`
- 平台化 dashboard
- 云端编排
- 自动 merge / push
- reviewer 角色落地
- `codex-cli` / `opencode` / `hermes` provider 实现

这些方向可以留扩展口，但不进入当前闭环。

## 当前 MVP 检查点

可以把今天的状态理解为：

- 已经能发活
- 已经能拿结果
- 已经能看日志
- 已经能看事件和通知
- 已经能处理权限阻塞、取消、卡死怀疑等常见场景

还没有完全定型的是：

- unresolved active case 的 advisory 链路
- meaningful progress 的严格定义
- 通知如何更优雅地送达正在运行的 manager 会话
- 外部唤醒 `Codex` thread 是否存在足够薄、足够可靠的接口

## 下一目标

下一目标只聚焦一件事：

- 把“活着但不值得继续放任”的任务上报链路做稳

具体来说：

- advisory 必须是非终态
- advisory 不能吞掉真实完成结果
- 健康任务不能被 blanket fallback 误报
- output liveness 和 meaningful progress 要继续拉开
- 如果外部唤醒不可行，就以 `Codex supervisor subagent` 作为主监督路径

## 文档约定

文档只把“已验收的事实”写成 current。

如果某个能力只是代码里出现、但没有稳定验收，就只能写成：

- in progress
- experimental
- next target
