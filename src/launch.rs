//! Launch policy for one employee. 模型只能看到该员工的工作目录和明确授权的工具。
use crate::identity::Identity;
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Deserialize, Default)]
struct Backend {
    argv: Vec<String>,
    #[serde(default)]
    key_env: Vec<String>,
}
#[derive(Deserialize)]
struct Machine {
    sandbox: String,
    #[serde(default)]
    backends: BTreeMap<String, Backend>,
    adapters_dir: Option<PathBuf>,
    idle_close_minutes: Option<f64>,
}
#[derive(Deserialize, Default)]
struct Budget {
    monthly_usd: Option<f64>,
    unpriced_wake_usd: Option<f64>,
    monthly_tokens: Option<i64>,
}
#[derive(Deserialize)]
struct Policy {
    #[serde(default)]
    budget: Budget,
}

pub struct Settings {
    pub home: PathBuf,
    pub identity: Identity,
    pub scope: String,
    pub idle: Duration,
    pub limit: f64,
    pub per_wake: f64,
    pub tokens: i64,
    machine: Machine,
}

fn read(path: &Path) -> Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    ensure!(
        metadata.is_file() && metadata.len() <= 1024 * 1024,
        "invalid employee configuration"
    );
    Ok(fs::read(path)?)
}

impl Settings {
    pub fn load(home: &Path) -> Result<Self> {
        let home = home.canonicalize()?;
        let id = read(&home.join("identity.yaml"))?;
        let machine = read(&home.join("machine.yaml"))?;
        let scope = hex::encode(
            Sha256::new()
                .chain_update(&id)
                .chain_update([0])
                .chain_update(&machine)
                .finalize(),
        );
        let policy = serde_yaml::from_slice::<Policy>(&id)
            .ok()
            .context("invalid budget")?
            .budget;
        let machine: Machine = serde_yaml::from_slice(&machine)
            .ok()
            .context("invalid machine configuration")?;
        let identity = Identity::load(&home)?;
        ensure!(
            matches!(machine.sandbox.as_str(), "none" | "bwrap"),
            "unknown sandbox"
        );
        let minutes = machine.idle_close_minutes.unwrap_or(30.);
        let limit = policy.monthly_usd.unwrap_or(f64::MAX);
        let tokens = policy.monthly_tokens.unwrap_or(i64::MAX);
        let per_wake = policy.unpriced_wake_usd.unwrap_or(0.5);
        ensure!(
            limit.is_finite()
                && limit >= 0.
                && tokens >= 0
                && per_wake.is_finite()
                && per_wake >= 0.
                && (0.0..=525600.0).contains(&minutes),
            "invalid resource limits"
        );
        Ok(Self {
            home,
            identity,
            scope,
            machine,
            limit,
            per_wake,
            tokens,
            idle: Duration::from_secs_f64(minutes * 60.),
        })
    }
    pub fn work(&self) -> PathBuf {
        self.home.join("work")
    }
    pub fn command(&self, allow_unsandboxed: bool) -> Result<Command> {
        let cfg = self
            .machine
            .backends
            .get(self.identity.backend())
            .context("configure a matching ACP backend")?;
        let (program, args) = cfg.argv.split_first().context("empty adapter argv")?;
        ensure!(!program.is_empty(), "empty executable");
        let adapter = self.machine.adapters_dir.as_deref();
        let mut path = "/usr/local/bin:/usr/bin:/bin".to_owned();
        if let Some(dir) = adapter {
            ensure!(
                dir.canonicalize()? == *dir
                    && !self.home.starts_with(dir)
                    && dir.is_absolute()
                    && dir.is_dir()
                    && !dir.starts_with(&self.home)
                    && dir.parent().is_some(),
                "invalid adapter directory"
            );
            path = format!("{}:{path}", dir.display());
        }
        let work = self.work();
        let mut cmd = if self.machine.sandbox == "bwrap" {
            let mut sandbox = Command::new("/usr/bin/bwrap");
            sandbox.args([
                "--die-with-parent",
                "--new-session",
                "--unshare-pid",
                "--unshare-ipc",
                "--unshare-uts",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/tmp",
            ]);
            for dir in [
                "/usr",
                "/lib",
                "/lib64",
                "/bin",
                "/etc/ssl",
                "/etc/resolv.conf",
                "/etc/hosts",
                "/etc/nsswitch.conf",
            ] {
                if Path::new(dir).exists() {
                    sandbox.args(["--ro-bind", dir, dir]);
                }
            }
            if let Some(dir) = adapter {
                sandbox.arg("--ro-bind").arg(dir).arg(dir);
            }
            sandbox
                .arg("--bind")
                .arg(&work)
                .arg(&work)
                .arg("--chdir")
                .arg(&work)
                .arg("--")
                .arg(program);
            sandbox
        } else {
            ensure!(
                allow_unsandboxed,
                "sandbox=none requires explicit local opt-in"
            );
            Command::new(program)
        };
        cmd.env_clear()
            .env("HOME", &work)
            .env("PATH", path)
            .env("LANG", "C.UTF-8")
            .current_dir(&work)
            .args(args);
        // Only explicitly assigned environment names. Never open the old login store.
        for key in &cfg.key_env {
            ensure!(
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                    && (key.ends_with("_API_KEY") || key.ends_with("_TOKEN")),
                "invalid backend credential name"
            );
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        Ok(cmd)
    }
}
