# Private operator workflow API / 私有 Operator 工作流接口

The DSH executor exposes this opt-in internal API for bounded owner acceptance.
It runs on the already-created `NavigatorExecutor`, persists one Work task, and
calls exactly one server-selected DSH ToolRuntime provider tool per step. It
does not ask an LLM to choose tools, create another executor, or schedule a
recovery loop. Provider implementations, grants, and durable operation
receipts remain on their existing paths.

DSH executor 提供此可选内部 API，用于受限的 owner 验收。API 复用已经创建的
`NavigatorExecutor`，持久化一个 Work task，并在每个 step 中调用服务器按计划选择的一个
DSH ToolRuntime provider tool。它不会让 LLM 选择工具、创建第二个执行器或调度恢复循环。
Provider 实现、授权 grant 与持久操作回执仍走既有路径。

## Private configuration / 私有配置

Set `CYRENE_OPERATOR_WORKFLOW_CONFIG_FILE` only on the DSH executor. When the
variable is absent, the endpoints return `404` and operator task admission is
disabled. Mount the configuration, owner projection, and approved plan as
private read-only regular files. They must be owned by the executor identity and
have no group or world permissions.

只在 DSH executor 中设置 `CYRENE_OPERATOR_WORKFLOW_CONFIG_FILE`。未设置时，相关路径返回
`404`，并关闭 Operator task 接收。配置、owner Directory 投影和已批准计划须以私有只读普通文件挂载，
由 executor 身份拥有，且组和其他用户均不可访问。

The strict configuration shape is:

```json
{
  "schemaVersion": 1,
  "logicalTaskId": "acceptance-plan-name",
  "workspaceId": "workspace-id",
  "organizationId": "organization-id",
  "owner": {
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "subject": "<owner-aad-object-id>",
    "tenantId": "<tenant-id>"
  },
  "actorProjectionFile": "/run/config/teams-actor-subjects.json",
  "approvedPlanFile": "/run/config/operator-acceptance-plan.json",
  "approvedPlanSha256": "<stageAuthorization.contentSha256>",
  "approvedPlanFileSha256": "<lowercase-sha256-of-exact-plan-file-bytes>",
  "authTokenEnv": "CYRENE_OPERATOR_WORKFLOW_TOKEN",
  "hmacKeyEnv": "CYRENE_OPERATOR_WORKFLOW_HMAC_KEY"
}
```

The file paths may use absolute paths or paths relative to the private config
file. `approvedPlanSha256` is the owner-approved canonical content digest: SHA-256
of the plan's canonical JSON after setting `stageAuthorization.contentSha256`
to the empty string. `approvedPlanFileSha256` separately pins the exact file
bytes. Navigator verifies both pins at startup, admission, and dispatch, and
also checks the run/cleanup authorization expiry. The endpoint token is 64 ASCII hexadecimal characters or 43–128 URL-safe
characters. The separate HMAC key is exactly 64 lowercase hexadecimal
characters and decodes to 32 bytes. The endpoint token is not passed to Python
Persistence or generic Work writers; the HMAC key remains inside the DSH
executor.

两个文件路径可以是绝对路径，也可以相对于私有配置文件。Endpoint token 为 64 个 ASCII
十六进制字符，或 43–128 个 URL-safe 字符。独立 HMAC key 必须是 64 个小写十六进制字符，
解码后为 32 字节。Endpoint token 不传给 Python Persistence 或通用 Work writer；HMAC key
仅由 DSH executor 持有。

The owner projection uses the existing strict Directory projection shape:

```json
{
  "schemaVersion": 1,
  "workspaceId": "workspace-id",
  "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
  "subjects": ["<owner-aad-object-id>"]
}
```

The executor matches the configured issuer, tenant, Workspace, and owner subject
at startup, workflow admission, each step, and each provider tool call. It reads
the projection again before dispatch, so a removed owner is denied on the next
step. The configured projection path must be the same file used by
`TEAMS_TASK_ACTOR_SUBJECTS_FILE`, and its tenant must match `TEAMS_TENANT_ID`.

Executor 会在启动、接收工作流、每个 step 及每次 provider 调用前匹配配置中的 issuer、tenant、
Workspace 和 owner subject，并重新读取投影。配置投影路径必须与
`TEAMS_TASK_ACTOR_SUBJECTS_FILE` 指向同一文件，tenant 必须与 `TEAMS_TENANT_ID` 一致。
Directory 撤销 owner 后，下一步即拒绝。

The approved plan is the full private cloud execution plan, with nested
`resources[].steps[]`. Navigator inherits each resource's `bindingId` and
validates its provider, connection, and profile against the launcher-owned
binding; each nested tool and operation ID must match that binding. Arguments
come only from this plan. A plan reference such as `{"$fromStep":"prior-step",
"field":"resource_ref"}` resolves only from a signed, completed result of an
earlier step in the same workflow. Result fields are bounded and redacted before
they can be returned or used for later references. Cleanup entries must be
explicitly marked `cleanupOnly: true` and use only approved reads, operation
status/log reads, deletes, or cancels; a cleanup child links to a terminal or
expired acceptance workflow from the same plan. Multiple cleanup children may
be admitted with distinct idempotency keys after reconciling the previous child.

已批准计划使用完整私有云端执行计划，步骤位于 `resources[].steps[]`。Navigator 从资源继承
`bindingId`，并将 provider、connection、profile 与启动器绑定逐项核对；工具 ID 与 operation ID
也必须获该绑定授权。参数只从此计划读取。`{"$fromStep":"prior-step","field":"resource_ref"}`
这类计划引用只会从同一工作流中更早步骤的签名完成结果解析。结果字段经过限长和脱敏后才可返回或供后续
步骤引用。清理步骤必须显式标记 `cleanupOnly: true`，且只能使用授权读取、操作状态／日志查询、删除或取消；
清理子流程关联到同一计划下已终止或过期的 acceptance 流程。前一个清理流程经过核对后，可使用新的幂等键
启动另一个清理子流程。

## Routes / 路由

Every route requires `Authorization: Bearer <CYRENE_OPERATOR_WORKFLOW_TOKEN>`
and a loopback direct peer address. The handler ignores forwarded address
headers. The endpoint is available only on the internal DSH listener.

所有路由都要求 `Authorization: Bearer <CYRENE_OPERATOR_WORKFLOW_TOKEN>`，且 TCP 直接对端
必须是 loopback。处理器不信任转发地址头；该 API 只在内部 DSH listener 上开放。

| Method and path | Request | Result |
| --- | --- | --- |
| `POST /internal/v1/operator/workflows` | `{ "planSha256":"…", "idempotencyKey":"start-1" }` | Lazily admits one durable `operator-<UUID>` Work task with `purpose:"acceptance"` and returns its workflow ID, task/session IDs, origin, and absolute deadline. It makes no provider call. |
| `POST /internal/v1/operator/workflows/{workflowId}/steps` | `{ "planSha256":"…", "stage":"…", "stepId":"…", "idempotencyKey":"step-1" }` | Schedules exactly one fixed plan tool call and returns `202` while it waits or runs. The body cannot select actor, role, binding, tool arguments, profile, resource target, or command. |
| `GET /internal/v1/operator/workflows/{workflowId}?planSha256=…` | Optional paired `stage` and `stepId` query filters | Reads signed durable status and step receipts. A step response exposes only the plan-approved result projection plus grant, Work operation, and provider status references. |
| `POST /internal/v1/operator/workflows/{workflowId}/finish` | `{ "planSha256":"…", "idempotencyKey":"finish-1" }` | Finishes the Work task only after all steps settled and no `started` or `uncertain` connector operation remains. |

Cleanup admission uses the same start route with `{ "planSha256":"…",
"idempotencyKey":"cleanup-1", "purpose":"cleanup",
"parentWorkflowId":"<workflow-uuid>" }`. It creates a new operator Work task and
session; its plan filter allows only cleanup entries.

初始流程使用 `purpose:"acceptance"`（可省略，默认值相同）；清理流程使用相同 start 路由，增加
`purpose:"cleanup"` 和精确的 `parentWorkflowId`。它会创建新的
Operator Work task 和 Session；该工作流只能选择计划中的清理条目。

## Durable receipts and failure behavior / 持久回执与失败处理

Start is idempotent by its client key and plan/purpose/parent scope. The
workflow deadline begins before Work task creation and includes time waiting for
the existing task concurrency limiter; it is capped at the smaller of the
owner-approved stage expiry and 900 seconds. Each
workflow step has a durable signed start event. The connector path persists a
signed grant receipt containing the opaque `grantRef` and Work `workOperationId`
before it invokes the provider. Status responses can therefore report those
references even if the provider response or DSH process is lost. The exposed
workflow statuses are `running`, `finished`, `expired`, and `failed`; step
statuses are `in_progress`, `completed`, `failed`, or `unknown`. `finish` is
idempotent after successful completion and refuses unresolved/failed steps.
Unknown or failed steps close the parent as failed; a fresh cleanup child may
then reconcile the resource without replaying the uncertain call. The server
gates cleanup `finish` on settled step receipts and no unresolved Work
operations. The private budget controller must independently verify that
every tracked resource is absent before it requests cleanup finish.

Start 根据客户端幂等键、计划、用途和父流程范围去重。工作流 deadline 在 Work task 创建前开始，
包含等待现有任务并发限制器的时间，最长 900 秒。每一步都会先持久化签名的 start event。Connector
路径会在调用 provider 前持久化带有不透明 `grantRef` 和 Work `workOperationId` 的签名授权回执，
因此即使 provider 响应或 DSH 进程丢失，状态查询仍能返回这些引用。流程状态为 `running`、
`finished`、`expired` 或 `failed`；步骤状态为 `in_progress`、`completed`、`failed` 或 `unknown`。
成功完成后重复调用 `finish` 会返回同一终态；未决或失败步骤不能成功结束。未知或失败步骤会将父流程
关闭为失败，之后可用新的清理子流程回读资源状态，不会重放不确定调用。服务端只有在步骤回执均已落定
且 Work 操作无未决项时才允许清理流程 `finish`。私有预算控制器还必须独立确认所有已跟踪资源均不存在，
再请求结束清理流程。

The task metadata seal binds `origin: "operator"`, owner identity, Workspace,
organization, plan digest, workflow/task/session IDs, purpose, parent, and the
absolute deadline. Generic Work metadata cannot create that seal. Teams tasks
remain on their signed Teams ingress path and keep their separate `teamsCaller`
provenance. The workflow never writes Teams metadata.

Task metadata seal 将 `origin:"operator"`、owner 身份、Workspace、组织、计划摘要、
workflow/task/session ID、用途、父流程和绝对 deadline 绑定在一起。通用 Work metadata 无法伪造
该 seal。Teams task 继续使用签名 Teams ingress 和独立 `teamsCaller` 来源；Operator 流程不会写入
Teams metadata。

An identical completed step replay returns its stored receipt without invoking
ToolRuntime again. A different key for the same plan step conflicts. If a
started step has no signed completion event, status is `unknown` when a grant
was issued and `failed` when execution had not reached grant issuance. Unknown
provider writes remain in the existing Work operation receipt and cannot be
replayed; a cleanup must be a new cleanup-only workflow with fresh Directory
validation and fresh grants. Cleanup does not authorize creation or extend the
external resource budget.

相同幂等键重放已完成 step 时会返回原回执，不会再次调用 ToolRuntime。同一计划 step 使用不同键会冲突。
若有 step start 但缺少签名完成事件，已发出 grant 的状态为 `unknown`，尚未发出 grant 的状态为
`failed`。未知 provider 写入保留在既有 Work operation 回执中，禁止重放；清理必须新建 cleanup-only
工作流并重新验证 Directory、重新取得 grant。清理不能创建资源，也不会增加外部资源预算。

This route is a server integration seam. Unit and local integration tests use
synthetic identities and local ToolRuntime handlers; they do not prove a real
Teams message, vendor account, cloud resource, or paid acceptance.

此路由是服务端集成接口。单元和本地集成测试使用合成身份与本地 ToolRuntime handler，不证明真实 Teams
消息、供应商账号、云资源或付费验收已经成功。
