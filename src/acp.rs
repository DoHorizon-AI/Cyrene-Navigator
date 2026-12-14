//! Synchronous ACP JSON-RPC over newline-delimited stdio.
//! Tool permissions are always cancelled: this client has no authorization input.
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::{fd::OwnedFd, unix::net::UnixStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Default)]
pub struct Cancellation(Arc<Mutex<Option<UnixStream>>>);
impl Cancellation {
    pub fn stop(&self) {
        if let Some(active) = self.0.lock().unwrap().take() {
            let _ = active.shutdown(std::net::Shutdown::Both);
        }
    }
}
const MAX_FRAME: u64 = 4 * 1024 * 1024;

use std::path::Path;
use std::process::{Child, Command, Stdio};

pub struct Client {
    child: Child,
    input: UnixStream,
    output: BufReader<UnixStream>,
    next_id: u64,
    session: String,
}

impl Client {
    pub fn open(command: Command, cwd: &Path, resume: Option<&str>) -> Result<Self> {
        Self::open_cancellable(command, cwd, resume, &Cancellation::default())
    }
    pub fn open_cancellable(
        mut command: Command,
        cwd: &Path,
        resume: Option<&str>,
        stop: &Cancellation,
    ) -> Result<Self> {
        let (input, peer) = UnixStream::pair()?;
        let output = input.try_clone()?;
        input.set_write_timeout(Some(Duration::from_secs(10)))?;
        output.set_read_timeout(Some(Duration::from_secs(120)))?;
        *stop.0.lock().unwrap() = Some(input.try_clone()?);
        command
            .current_dir(cwd)
            .stdin(Stdio::from(OwnedFd::from(peer.try_clone()?)))
            .stdout(Stdio::from(OwnedFd::from(peer)))
            .stderr(Stdio::null());
        let child = command.spawn().context("spawn ACP agent")?;
        drop(command);
        let mut client = Self {
            child,
            input,
            output: BufReader::new(output),
            next_id: 1,
            session: String::new(),
        };
        let init = client.rpc("initialize", json!({"protocolVersion":1,"clientInfo":{"name":"cyrene-crew","version":"0.0.1"},"clientCapabilities":{}}), None)?;
        if init.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
            bail!("unsupported ACP protocol version");
        }
        let capabilities = init
            .get("agentCapabilities")
            .cloned()
            .unwrap_or(Value::Null);
        let cwd = cwd.to_str().ok_or_else(|| anyhow!("cwd must be UTF-8"))?;
        if let Some(id) = resume.filter(|id| !id.is_empty()) {
            let load = capabilities
                .get("loadSession")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let resume_cap = capabilities
                .pointer("/sessionCapabilities/resume")
                .is_some_and(|v| v.is_object() || v.as_bool() == Some(true));
            let method = if load {
                Some("session/load")
            } else if resume_cap {
                Some("session/resume")
            } else {
                None
            };
            if let Some(method) = method {
                let params = json!({"cwd":cwd,"sessionId":id,"mcpServers":[]});
                if client.rpc(method, params, None).is_ok() {
                    client.session = id.to_owned();
                    return Ok(client);
                }
            }
        }
        let response = client.rpc("session/new", json!({"cwd":cwd,"mcpServers":[]}), None)?;
        client.session = response
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("session/new missing sessionId"))?
            .to_owned();
        Ok(client)
    }

    pub fn session_id(&self) -> &str {
        &self.session
    }

    pub fn prompt(&mut self, text: &str) -> Result<Value> {
        let mut updates = PromptUpdates::default();
        let response = self.rpc(
            "session/prompt",
            json!({"sessionId":self.session,"prompt":[{"type":"text","text":text}]}),
            Some(&mut updates),
        )?;
        let reason = response
            .get("stopReason")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("session/prompt missing stopReason"))?;
        let usage = response
            .get("usage")
            .filter(|value| !value.is_null())
            .cloned()
            .or(updates.usage)
            .unwrap_or(Value::Null);
        Ok(json!({"text":updates.text,"stopReason":reason,"usage":usage}))
    }

    fn send(&mut self, value: &Value) -> Result<()> {
        serde_json::to_writer(&mut self.input, value)?;
        self.input.write_all(b"\n")?;
        self.input.flush().context("write ACP frame")
    }

    fn rpc(
        &mut self,
        method: &str,
        params: Value,
        mut updates: Option<&mut PromptUpdates>,
    ) -> Result<Value> {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| anyhow!("ACP request id exhausted"))?;
        self.send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let start = Instant::now();
        let mut received = 0;
        loop {
            if start.elapsed() > Duration::from_secs(3600) {
                bail!("ACP request timed out")
            }
            let mut line = String::new();
            if self
                .output
                .by_ref()
                .take(MAX_FRAME + 1)
                .read_line(&mut line)
                .context("read ACP frame")?
                == 0
            {
                bail!("ACP agent closed stdout");
            }
            received += line.len() as u64;
            if line.len() as u64 > MAX_FRAME || received > 64 * 1024 * 1024 {
                bail!("ACP frame limit exceeded")
            }
            let msg: Value = serde_json::from_str(&line).context("invalid ACP JSON frame")?;
            if let Some(name) = msg.get("method").and_then(Value::as_str) {
                if let Some(request_id) = msg.get("id") {
                    let reply = if name == "session/request_permission" {
                        json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":{"outcome":"cancelled"}}})
                    } else {
                        json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Method not supported"}})
                    };
                    self.send(&reply)?;
                } else if name == "session/update" {
                    if let Some(ref mut updates) = updates {
                        collect_update(&msg, &self.session, updates);
                        if updates.text.len() > 512 * 1024 {
                            bail!("ACP response too large")
                        }
                    }
                }
                continue;
            }
            if msg.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = msg.get("error") {
                match error.get("code").and_then(Value::as_i64) {
                    Some(code) => bail!("ACP {method} failed (code {code})"),
                    None => bail!("ACP {method} failed"),
                }
            }
            return msg
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("ACP response missing result"));
        }
    }
}

#[derive(Default)]
struct PromptUpdates {
    text: String,
    usage: Option<Value>,
}

fn collect_update(msg: &Value, session: &str, updates: &mut PromptUpdates) {
    if msg.pointer("/params/sessionId").and_then(Value::as_str) != Some(session) {
        return;
    }
    let update = &msg["params"]["update"];
    match update.get("sessionUpdate").and_then(Value::as_str) {
        Some("agent_message_chunk")
            if update.pointer("/content/type").and_then(Value::as_str) == Some("text") =>
        {
            if let Some(part) = update.pointer("/content/text").and_then(Value::as_str) {
                updates.text.push_str(part);
            }
        }
        Some("usage_update") => {
            updates.usage = Some(update.clone());
        }
        _ => {}
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_session_and_non_text_updates() {
        let mut updates = PromptUpdates::default();
        collect_update(
            &json!({"params":{"sessionId":"a","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello"}}}}),
            "a",
            &mut updates,
        );
        collect_update(
            &json!({"params":{"sessionId":"b","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"bad"}}}}),
            "a",
            &mut updates,
        );
        collect_update(
            &json!({"params":{"sessionId":"a","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"secret"}}}}),
            "a",
            &mut updates,
        );
        assert_eq!(updates.text, "hello");
    }
    #[cfg(unix)]
    #[test]
    fn fake_peer_handles_permission_and_prompt() {
        let script = r#"
IFS= read -r init || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
IFS= read -r create || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"synthetic"}}'
IFS= read -r prompt || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":"perm","method":"session/request_permission","params":{}}'
IFS= read -r answer || exit 1
case "$answer" in *cancelled*) ;; *) exit 5;; esac
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"synthetic","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello"}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let mut client = Client::open(command, Path::new("."), None).unwrap();
        assert_eq!(client.session_id(), "synthetic");
        let result = client.prompt("question").unwrap();
        assert_eq!(result["text"], "hello");
        assert_eq!(result["stopReason"], "end_turn");
        assert!(result["usage"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn closed_agent_is_error() {
        let mut command = Command::new("sh");
        command.args(["-c", "exit 0"]);
        assert!(Client::open(command, Path::new("."), None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resumes_when_load_is_advertised_and_discards_replay() {
        let script = r#"
IFS= read -r init || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}'
IFS= read -r load || exit 1
case "$load" in *session/load*) ;; *) exit 3;; esac
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"old","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"replay"}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{}}'
IFS= read -r prompt || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":99,"result":{"stopReason":"wrong"}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"old","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"new"}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"inputTokens":3}}}'
"#;
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let mut client = Client::open(command, Path::new("."), Some("old")).unwrap();
        let result = client.prompt("synthetic").unwrap();
        assert_eq!(result["text"], "new");
        assert_eq!(result["usage"]["inputTokens"], 3);
    }

    #[test]
    fn usage_update_is_session_scoped() {
        let mut updates = PromptUpdates::default();
        collect_update(
            &json!({"params":{"sessionId":"other","update":{"sessionUpdate":"usage_update","used":999}}}),
            "current",
            &mut updates,
        );
        assert!(updates.usage.is_none());
        collect_update(
            &json!({"params":{"sessionId":"current","update":{"sessionUpdate":"usage_update","used":12,"size":100}}}),
            "current",
            &mut updates,
        );
        assert_eq!(updates.usage.unwrap()["used"], 12);
    }

    #[cfg(unix)]
    #[test]
    fn usage_notification_falls_back_but_response_takes_priority() {
        let script = r#"
IFS= read -r init || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r create || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}'
IFS= read -r prompt || exit 1
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"usage_update","used":999}}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"usage_update","used":12,"size":100}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
IFS= read -r prompt || exit 1
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"usage_update","used":14}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn","usage":{"inputTokens":7}}}'
"#;
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let mut client = Client::open(command, Path::new("."), None).unwrap();
        assert_eq!(client.prompt("first").unwrap()["usage"]["used"], 12);
        assert_eq!(client.prompt("second").unwrap()["usage"]["inputTokens"], 7);
    }

    #[cfg(unix)]
    #[test]
    fn rpc_error_does_not_expose_vendor_details() {
        let script = r#"IFS= read -r request; printf '%s\n' '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"secret-message","data":"secret-data"}}'"#;
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let error = Client::open(command, Path::new("."), None)
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("initialize") && error.contains("-32000"));
        assert!(!error.contains("secret-message") && !error.contains("secret-data"));
    }
}
