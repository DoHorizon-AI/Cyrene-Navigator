//! Persistent, single-writer delivery. 主机查询独立于 ACP，请求不会因进程重启重复执行。
use crate::{
    acp::{Cancellation, Client},
    launch::Settings,
    ledger::Ledger,
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        mpsc::{Receiver, RecvTimeoutError},
        Arc,
    },
    time::Instant,
};

pub(crate) fn open(path: &Path) -> Result<Connection> {
    let db = Connection::open(path.join("state/navigator-queue.sqlite3"))?;
    db.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS sessions(scope TEXT PRIMARY KEY, session TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS queue (
         id TEXT PRIMARY KEY, scope TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL,
         state TEXT NOT NULL DEFAULT 'pending', month TEXT, usd REAL DEFAULT 0, tokens INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS pending ON queue(state);
        CREATE INDEX IF NOT EXISTS accounting ON queue(month);")?;
    Ok(db)
}
pub(crate) fn ledger(path: &Path) -> Result<Ledger> {
    Ledger::open(&path.join("state/navigator-ledger.sqlite3"))
}
pub(crate) fn totals(db: &Connection) -> Result<(f64, i64)> {
    Ok(db.query_row(
        "SELECT coalesce(sum(usd),0),coalesce(sum(tokens),0) FROM queue
         WHERE month=strftime('%Y-%m','now')",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

pub(crate) fn submit(
    db: &Connection,
    s: &Settings,
    id: &str,
    sender: &str,
    body: &str,
) -> Result<bool> {
    ensure!(s.identity.trusted(sender), "untrusted sender");
    ensure!(
        !body.trim().is_empty() && body.len() <= 65536,
        "invalid task"
    );
    let old: Option<(String, String)> = db
        .query_row("SELECT sender,scope FROM queue WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    if let Some((from, scope)) = old {
        ensure!(sender == from && scope == s.scope, "task ID conflict");
        return Ok(false);
    }
    ensure!(
        db.query_row(
            "SELECT count(*) FROM queue WHERE state='pending'",
            [],
            |r| r.get::<_, u32>(0)
        )? < 256,
        "queue full"
    );
    db.execute(
        "INSERT INTO queue(id,scope,sender,body) VALUES (?1,?2,?3,?4)",
        params![id, s.scope, sender, body],
    )?;
    Ok(true)
}
fn prompt(
    s: &Settings,
    db: &Connection,
    client: &mut Option<Client>,
    allow: bool,
    body: &str,
    stop: &Cancellation,
) -> Result<Value> {
    if client.is_none() {
        let previous: Option<String> = db
            .query_row(
                "SELECT session FROM sessions WHERE scope=?1",
                [&s.scope],
                |r| r.get(0),
            )
            .optional()?;
        let active =
            Client::open_cancellable(s.command(allow)?, &s.work(), previous.as_deref(), stop)?;
        db.execute(
            "INSERT OR REPLACE INTO sessions(scope,session) VALUES (?1,?2)",
            params![s.scope, active.session_id()],
        )?;
        *client = Some(active);
    }
    client.as_mut().context("no ACP client")?.prompt(body)
}
fn account(result: &Value, flat: f64) -> (f64, i64) {
    let usage = &result["usage"];
    let input = usage["inputTokens"].as_i64().unwrap_or(0).max(0);
    let output = usage["outputTokens"].as_i64().unwrap_or(0).max(0);
    let tokens = usage["totalTokens"]
        .as_i64()
        .unwrap_or(0)
        .max(input.saturating_add(output));
    let usd = usage["costUsd"]
        .as_f64()
        .filter(|v| v.is_finite() && *v >= 0.)
        .unwrap_or(flat);
    (usd, tokens)
}

pub(crate) fn work(
    s: Arc<Settings>,
    allow: bool,
    signals: Receiver<()>,
    stop: Cancellation,
) -> Result<()> {
    let db = open(&s.home)?;
    let mut history = ledger(&s.home)?;
    let mut client = None;
    let mut last = Instant::now();
    // A previous attempt may have issued a side effect before a crash. Never replay it.
    db.execute(
        "UPDATE queue SET state='interrupted',body='' WHERE state='running'",
        [],
    )?;
    loop {
        if matches!(
            signals.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Disconnected)
        ) {
            return Ok(());
        }
        if last.elapsed() >= s.idle {
            client = None;
        }
        let next: Option<(String, String, String, String)> = db
            .query_row(
                "SELECT id,scope,sender,body FROM queue WHERE state='pending' ORDER BY rowid LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((id, scope, sender, body)) = next else {
            if client.is_some() {
                match signals.recv_timeout(s.idle.saturating_sub(last.elapsed())) {
                    Err(RecvTimeoutError::Disconnected) => return Ok(()),
                    Err(RecvTimeoutError::Timeout) => client = None,
                    _ => {}
                }
            } else if signals.recv().is_err() {
                return Ok(());
            }
            continue;
        };
        let (usd, tokens) = totals(&db)?;
        if scope != s.scope
            || !s.identity.trusted(&sender)
            || usd >= s.limit
            || usd + s.per_wake > s.limit
            || tokens >= s.tokens
        {
            db.execute("UPDATE queue SET state='refused',body='' WHERE id=?1", [id])?;
            continue;
        }
        if !history.begin(&id, &body)? {
            db.execute(
                "UPDATE queue SET state='interrupted',body='' WHERE id=?1",
                [id],
            )?;
            continue;
        }
        db.execute(
            "UPDATE queue SET state='running',body='',month=strftime('%Y-%m','now'),usd=?2 WHERE id=?1",
            params![id,s.per_wake],
        )?;
        let result = match prompt(&s, &db, &mut client, allow, &body, &stop) {
            Ok(value) => value,
            Err(_) => {
                client = None;
                json!({"stopReason":"error","text":"ACP unavailable or request failed","usage":null})
            }
        };
        last = Instant::now();
        let (cost, count) = account(&result, s.per_wake);
        history.finish(&id, &result)?;
        db.execute(
            "UPDATE queue SET state=?2,usd=?3,tokens=?4 WHERE id=?1",
            params![
                id,
                if result["stopReason"] == "error" {
                    "failed"
                } else {
                    "done"
                },
                cost,
                count
            ],
        )?;
    }
}
