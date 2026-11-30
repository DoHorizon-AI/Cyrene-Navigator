# Navigator documentation / Navigator 文档

Navigator is a built-in Harness component of the Native Client (`Cyrene-Client`), developed as a secondary development of DeepSeek harness. It owns the Harness runtime adaptation, Agent loop coordination, and authoritative local session persistence. It carries no user interface (UI) and no unrelated product features.

Navigator 是 Native Client（`Cyrene-Client`）的内置 Harness 组件，基于 DeepSeek harness 进行二次开发。它负责 Harness 运行时适配、Agent 执行循环协调及权威本地会话持久化。Navigator 本身不带任何 UI，也不承担其他无关产品服务功能。

| Document | Purpose / 用途 |
| --- | --- |
| [API](API.md) | Session & Harness API / 会话与 Harness 接口 |
| [Work Assistant API](work-assistant-api.md) | Durable task, approval, memory, notification, and connector contracts / 持久任务、审批、记忆、通知与连接器接口 |
| [Responsibility management tools](responsibility-tools.md) | Owner-scoped Teams commands for creating, managing, and reviewing durable duties / 通过 Teams 命令创建、管理和查看持久职责 |
| [Private operator workflow API](operator-workflow-api.md) | Plan-bound owner acceptance through the existing DSH executor / 通过现有 DSH 执行器执行受计划约束的 owner 验收 |
| [Official cloud connections](cloud-connections.md) | Source-backed cloud profiles, readonly workflow scope, and credential references / 有来源的云 profile、工作流只读范围与凭据引用 |
| [Exchange issue tools](architecture/tool-system.md) | Typed issue query and approval-gated writes through Exchange / 通过 Exchange 进行类型化 issue 查询与审批写入 |
| [Repository lifecycle](REPOSITORY-LIFECYCLE.md) | Repository delivery conventions / 仓库交付约定 |
| [Harness adoption](adoption/README.md) | DeepSeek Harness integration, compatibility & boundaries / DeepSeek Harness 接入、兼容性与边界 |
| [Codex import](import/README.md) | Archive and explicit Continue semantics / 归档及显式 Continue |
| [Native CLI adapter compatibility](cli-adapter-compatibility.md) | Shared ACP launch, permission, telemetry, and acceptance rules / 共享 ACP 启动、权限、遥测与验收规则 |
| [Native subagent connectors](subagent-connectors.md) | Provider-specific native CLI behavior and runtime boundaries / 原生 CLI 提供方行为与运行边界 |
| [Operations](operations/README.md) | Review-only service packaging and deployment gates / 仅供审查的服务打包与部署门槛 |
| [Logging & Error Standards](logging-and-errors.md) | Cross-repository logging, error codes, and diagnostics specification / 跨仓日志、错误码与诊断规范 |

Repository governance and public-source guidance live in the root
[`CONTRIBUTING.md`](../CONTRIBUTING.md), [`SECURITY.md`](../SECURITY.md),
[`LICENSE`](../LICENSE), and [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).

仓库治理与公开源码说明位于根目录的 [`CONTRIBUTING.md`](../CONTRIBUTING.md)、
[`SECURITY.md`](../SECURITY.md)、[`LICENSE`](../LICENSE) 和
[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)。
