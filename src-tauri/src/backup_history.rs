//! Bounded backup summaries shared by the desktop and scheduled runner.
use crate::{coordination, restic, scheduler};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::ErrorKind, path::Path, sync::atomic::AtomicBool};

const LIMIT: usize = 100;

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    last_success: Option<u64>,
    attempts: Vec<Attempt>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    started: u64,
    pub(crate) finished: u64,
    scheduled: bool,
    outcome: String,
    code: Option<i32>,
    maintenance: Option<String>,
    #[serde(default)]
    diagnostic: Option<String>,
}

impl Attempt {
    pub fn from_result(
        started: u64,
        scheduled: bool,
        code: Option<i32>,
        maintenance: Option<&str>,
    ) -> Self {
        // Persist only known step names and result categories. Restic errors can
        // contain credentials and paths, and remain available in operation output.
        let maintenance = maintenance.filter(|name| {
            matches!(
                *name,
                "check"
                    | "forget"
                    | "prune"
                    | "verify_snapshot_data"
                    | "check_snapshot"
                    | "snapshot verification"
            )
        });
        let outcome = match (code, maintenance) {
            (Some(130), Some(_)) => "maintenanceCancelled",
            (_, Some(_)) => "maintenanceFailed",
            (Some(0), _) => "success",
            (Some(3), _) => "incomplete",
            (Some(130), _) => "cancelled",
            _ => "failed",
        };
        Self {
            started,
            finished: scheduler::now(),
            scheduled,
            outcome: outcome.into(),
            code,
            maintenance: maintenance.map(str::to_owned),
            diagnostic: None,
        }
    }

    pub fn diagnose(&mut self, error: &str) {
        if !matches!(
            self.outcome.as_str(),
            "failed" | "incomplete" | "maintenanceFailed"
        ) {
            return;
        }
        // Only save fixed descriptions. Restic output may contain paths or secrets.
        let message = error.to_ascii_lowercase();
        let reason = if message.contains("password") || self.code == Some(12) {
            "Check the repository password or password file"
        } else if message.contains("permission denied") || message.contains("access denied") {
            "Access denied"
        } else if message.contains("no space left") {
            "Storage full"
        } else if message.contains("locked") || self.code == Some(11) {
            "Repository locked"
        } else if message.contains("unavailable") || self.code == Some(10) {
            "Repository or executable unavailable"
        } else if message.contains("no such file") || message.contains("does not exist") {
            "File or directory missing"
        } else if message.contains("connection") || message.contains("timeout") {
            "Connection error"
        } else {
            return;
        };
        self.diagnostic = Some(reason.into());
    }

    pub fn manual(started: u64, result: &Result<restic::Output, String>) -> Self {
        let output = result.as_ref().ok();
        let mut attempt = Self::from_result(
            started,
            false,
            output.map(|output| output.code),
            output.and_then(|output| output.interrupted_maintenance.as_deref()),
        );
        attempt.diagnose(match result {
            Ok(output) => &output.stderr,
            Err(error) => error,
        });
        attempt
    }

    #[cfg(any(target_os = "macos", windows))]
    pub fn needs_alert(&self) -> bool {
        matches!(
            self.outcome.as_str(),
            "failed" | "incomplete" | "maintenanceFailed"
        )
    }

    pub fn complete(&self) -> bool {
        matches!(
            self.outcome.as_str(),
            "success" | "maintenanceFailed" | "maintenanceCancelled"
        )
    }
}

fn read_file(path: &Path) -> Result<History, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(History::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn destination(repository: &str) -> String {
    format!("{:x}", Sha256::digest(repository.trim().as_bytes()))
}

pub fn read(id: &str, repository: &str) -> Result<History, String> {
    scheduler::validate_id(id)?;
    let directory = scheduler::root()?.join("backup-history").join(id);
    let mut history = read_file(&directory.join(format!("{}.json", destination(repository))))?;
    // A broken schedule may have no readable destination. Keep those failures
    // at profile level and never use them to calculate a repository's success.
    let startup = read_file(&directory.join("startup.json"))?;
    history.attempts.extend(startup.attempts);
    history.trim();
    Ok(history)
}

pub fn record(id: &str, repository: &str, attempt: Attempt) -> Result<(), String> {
    scheduler::validate_id(id)?;
    let directory = scheduler::root()?.join("backup-history").join(id);
    record_in(&directory, &destination(repository), attempt)
}

pub fn startup_failure(id: &str, started: u64) -> Result<(), String> {
    scheduler::validate_id(id)?;
    let directory = scheduler::root()?.join("backup-history").join(id);
    let mut attempt = Attempt::from_result(started, true, None, None);
    attempt.diagnostic = Some("Profile schedule could not start".into());
    record_in(&directory, "startup", attempt)
}

impl History {
    fn trim(&mut self) {
        self.attempts
            .sort_by_key(|attempt| std::cmp::Reverse(attempt.finished));
        self.attempts.truncate(LIMIT);
    }
}

fn record_in(directory: &Path, key: &str, attempt: Attempt) -> Result<(), String> {
    scheduler::private_directory(directory)?;
    let path = directory.join(format!("{key}.json"));
    let _lock = coordination::acquire(
        &directory.join("history.lock"),
        true,
        &AtomicBool::new(false),
    )?;
    let mut history = read_file(&path)?;
    if attempt.complete() {
        history.last_success = history.last_success.max(Some(attempt.finished));
    }
    history.attempts.insert(0, attempt);
    history.trim();
    scheduler::write_json(&path, &history)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_updates_keep_recent_attempts_and_the_older_last_success() {
        let directory = std::env::temp_dir().join(format!(
            "rbackup-history-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut success = Attempt::from_result(0, false, Some(0), None);
        success.finished = 1;
        record_in(&directory, &destination("/first"), success).unwrap();
        std::thread::scope(|scope| {
            for worker in 0..2 {
                let directory = &directory;
                scope.spawn(move || {
                    for index in 0..55 {
                        let mut attempt = Attempt::from_result(0, true, Some(3), None);
                        attempt.finished = 2 + worker * 55 + index;
                        record_in(directory, &destination("/first"), attempt).unwrap();
                    }
                });
            }
        });
        let history =
            read_file(&directory.join(format!("{}.json", destination("/first")))).unwrap();
        assert_eq!(history.last_success, Some(1));
        let timestamps: Vec<_> = history
            .attempts
            .iter()
            .map(|attempt| attempt.finished)
            .collect();
        assert_eq!(timestamps, (12..=111).rev().collect::<Vec<_>>());
        let other = read_file(&directory.join(format!("{}.json", destination("/second")))).unwrap();
        assert!(other.attempts.is_empty());
        fs::remove_dir_all(directory).unwrap();
    }
}
