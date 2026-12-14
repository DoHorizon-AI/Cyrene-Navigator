# Contributing / 参与贡献

Read [AGENTS.md](AGENTS.md) and the [security policy](SECURITY.md). Use a focused task branch and a Conventional Commit title. Open a PR to `develop`. Preserve the promotion order from `develop` to `main` to `release`.

Keep each employee's work, credentials and state separate. Use synthetic tests. Never commit real employee homes, accounts, provider data, machine paths or task records. Update the dependency notices and lockfile when dependencies change.

## Local checks / 本地检查

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo test --locked --doc
cargo build --locked --release --bins
```

To smoke test a separately installed DSH adapter, set `NAVIGATOR_NODE` and `NAVIGATOR_DSH_JS` to absolute paths and run `cargo test --locked --test official -- --ignored`. This opens a session with a temporary home and sends no prompt. Report live provider use separately from fixture tests.

提交前请使用虚构数据运行检查，并说明实际验证过的协议、适配器和未覆盖范围。统一向 develop 提交 PR。

## License / 许可证

By contributing, you agree that your contribution is provided under the Apache
License 2.0 in [`LICENSE`](LICENSE), unless you have a separate written
agreement with the project owner. Third-party dependencies remain under their
own licenses; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

贡献即表示您同意将贡献按 [`LICENSE`](LICENSE) 中的 Apache License 2.0 提供，除非您与
项目所有者另有书面协议。第三方依赖仍受其自身许可证约束，详见
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## Task delivery and cleanup / 任务交付与清理

Read the repository-root [`AGENTS.md`](AGENTS.md) before starting work. It applies to human contributors and every coding agent. The shared task lifecycle policy and guarded cleanup procedure are maintained in [Cyrene-Workspace `docs/TASK_LIFECYCLE.md`](https://github.com/DoHorizon-AI/Cyrene-Workspace/blob/develop/docs/TASK_LIFECYCLE.md). Inspect live refs, open pull requests, worktrees, active work, and working-tree state before editing, and preserve work you do not own. Deliver through the repository's normal pull-request and integration path, then confirm the merged commit from the remote. After merge, clean only that task's temporary worktree and task branches through the guarded procedure in `AGENTS.md`; preserve open pull requests, unmerged or dirty work, active worktrees, protected refs, and private state.

开始任务前请先阅读仓库根目录 [`AGENTS.md`](AGENTS.md)，该要求适用于人类贡献者和所有 coding agent。共享任务生命周期政策与受保护的清理流程维护在 [Cyrene-Workspace 的 `docs/TASK_LIFECYCLE.md`](https://github.com/DoHorizon-AI/Cyrene-Workspace/blob/develop/docs/TASK_LIFECYCLE.md)。修改前先检查远端分支、开放 PR、worktree、活跃任务和工作区状态，并保留不属于自己的工作。通过仓库正常 PR 和集成流程交付，再从远端确认合并提交。合并后按 `AGENTS.md` 的受保护流程，只清理本任务的临时 worktree 和任务分支；保留开放 PR、未合并或未提交的工作、活跃 worktree、受保护引用及私有状态。
