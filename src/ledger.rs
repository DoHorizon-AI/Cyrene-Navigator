//! Durable SQLite storage for Navigator tasks.
//!
//! A task begins in `running` state and can be finished once. The JSON object
//! returned by [`Ledger::get`] always contains `id`, `text`, `status`, and
//! `result`; an unfinished task has a JSON `null` result.

use anyhow::{anyhow, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

/// A persistent task ledger backed by one SQLite connection.
pub struct Ledger {
    connection: Connection,
}

impl Ledger {
    /// Open or create the ledger database at `path`.
    pub fn open(path: &Path) -> Result<Self> {
        let connection = Connection::open(path).context("open task ledger")?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .context("set task ledger busy timeout")?;
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS tasks (
                    id          TEXT PRIMARY KEY NOT NULL,
                    text        TEXT NOT NULL,
                    status      TEXT NOT NULL CHECK (status IN ('running', 'done')),
                    result_json TEXT,
                    CHECK (
                        (status = 'running' AND result_json IS NULL)
                        OR (status = 'done' AND result_json IS NOT NULL)
                    )
                );",
            )
            .context("initialize task ledger")?;

        Ok(Self { connection })
    }

    /// Insert a new running task, returning `true` only for the first insert.
    ///
    /// If `id` already exists, the original task is left unchanged and this
    /// method returns `false`.
    pub fn begin(&mut self, id: &str, text: &str) -> Result<bool> {
        let inserted = self.connection.execute(
            "INSERT INTO tasks (id, text, status, result_json)
             VALUES (?1, ?2, 'running', NULL)
             ON CONFLICT(id) DO NOTHING",
            params![id, text],
        )?;
        Ok(inserted == 1)
    }

    /// Finish a running task with a JSON result.
    ///
    /// A missing task and an already-finished task are errors. A repeated
    /// finish never replaces the first result.
    pub fn finish(&mut self, id: &str, result: &Value) -> Result<()> {
        let result_json = serde_json::to_string(result).context("serialize task result")?;
        let updated = self.connection.execute(
            "UPDATE tasks
             SET status = 'done', result_json = ?2
             WHERE id = ?1 AND status = 'running'",
            params![id, result_json],
        )?;

        if updated == 1 {
            return Ok(());
        }

        let status: Option<String> = self
            .connection
            .query_row("SELECT status FROM tasks WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?;

        match status.as_deref() {
            None => Err(anyhow!("unknown task id: {id}")),
            Some("done") => Err(anyhow!("task already finished: {id}")),
            Some(other) => Err(anyhow!("cannot finish task {id} from status {other}")),
        }
    }

    /// Read a task as a JSON object, or return `None` when `id` is unknown.
    pub fn get(&self, id: &str) -> Result<Option<Value>> {
        let row: Option<(String, String, String, Option<String>)> = self
            .connection
            .query_row(
                "SELECT id, text, status, result_json FROM tasks WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;

        let Some((id, text, status, result_json)) = row else {
            return Ok(None);
        };

        let result = match (status.as_str(), result_json) {
            ("running", None) => Value::Null,
            ("done", Some(encoded)) => {
                serde_json::from_str(&encoded).context("decode task result")?
            }
            _ => return Err(anyhow!("invalid task ledger row")),
        };

        Ok(Some(json!({
            "id": id,
            "text": text,
            "status": status,
            "result": result,
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::Ledger;
    use serde_json::{json, Value};
    use std::sync::{Arc, Barrier};
    use std::thread;
    struct TemporaryDatabase(tempfile::NamedTempFile);
    impl TemporaryDatabase {
        fn new() -> Self {
            Self(tempfile::NamedTempFile::new().unwrap())
        }
        fn path(&self) -> &std::path::Path {
            self.0.path()
        }
    }

    fn task(ledger: &Ledger, id: &str) -> Value {
        ledger.get(id).unwrap().unwrap()
    }

    #[test]
    fn begin_is_unique_and_running_task_survives_reopen() {
        let database = TemporaryDatabase::new();
        {
            let mut ledger = Ledger::open(database.path()).unwrap();
            assert!(ledger.begin("task-1", "first description").unwrap());
            assert!(!ledger.begin("task-1", "replacement description").unwrap());

            assert_eq!(
                task(&ledger, "task-1"),
                json!({
                    "id": "task-1",
                    "text": "first description",
                    "status": "running",
                    "result": null,
                })
            );
        }

        let reopened = Ledger::open(database.path()).unwrap();
        assert_eq!(
            task(&reopened, "task-1")["status"],
            Value::String("running".to_owned())
        );
        assert_eq!(task(&reopened, "task-1")["result"], Value::Null);
    }

    #[test]
    fn two_connections_competing_for_one_id_accept_exactly_one_begin() {
        let database = TemporaryDatabase::new();
        let left = Ledger::open(database.path()).unwrap();
        let right = Ledger::open(database.path()).unwrap();
        let start = Arc::new(Barrier::new(3));

        let left_start = Arc::clone(&start);
        let left_thread = thread::spawn(move || {
            let mut ledger = left;
            left_start.wait();
            ledger.begin("shared-task", "left contender").unwrap()
        });

        let right_start = Arc::clone(&start);
        let right_thread = thread::spawn(move || {
            let mut ledger = right;
            right_start.wait();
            ledger.begin("shared-task", "right contender").unwrap()
        });

        start.wait();
        let accepted = [left_thread.join().unwrap(), right_thread.join().unwrap()];
        assert_eq!(accepted.iter().filter(|created| **created).count(), 1);

        let ledger = Ledger::open(database.path()).unwrap();
        assert!(task(&ledger, "shared-task")["status"] == "running");
    }

    #[test]
    fn finish_round_trips_json_and_does_not_overwrite_on_repeat() {
        let database = TemporaryDatabase::new();
        let expected = json!({
            "ok": true,
            "items": [1, "two", {"nested": false}],
        });
        {
            let mut ledger = Ledger::open(database.path()).unwrap();
            assert!(ledger.begin("task-2", "finished work").unwrap());
            ledger.finish("task-2", &expected).unwrap();
            assert_eq!(task(&ledger, "task-2")["result"], expected);

            let repeated = ledger.finish("task-2", &json!({"replacement": true}));
            assert!(repeated.is_err());
            assert_eq!(task(&ledger, "task-2")["result"], expected);
        }

        let reopened = Ledger::open(database.path()).unwrap();
        assert_eq!(task(&reopened, "task-2")["status"], "done");
        assert_eq!(task(&reopened, "task-2")["result"], expected);
    }

    #[test]
    fn unknown_id_is_absent_and_cannot_be_finished() {
        let database = TemporaryDatabase::new();
        let mut ledger = Ledger::open(database.path()).unwrap();

        assert_eq!(ledger.get("missing").unwrap(), None);
        let error = ledger.finish("missing", &json!({"ok": true})).unwrap_err();
        assert!(error.to_string().contains("unknown task id"));
        assert_eq!(ledger.get("missing").unwrap(), None);
    }
}
