use crate::{restic, scheduler};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::ErrorKind, path::PathBuf};

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    StructureVerified,
    DataVerified,
    IssuesFound,
    CheckIncomplete,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Check {
    status: Status,
    time: u64,
}

#[derive(Deserialize, Serialize)]
struct Stats {
    time: u64,
    #[serde(flatten)]
    totals: StatsTotals,
}

#[derive(Deserialize, Serialize)]
struct StatsTotals {
    total_size: u64,
    total_file_count: u64,
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Health {
    repository: Option<Check>,
    attempt: Option<Check>,
    #[serde(default, rename = "snapshotChecks", alias = "snapshots")]
    snapshot_checks: BTreeMap<String, Check>,
    stats: Option<Stats>,
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn path(id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("Invalid repository ID.".into());
    }
    Ok(scheduler::root()?.join("health").join(format!("{id}.json")))
}

pub(crate) fn read(id: &str) -> Result<Health, String> {
    match fs::read(path(id)?) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Health::default()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn run(
    request: &restic::Request,
    args: Vec<String>,
    mut run: impl FnMut(&restic::Request, Vec<String>) -> Result<restic::Output, String>,
) -> Result<restic::Output, String> {
    let mut auxiliary = |operation: &str| {
        let mut request = request.clone();
        request.operation = operation.into();
        let output = run(&request, restic::arguments(&request).ok()?).ok()?;
        if output.code != 0 {
            return None;
        }
        serde_json::from_str::<Value>(&output.stdout).ok()
    };
    let id = auxiliary("repository_config").and_then(|config| {
        config["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .map(str::to_owned)
    });
    // Capture the inventory before checking so a concurrent new snapshot stays unverified.
    let covered = if request.operation == "check" && id.is_some() {
        auxiliary("probe")
            .and_then(|snapshots| {
                snapshots.as_array().map(|entries| {
                    entries
                        .iter()
                        .filter_map(|entry| entry["id"].as_str())
                        .filter(|id| valid_id(id))
                        .map(str::to_owned)
                        .collect()
                })
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut output = run(request, args)?;
    output.repository_id = id.clone();
    if request.operation == "stats" && output.code == 0 {
        let id = id.ok_or("Could not identify the repository to save its statistics.")?;
        let totals = serde_json::Deserializer::from_str(&output.stdout)
            .into_iter::<Value>()
            .filter_map(Result::ok)
            .find_map(|event| serde_json::from_value(event).ok())
            .ok_or("Could not read repository statistics.")?;
        let mut health = read(&id)?;
        health.stats = Some(Stats {
            time: scheduler::now(),
            totals,
        });
        write(&id, &health)
            .map_err(|error| format!("Could not save repository statistics: {error}"))?;
    } else if let Some(id) = id
        && matches!(
            request.operation.as_str(),
            "check" | "check_snapshot" | "verify_snapshot_data"
        )
        && let Err(error) = record(&id, request, &output, &covered)
    {
        output
            .stderr
            .push_str(&format!("\nCould not save health results: {error}\n"));
    }
    Ok(output)
}

fn record(
    id: &str,
    request: &restic::Request,
    output: &restic::Output,
    covered: &[String],
) -> Result<(), String> {
    let mut health = read(id)?;
    apply_check(&mut health, request, output, covered, scheduler::now());
    write(id, &health)
}

fn write(id: &str, health: &Health) -> Result<(), String> {
    let file = path(id)?;
    scheduler::private_directory(file.parent().expect("Health file has a parent"))?;
    scheduler::write_json(&file, health)
}

fn apply_check(
    health: &mut Health,
    request: &restic::Request,
    output: &restic::Output,
    covered: &[String],
    time: u64,
) {
    let events: Vec<Value> = output
        .stdout
        .lines()
        .chain(output.stderr.lines())
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let status = if output.code == 0 {
        if request.read_data {
            Status::DataVerified
        } else {
            Status::StructureVerified
        }
    } else if output.code == 1
        && events.iter().any(|event| {
            (event["message_type"] == "summary"
                && event["num_errors"].as_u64().is_some_and(|count| count > 0))
                || (event["message_type"] == "exit_error"
                    && event["message"] == "Fatal: repository contains errors")
        })
    {
        Status::IssuesFound
    } else {
        Status::CheckIncomplete
    };
    let check = Check { status, time };
    if request.operation == "check" {
        health.attempt = Some(check);
        if status != Status::CheckIncomplete {
            health.repository = Some(check);
        }
        if output.code == 0 {
            for id in covered {
                let previous = health.snapshot_checks.entry(id.clone()).or_insert(check);
                if status == Status::DataVerified || previous.status != Status::DataVerified {
                    *previous = check;
                }
            }
        }
    }
    if matches!(
        request.operation.as_str(),
        "check_snapshot" | "verify_snapshot_data"
    ) && (output.code == 0
        || (status == Status::IssuesFound
            && events.iter().any(|event| {
                event["message_type"] == "error"
                    && event["message"].as_str().is_some_and(|message| {
                        message.starts_with("error for tree ")
                            || message
                                .strip_prefix("pack ")
                                .and_then(|line| line.split_once(" contains "))
                                .is_some_and(|(id, _)| valid_id(id))
                    })
            })))
    {
        let previous = health
            .snapshot_checks
            .entry(request.snapshot.clone())
            .or_insert(check);
        if status != Status::StructureVerified || previous.status != Status::DataVerified {
            *previous = check;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repository_checks_verify_covered_snapshots_and_keep_results_after_cancellation() {
        let mut request: restic::Request = serde_json::from_value(serde_json::json!({
            "repository": "/unused", "password": "test", "passwordFile": "", "operation": "check",
            "readData": true
        }))
        .unwrap();
        let mut output = restic::Output {
            stdout: String::new(),
            stderr: String::new(),
            code: 0,
            interrupted_maintenance: None,
            repository_id: None,
        };
        let mut health = Health::default();
        let existing = "a".repeat(64);
        let newer = "b".repeat(64);
        apply_check(
            &mut health,
            &request,
            &output,
            std::slice::from_ref(&existing),
            1,
        );
        assert!(health.repository.unwrap().status == Status::DataVerified);
        assert!(health.snapshot_checks[&existing].status == Status::DataVerified);
        assert!(!health.snapshot_checks.contains_key(&newer));

        output.code = 130;
        apply_check(
            &mut health,
            &request,
            &output,
            &[existing.clone(), newer.clone()],
            2,
        );
        assert!(health.attempt.unwrap().status == Status::CheckIncomplete);
        assert_eq!(health.repository.unwrap().time, 1);

        assert!(!health.snapshot_checks.contains_key(&newer));

        request.read_data = false;
        output.code = 0;
        apply_check(
            &mut health,
            &request,
            &output,
            &[existing.clone(), newer.clone()],
            3,
        );
        assert!(health.snapshot_checks[&existing].status == Status::DataVerified);
        assert!(health.snapshot_checks[&newer].status == Status::StructureVerified);

        request.operation = "check_snapshot".into();
        request.snapshot = newer.clone();
        assert!(
            restic::arguments(&request)
                .unwrap()
                .ends_with(&["check".into(), newer.clone()])
        );
        apply_check(&mut health, &request, &output, &[], 4);
        assert!(health.snapshot_checks[&newer].status == Status::StructureVerified);
        request.read_data = true;
        assert!(restic::arguments(&request).unwrap().ends_with(&[
            "check".into(),
            "--read-data".into(),
            newer.clone()
        ]));
        output.code = 0;
        apply_check(&mut health, &request, &output, &[], 5);
        assert_eq!(health.repository.unwrap().time, 3);
        assert!(health.snapshot_checks[&request.snapshot].status == Status::DataVerified);
    }
}
