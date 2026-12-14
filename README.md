# Cyrene Navigator

Navigator runs one headless AI employee on Linux. Each employee owns a private home, a task ledger and an on-demand ACP session. One Platform supervisor can manage multiple Navigator processes. Exchange distributes approved Harness plugins separately.

Navigator 在 Linux 上为每名 AI 员工运行独立进程。空闲时保留本地管理入口，收到任务后才启动 ACP 适配器。Platform 可以管理多个进程，Exchange 负责分发获批的插件。

## Build and run

Build with Rust 1.97.1 and a C compiler. The executable uses bundled SQLite. Install Bubblewrap at `/usr/bin/bwrap` and supply an ACP adapter separately.

```sh
cargo build --release --locked --bins
export PATH="$PWD/target/release:$PATH"
home="$(mktemp -d)"
cat > "$home/identity.yaml" <<'YAML'
address: dev@example.com
name: Developer
title: Engineer
department: Product
role: developer
use: {backend: codex, line: dev, key: model.api_key}
superior: {address: lead@example.com, name: Lead}
principals: [{address: owner@example.com, name: Owner, kind: human}]
budget: {monthly_usd: 10, unpriced_wake_usd: 0.5}
channels: [{kind: local, office: /tmp/example-office}]
internal_domains: [example.com]
YAML
cat > "$home/machine.yaml" <<'YAML'
sandbox: bwrap
idle_close_minutes: 10
backends:
  codex:
    argv: [codex-acp]
    key_env: [CODEX_API_KEY]
YAML
navigator run --home "$home" &
employee=$!
```

The employee can answer status requests before a model is installed. Use the same shell after the desk socket is ready. Submitting a task uses the configured provider and may incur charges.

```sh
navigator status --home "$home"
printf '%s\n' 'Summarize the files in your work directory' |
  navigator submit --home "$home" --sender lead@example.com --id example-1
navigator result --home "$home" --id example-1
kill -TERM "$employee"
wait "$employee"
```

## Boundaries and recovery

- The trusted host adapter verifies sender identity before calling the desk. Only listed contacts can submit. The desk speaks newline-delimited JSON on `run/desk.sock` and accepts the existing `{"cmd":"status","args":{}}` request. It also supports `submit` and `result`. The channel configuration alone does not start mail, chat or Planner polling.
- Use a dedicated home with mode 0700 per employee. Only `work/` is writable inside the default model sandbox. Configure `adapters_dir` for an optional read-only adapter directory. The model inherits only selected provider variables and a minimal environment. Tool permission requests are cancelled. The explicit `--allow-unsandboxed` switch is for isolated test environments with `sandbox: none`.
- The Rust queue and ledger live in `state/navigator-*.sqlite3`. They leave older employee databases untouched. Reusing a task ID does not run it again. Check interrupted work before submitting a new ID. A completed turn records the adapter response. The caller is responsible for verifying the actual deliverable.
- Session reuse requires the same employee configuration. Navigator attempts ACP load or resume when supported. It starts a new session if restoration fails. Monthly thresholds use reported usage and a configured estimate for unpriced requests. Set billing limits with the provider.
- Run `navigator service-spec --home "$first" --home "$second"` to emit one Platform v1 `StartServiceRequest` per line. The caller submits these to its Platform manager. Names derive from the full employee address. No provider credentials are embedded. Check the employee socket for readiness after process start.
- `cyrene-harness-sync --help` lists the Exchange v1 options. The host verifies signed responses and the SHA-256 pins in [approved.json](approved.json). Explicit removals affect only matching files tracked in the target receipt. A separate Harness loader executes installed modules.

## Migration and archive

The [previous source snapshot](https://github.com/DoHorizon-AI/Cyrene-Navigator/tree/ab9bfb8415ca5983f6ac915babcf41c36c24ac01) preserves the former Python service, desktop host, Harness adoption, product contracts, packaging and CI. To inspect it without changing this checkout, use `git worktree add --detach ../navigator-legacy ab9bfb8415ca5983f6ac915babcf41c36c24ac01`.

This is a breaking change for the old Python service and desktop consumers. Keep existing installations pinned while migrating. Rust CI produces Linux archives. Workspace's legacy Python bundle channel is separate.

旧版完整源码已保留在上面的提交中。原 Python 服务、桌面客户端、历史登录和协作渠道需要单独迁移。运行中的旧实例可继续使用原部署目录，不能用本版直接覆盖。

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and [SECURITY.md](SECURITY.md) for the trust boundary.
