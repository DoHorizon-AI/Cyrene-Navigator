//! Optional external ACP smoke test. No prompt, credentials or network service required.
use cyrene_navigator::acp::Client;
use std::{env, process::Command};
#[test]
#[ignore = "set NAVIGATOR_NODE and NAVIGATOR_DSH_JS to the installed absolute executable paths"]
fn official_acp_session() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cmd = Command::new(env::var_os("NAVIGATOR_NODE").unwrap());
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", tmp.path())
        .env("DSH_TELEMETRY_DISABLED", "1")
        .arg(env::var_os("NAVIGATOR_DSH_JS").unwrap())
        .args(["--profile", "acp"]);
    let client = Client::open(cmd, tmp.path(), None).expect("ACP initialize and session/new");
    assert!(!client.session_id().is_empty());
}
