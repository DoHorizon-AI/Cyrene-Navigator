//! ┌─────────────────────────────────────────────────────────────────┐
//! │ Exchange v1. Signed pulls for one explicitly assigned employee. │
//! │ 复用原签名、目标、响应限额与核准清单。                         │
//! └─────────────────────────────────────────────────────────────────┘

use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use reqwest::blocking::Client;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Signature = Hmac<Sha256>;
const MAX: usize = 12 * 1024 * 1024;
const MODULE: usize = 256 * 1024;
const RECEIPT: &str = ".navigator-harness.json";
type Changes = BTreeMap<String, Option<Vec<u8>>>;

#[derive(Deserialize)]
struct Snapshot {
    #[serde(rename = "schemaVersion")]
    schema: u32,
    target: String,
    plugins: BTreeMap<String, Option<Module>>,
}
#[derive(Deserialize)]
struct Module {
    sha256: String,
    module: String,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    target: String,
    owned: BTreeMap<String, String>,
}

/// Only return module names. Payloads and signing material stay with the installer.
#[derive(Serialize, Default, Debug)]
pub struct Report {
    pub installed: Vec<String>,
    pub removed: Vec<String>,
    pub unchanged: Vec<String>,
}

/// The same flags as the original host-side synchronizer.
#[derive(clap::Args)]
pub struct Sync {
    #[arg(long)]
    pub exchange: String,
    #[arg(long)]
    pub key_id: String,
    #[arg(long)]
    pub key_file: PathBuf,
    #[arg(long)]
    pub target: String,
    #[arg(long)]
    pub plugins_dir: PathBuf,
    #[arg(long)]
    pub pins: Option<PathBuf>,
    #[arg(long, default_value_t = 0)]
    pub interval: u64,
}
fn valid(name: &str, target: bool) -> bool {
    (1..=64).contains(&name.len())
        && name.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || (i > 0 && (b == b'-' || (target && (b == b'.' || b == b'_'))))
        })
}
fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn verify(
    body: &[u8],
    key: &[u8],
    path: &str,
    tag: &str,
    target: &str,
    pins: &BTreeMap<String, String>,
) -> Result<Changes> {
    ensure!(body.len() <= MAX, "oversized snapshot");
    let mut mac = Signature::new_from_slice(key)?;
    mac.update(b"cyrene-harness-v1\n");
    mac.update(path.as_bytes());
    mac.update(b"\n");
    mac.update(body);
    mac.verify_slice(&hex::decode(tag)?)
        .context("invalid snapshot signature")?;
    let doc: Snapshot = serde_json::from_slice(body)?;
    ensure!(
        doc.schema == 1 && doc.target == target && (1..=32).contains(&doc.plugins.len()),
        "invalid schema, target or count"
    );
    let mut changes = BTreeMap::new();
    for (name, entry) in doc.plugins {
        ensure!(valid(&name, false), "invalid plugin name");
        let bytes = if let Some(entry) = entry {
            let module = STANDARD.decode(entry.module)?;
            ensure!(
                !module.is_empty()
                    && module.len() <= MODULE
                    && pins.get(&name) == Some(&entry.sha256)
                    && digest(&module) == entry.sha256,
                "invalid or unapproved module {name}"
            );
            Some(module)
        } else {
            None
        };
        changes.insert(name, bytes);
    }
    Ok(changes)
}

fn fetch(opts: &Sync) -> Result<Changes> {
    ensure!(valid(&opts.target, true), "invalid executor id");
    let url = Url::parse(&opts.exchange)?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "https" || (local && url.scheme() == "http")),
        "use HTTPS or loopback HTTP"
    );
    let meta = fs::symlink_metadata(&opts.key_file)?;
    ensure!(
        meta.is_file() && meta.permissions().mode() & 0o077 == 0 && meta.len() == 32,
        "expected private 32-byte signing key"
    );
    let key = fs::read(&opts.key_file)?;
    ensure!(key.len() == 32, "unexpected key length");
    let pins = if let Some(file) = &opts.pins {
        serde_json::from_slice(&fs::read(file)?)?
    } else {
        serde_json::from_str(include_str!("../approved.json"))?
    };
    let path = format!(
        "/internal/v1/harness-plugins/{}/{:032x}",
        opts.target,
        rand::random::<u128>()
    );
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_secs()
        .to_string();
    let mut mac = Signature::new_from_slice(&key)?;
    mac.update(format!("GET\n{path}\n{stamp}\n").as_bytes());
    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let response = client
        .get(format!("{}{path}", opts.exchange.trim_end_matches('/')))
        .header("x-cyrene-navigator-key-id", &opts.key_id)
        .header("x-cyrene-navigator-timestamp", &stamp)
        .header(
            "x-cyrene-navigator-signature",
            hex::encode(mac.finalize().into_bytes()),
        )
        .send()?;
    ensure!(
        response.status().as_u16() == 200,
        "Exchange returned {}",
        response.status()
    );
    let tag = response
        .headers()
        .get("x-cyrene-harness-signature")
        .context("missing Exchange signature")?
        .to_str()?
        .to_owned();
    let mut bytes = Vec::new();
    response.take((MAX + 1) as u64).read_to_end(&mut bytes)?;
    verify(&bytes, &key, &path, &tag, &opts.target, &pins)
}

fn read_existing(file: &Path, max: usize) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(file) {
        Ok(meta) => {
            ensure!(
                meta.is_file() && meta.len() <= max as u64,
                "unexpected file type or size"
            );
            Ok(Some(fs::read(file)?))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn store(file: &Path, data: Option<&[u8]>) -> Result<()> {
    if let Some(bytes) = data {
        let mut tmp = tempfile::NamedTempFile::new_in(file.parent().context("missing folder")?)?;
        tmp.write_all(bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist(file)?;
    } else {
        fs::remove_file(file)?;
    }
    Ok(())
}

fn apply(root: &Path, target: &str, desired: Changes) -> Result<Report> {
    let path = root.join(RECEIPT);
    let previous = read_existing(&path, MAX)?;
    let mut state = match previous.as_deref() {
        Some(data) => serde_json::from_slice(data)?,
        None => Receipt {
            target: target.to_owned(),
            owned: BTreeMap::new(),
        },
    };
    ensure!(
        state.target == target,
        "directory belongs to another executor"
    );
    let mut report = Report::default();
    let mut plan = Vec::new();
    // Preflight every path before changing any module. An absent key is not a removal.
    for (name, data) in desired {
        ensure!(valid(&name, false), "invalid plugin name");
        let module = root.join(format!("{name}.mjs"));
        ensure!(
            read_existing(&module.with_extension("js"), 0)?.is_none(),
            "conflicting JS file"
        );
        let old = read_existing(&module, MODULE)?;
        if let Some(bytes) = &old {
            ensure!(
                state.owned.get(&name) == Some(&digest(bytes)),
                "unmanaged or locally changed plugin {name}"
            );
        }
        if let Some(bytes) = &data {
            state.owned.insert(name.clone(), digest(bytes));
        } else {
            state.owned.remove(&name);
        }
        if old == data {
            report.unchanged.push(name);
            continue;
        }
        if data.is_some() {
            report.installed.push(name);
        } else {
            report.removed.push(name);
        }
        plan.push((module, old, data));
    }
    let updated = serde_json::to_vec(&state)?;
    let mut completed = 0;
    let result = (|| -> Result<()> {
        for (file, _, new) in &plan {
            store(file, new.as_deref())?;
            completed += 1;
        }
        if previous.as_ref() != Some(&updated) {
            store(&path, Some(&updated))?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        for (file, prev, _) in plan[..completed].iter().rev() {
            store(file, prev.as_deref()).context("plugin rollback failed")?;
        }
        return Err(error);
    }
    Ok(report)
}

impl Sync {
    /// One transaction under a per-directory lock, shared with the original sync tool.
    pub fn once(&self) -> Result<Report> {
        let root = &self.plugins_dir;
        ensure!(!root.is_symlink(), "linked plugin directory");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root)?;
        let directory = File::open(root)?;
        directory
            .try_lock()
            .context("another plugin synchronization is running")?;
        apply(root, &self.target, fetch(self)?)
    }
    /// Watchers retain the previous verified configuration when Exchange is unavailable.
    pub fn run(&self) -> Result<()> {
        ensure!(
            self.interval == 0 || self.interval >= 5,
            "interval must be at least 5 seconds"
        );
        loop {
            match self.once() {
                Ok(report) => println!("{}", serde_json::to_string(&report)?),
                Err(e) if self.interval != 0 => eprintln!("Plugin sync failed: {e}"),
                Err(e) => bail!("{e}"),
            }
            if self.interval == 0 {
                return Ok(());
            }
            std::thread::sleep(Duration::from_secs(self.interval));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_is_bound_to_target_request_and_approved_module() {
        let key = [42u8; 32];
        let path = "/internal/v1/harness-plugins/demo/random";
        let bytes = b"export default 1";
        let hash = digest(bytes);
        let pins = BTreeMap::from([("example".to_owned(), hash.clone())]);
        let body = serde_json::to_vec(&serde_json::json!({"schemaVersion":1,"target":"demo",
            "plugins":{"example":{"sha256":hash,"module":STANDARD.encode(bytes)}}}))
        .unwrap();
        let mut mac = Signature::new_from_slice(&key).unwrap();
        mac.update(format!("cyrene-harness-v1\n{path}\n").as_bytes());
        mac.update(&body);
        let tag = hex::encode(mac.finalize().into_bytes());
        assert_eq!(
            verify(&body, &key, path, &tag, "demo", &pins).unwrap()["example"].as_deref(),
            Some(bytes.as_slice())
        );
        assert!(verify(&body, &key, "/other", &tag, "demo", &pins).is_err());
        assert!(verify(&body, &key, path, &tag, "another", &pins).is_err());
        assert!(verify(&body, &key, path, &tag, "demo", &BTreeMap::new()).is_err());
        assert!(verify(&body, &key, path, "bad", "demo", &pins).is_err());
    }
    fn changes() -> Changes {
        BTreeMap::from([("example".to_owned(), Some(b"module".to_vec()))])
    }
    #[test]
    fn missing_entries_do_not_remove_and_local_edits_block_the_whole_batch() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(
            apply(root, "demo", changes()).unwrap().installed,
            ["example"]
        );
        assert_eq!(
            apply(root, "demo", changes()).unwrap().unchanged,
            ["example"]
        );
        assert!(apply(root, "someone-else", changes()).is_err());
        let module = root.join("example.mjs");
        fs::write(&module, b"hand-edited").unwrap();
        let batch = BTreeMap::from([
            ("another".to_owned(), Some(vec![1])),
            ("example".to_owned(), None),
        ]);
        assert!(apply(root, "demo", batch).is_err());
        assert_eq!(fs::read(module).unwrap(), b"hand-edited");
        assert!(!root.join("another.mjs").exists());
    }
    #[test]
    fn unmanaged_files_and_links_are_preserved() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let other = root.join("independent.mjs");
        fs::write(&other, b"outside").unwrap();
        symlink(&other, root.join("example.mjs")).unwrap();
        assert!(apply(root, "demo", changes()).is_err());
        assert!(apply(
            root,
            "demo",
            BTreeMap::from([("independent".to_owned(), None)])
        )
        .is_err());
        assert_eq!(fs::read(other).unwrap(), b"outside");
    }
}
