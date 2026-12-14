//! Exercise the shipped command and the v1 desk wire format with a deterministic stdio peer.
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::{fs::PermissionsExt, net::UnixStream},
    path::Path,
    process::{Child, Command},
    thread::sleep,
    time::Duration,
};
use tempfile::TempDir;
const BIN: &str = env!("CARGO_BIN_EXE_navigator");
const PEER: &str = r#"
set -eu
test -z "${UNRELATED_HOST_VALUE-}"
IFS= read -r init
case "$init" in *initialize*) ;; *) exit 1;; esac
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}'
IFS= read -r start
case "$start" in
 *session/new*) echo new >> starts ;;
 *session/load*session-1*) echo load >> starts ;;
 *) exit 2;;
esac
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"session-1"}}'
seq=2
while IFS= read -r prompt; do
  seq=$((seq+1))
  case "$prompt" in *session/prompt*) ;; *) exit 3;; esac
  echo request >> prompts
  case "$prompt" in *pause*) while ! test -f continue; do sleep .01; done;; esac
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"delivered"}}}}'
  printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":11,"outputTokens":3}}}\n' "$seq"
done
"#;
fn fixture() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
    fs::create_dir(root.join("work")).unwrap();
    fs::write(root.join("work/peer.sh"), PEER).unwrap();
    fs::write(
        root.join("identity.yaml"),
        r#"address: dev@example.com
name: Developer
title: Engineer
department: Product
role: developer
use: {backend: codex, line: dev, key: model.api_key}
superior: {address: lead@example.com, name: Lead}
principals: [{address: owner@example.com, name: Owner, kind: human}]
budget: {monthly_usd: 1, unpriced_wake_usd: 0.5}
channels: [{kind: local, office: /tmp/example-office}]
internal_domains: [example.com]
"#,
    )
    .unwrap();
    fs::write(
        root.join("machine.yaml"),
        "sandbox: none\nbackends:\n  codex:\n    argv: [/bin/sh, ./peer.sh]\n",
    )
    .unwrap();
    dir
}
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn start(root: &Path) -> Running {
    let mut process = Running(
        Command::new(BIN)
            .args(["run", "--allow-unsandboxed", "--home"])
            .arg(root)
            .env_clear()
            .env("UNRELATED_HOST_VALUE", "never-forward")
            .spawn()
            .unwrap(),
    );
    for _ in 0..200 {
        assert!(process.0.try_wait().unwrap().is_none(), "early exit");
        if UnixStream::connect(root.join("run/desk.sock")).is_ok() {
            return process;
        }
        sleep(Duration::from_millis(10));
    }
    panic!("desk not ready")
}
fn ask(root: &Path, cmd: &str, args: Value) -> Value {
    let mut socket = UnixStream::connect(root.join("run/desk.sock")).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    writeln!(socket, "{}", json!({"cmd":cmd,"args":args})).unwrap();
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}
fn wait_for(root: &Path, id: &str, state: &str) -> Value {
    for _ in 0..200 {
        let answer = ask(root, "result", json!({"id":id}));
        if answer["state"] == state {
            return answer;
        }
        sleep(Duration::from_millis(10));
    }
    panic!("state {state} not reached for {id}")
}
fn submit(root: &Path, id: &str, text: &str) -> Value {
    ask(
        root,
        "submit",
        json!({"sender":"lead@example.com","id":id,"text":text}),
    )
}
#[test]
fn status_is_responsive_and_restart_restores_session_and_budget() {
    let dir = fixture();
    let root = dir.path();
    let process = start(root);
    let first = ask(root, "status", json!({}));
    assert_eq!(first["ok"], true);
    assert_eq!(first["state"], "idle");
    assert!(!root.join("work/starts").exists());
    assert!(!Command::new(BIN)
        .args(["run", "--home"])
        .arg(root)
        .output()
        .unwrap()
        .status
        .success());
    assert_eq!(
        ask(
            root,
            "submit",
            json!({"sender":"outsider@example.com","id":"no","text":"no"})
        )["ok"],
        false
    );
    assert_eq!(submit(root, "task1", "pause")["accepted"], true);
    wait_for(root, "task1", "running");
    assert_eq!(ask(root, "status", json!({}))["state"], "busy");
    fs::write(root.join("work/continue"), "ok").unwrap();
    let done = wait_for(root, "task1", "done");
    assert_eq!(done["record"]["result"]["text"], "delivered");
    assert_eq!(ask(root, "status", json!({}))["tokens"], 14);
    drop(process);
    let _second = start(root);
    assert_eq!(submit(root, "task1", "pause")["accepted"], false);
    assert_eq!(submit(root, "task2", "second")["accepted"], true);
    wait_for(root, "task2", "done");
    assert_eq!(
        fs::read_to_string(root.join("work/starts")).unwrap(),
        "new\nload\n"
    );
    assert_eq!(ask(root, "status", json!({}))["tokens"], 28);
    assert_eq!(submit(root, "task3", "over budget")["accepted"], true);
    wait_for(root, "task3", "refused");
    assert_eq!(
        fs::read_to_string(root.join("work/prompts"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert!(!root.join("state/employee.sqlite3").exists());
}
#[test]
fn duplicate_service_ids_are_rejected_before_output() {
    let dir = fixture();
    let output = Command::new(BIN)
        .args(["service-spec", "--home"])
        .arg(dir.path())
        .arg("--home")
        .arg(dir.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("duplicate employee"));
}
#[test]
fn does_not_replace_unrelated_files() {
    let dir = fixture();
    let root = dir.path();
    fs::create_dir(root.join("run")).unwrap();
    fs::set_permissions(root.join("run"), fs::Permissions::from_mode(0o700)).unwrap();
    let socket = root.join("run/desk.sock");
    fs::write(&socket, "keep").unwrap();
    assert!(!Command::new(BIN)
        .args(["run", "--home"])
        .arg(root)
        .output()
        .unwrap()
        .status
        .success());
    assert_eq!(fs::read_to_string(socket).unwrap(), "keep");
}
