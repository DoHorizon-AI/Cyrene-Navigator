//! Private desk control socket. 保持旧客户端 status 请求和响应结构，模型进程按需启动。
use crate::{launch::Settings, scheduler};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{mpsc, Arc},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    signal::unix::{signal, SignalKind},
    time::timeout,
};
const MAX_REQUEST: u64 = 128 * 1024;
const MAX_REPLY: u64 = 8 * 1024 * 1024;

fn private_directory(path: &Path) -> Result<()> {
    if !path.exists() {
        fs::DirBuilder::new().mode(0o700).create(path)?;
    }
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir() && meta.mode() & 0o077 == 0,
        "expected private directory (0700)"
    );
    Ok(())
}
struct Socket(PathBuf, u64);
impl Drop for Socket {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.0)
            .is_ok_and(|m| m.file_type().is_socket() && m.ino() == self.1)
        {
            let _ = fs::remove_file(&self.0);
        }
    }
}
fn listen(home: &Path) -> Result<(File, Socket, UnixListener)> {
    private_directory(home)?;
    let run = home.join("run");
    private_directory(&run)?;
    private_directory(&home.join("state"))?;
    let lock = File::open(&run)?;
    lock.try_lock().context("employee already running")?;
    let path = run.join("desk.sock");
    if let Ok(meta) = fs::symlink_metadata(&path) {
        ensure!(meta.file_type().is_socket(), "unexpected desk path");
        match std::os::unix::net::UnixStream::connect(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
            _ => bail!("refusing to replace active desk"),
        }
    }
    let listener = UnixListener::bind(&path)?;
    let guard = Socket(path.clone(), fs::symlink_metadata(&path)?.ino());
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok((lock, guard, listener))
}
async fn read(socket: &mut UnixStream, max: u64) -> Result<Value> {
    let mut buf = Vec::new();
    BufReader::new(socket.take(max + 1))
        .read_until(b'\n', &mut buf)
        .await?;
    ensure!(
        buf.len() <= max as usize && buf.last() == Some(&b'\n'),
        "invalid desk message"
    );
    Ok(serde_json::from_slice(&buf)?)
}
async fn send(socket: &mut UnixStream, value: &Value) -> Result<()> {
    let mut buf = serde_json::to_vec(value)?;
    buf.push(b'\n');
    socket.write_all(&buf).await?;
    Ok(())
}
pub async fn ask(home: &Path, request: &Value) -> Result<Value> {
    timeout(Duration::from_secs(5), async {
        let mut socket = UnixStream::connect(home.join("run/desk.sock")).await?;
        send(&mut socket, request).await?;
        read(&mut socket, MAX_REPLY).await
    })
    .await?
}
fn dispatch(
    s: &Settings,
    db: &Connection,
    wake: &mpsc::SyncSender<()>,
    req: &Value,
) -> Result<Value> {
    let args = &req["args"];
    let cmd = req["cmd"].as_str().context("missing command")?;
    if cmd == "status" {
        let (usd, tokens) = scheduler::totals(db)?;
        let count = |state: &str| {
            db.query_row("SELECT count(*) FROM queue WHERE state=?1", [state], |r| {
                r.get::<_, u64>(0)
            })
        };
        let state = if count("running")? > 0 {
            "busy"
        } else {
            "idle"
        };
        let identity = &s.identity;
        return Ok(
            json!({"ok":true,"text":format!("Navigator {} ({}) {} {}",identity.id(),identity.role(),identity.backend(),state),
          "employee":identity.id(),"role":identity.role(),"backend":identity.backend(),"pid":std::process::id(),"state":state,
          "pending":count("pending")?,"interrupted":count("interrupted")?,"tokens":tokens,"estimatedUsd":usd}),
        );
    }
    let id = args["id"].as_str().context("missing id")?;
    ensure!(
        !id.is_empty() && id.len() <= 160 && !id.chars().any(char::is_control),
        "invalid id"
    );
    match cmd {
        "submit" => {
            let new = scheduler::submit(
                db,
                s,
                id,
                args["sender"].as_str().context("missing sender")?,
                args["text"].as_str().context("missing text")?,
            )?;
            if new {
                match wake.try_send(()) {
                    Ok(()) | Err(mpsc::TrySendError::Full(_)) => {}
                    Err(mpsc::TrySendError::Disconnected(_)) => bail!("worker offline"),
                }
            }
            Ok(json!({"ok":true,"id":id,"accepted":new}))
        }
        "result" => {
            let state: String = db.query_row(
                "SELECT state FROM queue WHERE id=?1 AND scope=?2",
                rusqlite::params![id, s.scope],
                |r| r.get(0),
            )?;
            let record = scheduler::ledger(&s.home)?.get(id)?;
            Ok(json!({"ok":true,"id":id,"state":state,"record":record}))
        }
        _ => bail!("unsupported command"),
    }
}

pub async fn run(s: Settings, allow: bool) -> Result<()> {
    let (_lock, _socket, listener) = listen(&s.home)?;
    let work = s.work();
    if !work.exists() {
        fs::DirBuilder::new().mode(0o700).create(&work)?
    }
    ensure!(
        fs::symlink_metadata(&work)?.is_dir(),
        "invalid work directory"
    );
    let db = std::rc::Rc::new(scheduler::open(&s.home)?);
    let s = Arc::new(s);
    let (tx, rx) = mpsc::sync_channel(1);
    let (end, mut exit) = tokio::sync::oneshot::channel();
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let stop = crate::acp::Cancellation::default();
    let active = stop.clone();
    let cfg = s.clone();
    let handle = std::thread::spawn(move || {
        let _ = end.send(scheduler::work(cfg, allow, rx, active));
    });
    let slots = Arc::new(tokio::sync::Semaphore::new(32));
    let local = tokio::task::LocalSet::new();
    let result:Result<()>=local.run_until(async{
        loop{
            tokio::select!{
                _=term.recv()=>break,
                _=interrupt.recv()=>break,
                result=&mut exit=>{result??;bail!("worker stopped")},
                incoming=listener.accept()=>{
                    let (mut socket,_)=incoming?;
                    let Ok(permit)=slots.clone().try_acquire_owned() else{continue};
                    let (s,db,wake)=(s.clone(),db.clone(),tx.clone());
                    tokio::task::spawn_local(async move{
                        let _slot=permit;
                        let _=timeout(Duration::from_secs(3),async{
                            let request=read(&mut socket,MAX_REQUEST).await?;
                            let response=dispatch(&s,&db,&wake,&request).unwrap_or_else(|_|json!({"ok":false,"error":"request refused"}));
                            send(&mut socket,&response).await
                        }).await;
                    });
                }
            }
        }
        Ok(())
    }).await;
    drop(local);
    drop(tx);
    stop.stop();
    handle
        .join()
        .map_err(|_| anyhow::anyhow!("worker panicked"))?;
    result
}
