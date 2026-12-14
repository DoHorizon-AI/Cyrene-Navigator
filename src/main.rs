//! Navigator host commands. 主机边界只使用本地私有套接字和 Platform 的原有服务契约。
#![forbid(unsafe_code)]
use anyhow::{ensure, Context, Result};
use clap::{Parser, Subcommand};
use cyrene_navigator::{launch::Settings, runtime};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, path::PathBuf};

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    action: Action,
}
#[derive(Subcommand)]
enum Action {
    /// Keep one employee online. The ACP process is launched on demand.
    Run {
        #[arg(long)]
        home: PathBuf,
        #[arg(long)]
        allow_unsandboxed: bool,
    },
    /// Read status without opening the employee database or starting a model.
    Status {
        #[arg(long)]
        home: PathBuf,
    },
    /// Submit a task on the trusted local adapter socket. Verify the sender upstream.
    Submit {
        #[arg(long)]
        home: PathBuf,
        #[arg(long)]
        sender: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        text: Option<String>,
    },
    /// Read the delivery record using the caller's original task ID.
    Result {
        #[arg(long)]
        home: PathBuf,
        #[arg(long)]
        id: String,
    },
    /// Emit one Platform v1 StartServiceRequest per line. A duplicate employee fails the batch.
    ServiceSpec {
        #[arg(long, required = true)]
        home: Vec<PathBuf>,
    },
}
fn specs(homes: Vec<PathBuf>) -> Result<Vec<Value>> {
    let executable = std::env::current_exe()?;
    let mut names = BTreeSet::new();
    let mut requests = Vec::new();
    for path in homes {
        let s = Settings::load(&path)?;
        let digest = hex::encode(Sha256::digest(s.identity.address().to_ascii_lowercase()));
        let name = format!("navigator-{}", &digest[..24]);
        ensure!(names.insert(name.clone()), "duplicate employee");
        let home = s.home.to_str().context("expected UTF-8 home")?;
        requests.push(json!({"spec":{
            "name":name, "executable":executable,
            "args":["run","--home",home],"workingDir":home,"environment":{},
            "cgroupName":name,"readinessProbe":{"processAlive":{}},
            "restartPolicy":{"never":{}},"gracefulStopTimeout":"10s"
        }}));
    }
    Ok(requests)
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let (home, request) = match Cli::parse().action {
        Action::Run {
            home,
            allow_unsandboxed,
        } => return runtime::run(Settings::load(&home)?, allow_unsandboxed).await,
        Action::ServiceSpec { home } => {
            for request in specs(home)? {
                println!("{request}");
            }
            return Ok(());
        }
        Action::Status { home } => (home, json!({"cmd":"status","args":{}})),
        Action::Submit {
            home,
            sender,
            id,
            text,
        } => {
            let text = match text {
                Some(text) => text,
                None => {
                    use std::io::Read;
                    let mut body = String::new();
                    std::io::stdin().take(65537).read_to_string(&mut body)?;
                    ensure!(body.len() <= 65536, "task exceeds 64 KiB");
                    body
                }
            };
            (
                home,
                json!({"cmd":"submit","args":{"sender":sender,"id":id,"text":text}}),
            )
        }
        Action::Result { home, id } => (home, json!({"cmd":"result","args":{"id":id}})),
    };
    let reply = runtime::ask(&home, &request).await?;
    println!("{reply}");
    ensure!(reply["ok"] == true, "employee refused request");
    Ok(())
}
