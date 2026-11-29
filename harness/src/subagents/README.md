# Native subagent providers / 原生子 Agent 提供方

This directory registers native Antigravity stream-json and ACP-over-stdio CLI
processes and a local T3 MCP adapter as providers on the pinned DSH `ctx.subagents` service. `acp.ts`
contains the shared ACP implementation; `codebuddy.ts` retains CodeBuddy's
native launch profile. These adapters use the upstream subagent and subprocess
contracts; they do not add another Agent loop, model adapter, or session history
store.

本目录把 Antigravity stream-json 与 ACP-over-stdio CLI 子进程注册为固定版本 DSH
`ctx.subagents` 服务的提供方。`acp.ts` 实现共享 ACP 逻辑；`codebuddy.ts` 保留 CodeBuddy
原生启动配置。适配器遵循上游 subagent 与 subprocess 契约，不新增 Agent loop、模型适配器或会话历史存储。T3 通过本机 MCP 接入同一个 DSH provider seam。

| File | Responsibility / 职责 |
| --- | --- |
| `types.ts` | Typed deployment, lifecycle event, and approval bridge contracts / 部署、生命周期事件与审批桥接类型 |
| `wire.ts` | Bounded UTF-8 NDJSON framing and JSON validation / 有界 UTF-8 NDJSON 封装与 JSON 校验 |
| `common.ts` | Deployment validation, DSH subprocess ownership, and common run lifecycle / 部署校验、DSH 子进程所有权与通用运行生命周期 |
| `acp.ts` | Shared ACP v1 stdio/session provider for `acp` and CodeBuddy deployments / 为 `acp` 与 CodeBuddy 部署提供共享 ACP v1 stdio/session 运行时 |
| `antigravity.ts` | Documented Antigravity stream-json provider and conversation association / Antigravity 文档化 stream-json 提供方与 conversation 关联 |
| `antigravity-profile.ts` | Native safe-profile preflight / 原生安全配置启动前校验 |
| `antigravity-boundary.ts` | Bounded refusal classification and receipts / 有界拒绝分类与记录 |
| `codebuddy.ts` | Backward-compatible CodeBuddy provider name and native ACP launch profile / 向后兼容的 CodeBuddy 提供方名称与原生 ACP 启动配置 |
| `t3.ts` | Supervised T3 routing and durable launch receipts / T3 监督派单与持久启动回执 |
| `t3-client.ts` | Versioned local MCP transport / 版本化本机 MCP 传输 |
| `index.ts` | `registerSubagents(ctx, config)` public registration entry / 对外注册入口 |

Suggested reading order: `types.ts` → `wire.ts` → `common.ts` → `acp.ts` and
the backend profiles → `index.ts`. Portable tests live in
`../../tests/subagents.test.mjs` and do not authenticate to a native CLI. The
shared launch and acceptance contract is in
[`docs/cli-adapter-compatibility.md`](../../../docs/cli-adapter-compatibility.md).

推荐阅读顺序：`types.ts` → `wire.ts` → `common.ts` → `acp.ts` 与各后端配置 → `index.ts`。
可移植测试位于 `../../tests/subagents.test.mjs`，不会对原生 CLI 发起认证请求。共享启动与验收契约见
[`docs/cli-adapter-compatibility.md`](../../../docs/cli-adapter-compatibility.md)。

Antigravity defaults require explicit host profile initialization with
`node scripts/configure-antigravity-sandbox.mjs --apply`; the runtime only validates
it. ACP approvals are host-mediated and allow-once only. A refusal selects
`reject_once` when available, but the native CLI may still end its prompt;
see `../../../docs/subagent-connectors.md` and the compatibility checklist.

Antigravity 默认策略需显式初始化宿主配置；运行时只校验。ACP 审批由宿主处理，且只允许一次性批准。
拒绝时如果可用则选择 `reject_once`，但原生 CLI 仍可能结束 prompt；详见上述连接器文档和兼容性验收清单。

## T3 Code v0.1.13

Add a `t3` deployment to the host-owned `CYRENE_SUBAGENT_CONFIG` file to expose
`subagent_t3_codex` to the main agent. The session cwd must resolve to the
configured T3 project root. Each deployment binds one provider instance and
model. Add another named deployment for a different approved route.

```json
{
  "deployments": [{
    "backend": "t3",
    "providerName": "t3_codex",
    "endpoint": "http://127.0.0.1:46351/mcp",
    "tokenEnv": "CYRENE_T3_CODEX_TOKEN",
    "cwd": "/absolute/path/to/project",
    "projectId": "your-t3-project-id",
    "instanceId": "codex",
    "model": "your-enabled-model-id",
    "receiptDir": "/absolute/private/path/to/t3-receipts"
  }]
}
```

Use an already approved native T3 MCP credential with Supervised access. Supply
it to the Navigator process via the environment variable named by `tokenEnv`.
Credential-shaped environment names stay out of DSH-managed subprocesses. The
T3 host handles the downstream agent's own sign-in. Run the T3 listener on a
dedicated loopback port. Use a private receipt directory outside the project
owned by the Navigator host user (mode 0700 on POSIX).

Navigator verifies the project using T3's loopback MCP API and launches with
`approval-required/default`. T3 owns its approval and question UI. Navigator
publishes `awaiting-t3-input` with the thread ID and waits for the original turn
up to `timeoutMs` (15 minutes by default). Cancellation targets that thread and
run. Check T3 if the result says interruption is pending or unconfirmed.

The runtime saves a dispatch reservation before launch and stores the returned
thread and run IDs before waiting. The file name is a digest of the fixed route,
parent session ID, and prompt. Receipts contain only thread and run IDs. Repeating
the same prompt in the same session and route reads the original run. Use a
different prompt for a separate intentional dispatch. If a launch response is
lost, look up the reported `Navigator …` title in T3 before deciding how to
proceed. Keep the receipt directory across restarts and credential rotation.

启用 `t3` 后，主 Agent 仍通过现有子 Agent 工具派单。T3 必须在本机回环端口提供
v0.1.13 的 MCP 接口，并使用已获 Supervised 授权的原生 MCP 凭据。每条路由由宿主管理员固定
项目、目录、provider 实例、模型和私有回执目录。T3 界面处理审批与提问，Navigator 记录线程 ID
并等待结果。相同父会话和路由中的相同任务正文会读取原运行。若启动回执丢失，请先按提示标题在
T3 核对，回执会阻止自动重派。

- [T3’s external MCP authorization](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/outside-agents.md)
- [Launch contract and client request ID](https://github.com/pingdotgg/t3code/blob/v0.1.13/apps/server/src/mcp/toolkits/project/tools.ts)
- [Wait and interrupt contracts](https://github.com/pingdotgg/t3code/blob/v0.1.13/apps/server/src/mcp/toolkits/orchestrator/tools.ts)
