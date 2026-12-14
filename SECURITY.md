# Security policy / 安全策略

Navigator processes employee tasks, starts an external ACP adapter and synchronizes approved plugins. Treat employee homes, signed snapshots, CLI output and models as distinct trust boundaries.

## Reporting a vulnerability / 报告漏洞

Please use GitHub's private vulnerability reporting or Security Advisory flow
for an unpatched vulnerability. Do not put credentials, tokens, customer data,
or an exploitable proof of concept in a public issue. If private reporting is not
enabled for the repository, contact the repository maintainers through the
organization's published contact channel and ask for a private security intake.

未修复的漏洞请使用 GitHub 的私密漏洞报告或 Security Advisory 流程。不要在公开 issue
中提交凭据、token、客户数据或可直接利用的 PoC。如果仓库尚未启用私密报告，请通过组织
公开的联系渠道联系维护者并请求私密安全入口。

Include, when safe to share privately:

- affected component, branch, and exact commit SHA;
- prerequisites and a minimal reproduction or failing request;
- confidentiality, integrity, availability, or supply-chain impact;
- whether the issue reaches a Release build or only a Debug/fixture path;
- a suggested mitigation and any disclosure timeline you require.

在安全范围内请私密提供：

- 受影响组件、分支和精确 commit SHA；
- 前置条件及最小复现步骤或失败请求；
- 对机密性、完整性、可用性或供应链的影响；
- 问题是否可达 Release 构建，还是仅存在于 Debug/fixture 路径；
- 建议的缓解方式及所需披露时间表。

## Scope / 范围

Only trusted host services should access the private desk socket. Check the transport origin before asserting a sender. Keep the machine file, identity, provider environment and plugin pins under administrator control. Use separate OS users or containers when employees are mutually untrusted. Do not give the model direct access to host state or a shared credential directory.

仅可信的主机侧服务可以使用管理套接字。接入方须先核验消息来源。互不信任的员工应分开使用系统账号或容器，管理员负责保管员工配置及插件批准清单。
