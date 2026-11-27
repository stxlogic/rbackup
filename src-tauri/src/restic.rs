use serde::{Deserialize, Serialize};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

pub static SIGNAL_CANCELLED: AtomicBool = AtomicBool::new(false);

static CANCELLATION: Mutex<Option<(Arc<AtomicBool>, bool)>> = Mutex::new(None);

/// Request cancellation of the current app-owned operation, including lock cleanup.
/// Does not signal unrelated restic processes or operations from earlier app instances.
pub fn cancel(search_only: bool) -> Result<bool, String> {
    let state = CANCELLATION.lock().map_err(|e| e.to_string())?;
    if let Some((cancelled, is_search)) = state.as_ref()
        && (!search_only || *is_search)
    {
        cancelled.store(true, Ordering::SeqCst);
        return Ok(true);
    }
    Ok(false)
}
use std::{
    path::Path,
    process::{Command, Stdio},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Maintenance {
    pub keep_last: u32,
    pub keep_daily: u32,
    pub keep_weekly: u32,
    pub keep_monthly: u32,
    pub read_data: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
/// Deserialize the frontend command payload using camelCase field names. repository, password, passwordFile, and operation are required; other fields default to empty strings, empty arrays, false, or zero. See the operation table for conditional requirements.
pub struct Request {
    pub repository: String,
    pub password: String,
    pub password_file: String,
    #[serde(default)]
    pub no_password: bool,
    #[serde(default)]
    pub managed_password: bool,
    pub operation: String,
    #[serde(default)]
    pub maintenance: Option<Maintenance>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub snapshot: String,
    /// Absolute snapshot directory to browse; empty means the snapshot root.
    #[serde(default)]
    pub directory: String,
    #[serde(default)]
    pub search_pattern: String,
    #[serde(default)]
    pub literal_search: bool,
    #[serde(default)]
    pub match_full_path: bool,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub include: String,
    /// A literal snapshot file or folder, rather than a glob pattern.
    #[serde(default)]
    pub restore_path: String,
    #[serde(default)]
    pub restore_paths: Vec<String>,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub read_data: bool,
    #[serde(default)]
    pub keep_last: u32,
    #[serde(default)]
    pub keep_daily: u32,
    #[serde(default)]
    pub keep_weekly: u32,
    #[serde(default)]
    pub keep_monthly: u32,
    #[serde(default)]
    pub confirmation: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
/// Captured stdout and stderr as UTF-8 strings, replacing invalid bytes, plus the process exit code. A missing exit code is represented by -1. A nonzero exit is returned as output rather than a Rust error.
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted_maintenance: Option<String>,
}

/// Validate a snapshot identifier as 8 through 64 ASCII hexadecimal characters. Return a user-facing error for invalid identifiers.
fn snapshot(value: &str) -> Result<(), String> {
    if (8..=64).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("Select a valid snapshot first.".into())
    }
}

/// Validate an allowlisted operation and construct separate restic arguments without a shell. Returns a user-facing error for unsupported operations or invalid credentials, paths, snapshot IDs, retention values, or confirmations. Performs filesystem checks for backup and restore paths.
pub fn arguments(r: &Request) -> Result<Vec<String>, String> {
    if r.operation == "version" {
        return Ok(vec!["version".into()]);
    }
    if r.repository.trim().is_empty() {
        return Err("Repository location is required.".into());
    }
    let has_credential = !r.password.is_empty() || !r.password_file.trim().is_empty();
    if r.no_password && has_credential {
        return Err("No-password mode cannot be combined with a repository password.".into());
    }
    if !r.no_password && !has_credential {
        return Err("Enter a password or password-file path.".into());
    }
    let mut a = vec!["--repo".into(), r.repository.clone(), "--json".into()];
    if r.no_password {
        a.push("--insecure-no-password".into());
    }
    if matches!(r.operation.as_str(), "probe" | "search_snapshot") {
        a.push("--no-lock".into());
    }
    if r.managed_password && r.password_file.is_empty() {
        return Err("The saved repository credential is missing.".into());
    }
    if !r.managed_password && !r.password_file.is_empty() {
        a.extend(["--password-file".into(), r.password_file.clone()]);
    }
    if r.repository.starts_with("sftp:") {
        // Transport authentication is separate from the restic encryption password.
        // Keep these options in the shared builder so cleanup and scheduled jobs use them too.
        a.extend([
            "-o".into(),
            "sftp.args=-oBatchMode=yes -oStrictHostKeyChecking=yes -oNumberOfPasswordPrompts=0"
                .into(),
        ]);
    }
    let command = match r.operation.as_str() {
        "forget_snapshot" => "forget",
        "probe" => "snapshots",
        "search_snapshot" => "ls",
        operation => operation,
    };
    a.push(command.into());
    match r.operation.as_str() {
        "init" | "probe" | "snapshots" | "stats" | "unlock" => {}
        "backup" => {
            if r.paths.is_empty() {
                return Err("Add at least one source path.".into());
            }
            for path in &r.paths {
                if !Path::new(path).is_absolute() || !Path::new(path).exists() {
                    return Err(format!("Source must be an existing absolute path: {path}"));
                }
            }
            for exclude in &r.excludes {
                a.extend(["--exclude".into(), exclude.clone()]);
            }
            for tag in &r.tags {
                a.extend(["--tag".into(), tag.clone()]);
            }
            if r.dry_run {
                a.push("--dry-run".into());
            }
            a.push("--".into());
            a.extend(r.paths.clone());
        }
        "search_snapshot" => {
            snapshot(&r.snapshot)?;
            a.push(r.snapshot.clone());
        }
        "ls" => {
            snapshot(&r.snapshot)?;
            let directory = if r.directory.is_empty() {
                "/"
            } else {
                &r.directory
            };
            if !directory.starts_with('/')
                || directory.contains('\0')
                || directory.split('/').any(|part| part == "..")
            {
                return Err("Snapshot directory must be an absolute snapshot path without parent traversal.".into());
            }
            // An explicit directory limits ls to its immediate children; omit --recursive.
            a.extend([r.snapshot.clone(), directory.into()]);
        }
        "restore" => {
            snapshot(&r.snapshot)?;
            let p = Path::new(&r.target);
            if !p.is_absolute() {
                return Err("Restore destination must be an absolute path.".into());
            }
            if p.exists()
                && (!p.is_dir() || p.read_dir().map_err(|e| e.to_string())?.next().is_some())
            {
                return Err("Restore destination must be a new or empty directory.".into());
            }
            a.extend([
                r.snapshot.clone(),
                "--target".into(),
                r.target.clone(),
                "--verify".into(),
                "--overwrite".into(),
                "never".into(),
            ]);
            let mut selections = r.restore_paths.clone();
            if !r.restore_path.is_empty() {
                selections.push(r.restore_path.clone());
            }
            if !selections.is_empty() && !r.include.is_empty() {
                return Err(
                    "Choose literal restore selections or an include pattern, not both.".into(),
                );
            }
            for path in &selections {
                if !path.starts_with('/')
                    || path.contains('\0')
                    || path.split('/').any(|part| part == "..")
                {
                    return Err("Restore selection must be an absolute snapshot path without parent traversal.".into());
                }
            }
            // A selected folder includes descendants. Root means the whole snapshot.
            if !selections.iter().any(|path| path == "/") {
                selections.sort();
                selections.dedup();
                for path in selections {
                    let mut literal = String::new();
                    for ch in path.chars() {
                        if matches!(ch, '\\' | '*' | '?' | '[' | ']') {
                            literal.push('\\');
                        }
                        literal.push(ch);
                    }
                    a.extend(["--include".into(), literal]);
                }
            }
            if !r.include.is_empty() {
                a.extend(["--include".into(), r.include.clone()]);
            }
        }
        "check" => {
            if r.read_data {
                a.push("--read-data".into());
            }
        }
        "forget_snapshot" => {
            snapshot(&r.snapshot)?;
            if r.snapshot.len() != 64 || r.confirmation != "FORGET" {
                return Err("Select and confirm the exact snapshot to delete.".into());
            }
            if r.dry_run {
                a.push("--dry-run".into());
            }
            a.push(r.snapshot.clone());
        }
        "forget" => {
            if [r.keep_last, r.keep_daily, r.keep_weekly, r.keep_monthly]
                .iter()
                .all(|n| *n == 0)
            {
                return Err("Keep at least one snapshot interval.".into());
            }
            for (flag, n) in [
                ("--keep-last", r.keep_last),
                ("--keep-daily", r.keep_daily),
                ("--keep-weekly", r.keep_weekly),
                ("--keep-monthly", r.keep_monthly),
            ] {
                if n > 10000 {
                    return Err("Retention counts must be at most 10000.".into());
                }
                if n > 0 {
                    a.extend([flag.into(), n.to_string()]);
                }
            }
            if r.dry_run {
                a.push("--dry-run".into());
            } else if r.confirmation != "FORGET" {
                return Err("Type FORGET to remove snapshots.".into());
            }
        }
        "prune" => {
            if r.confirmation != "PRUNE" {
                return Err("Type PRUNE to reclaim unused data.".into());
            }
        }
        _ => return Err("Unsupported restic operation.".into()),
    }
    Ok(a)
}

/// Acquire a process-wide nonblocking job lock, validate arguments, and run restic from PATH with stdin closed. Remove inherited RESTIC_PASSWORD_COMMAND, RESTIC_PASSWORD_FILE, and RESTIC_PASSWORD; set the password from a managed credential or typed input as appropriate. Run stale-only unlock before existing-repository operations except probes and read-only directory listings, aborting if cleanup fails. Capture operation output until exit. Validation, lock, and process launch failures return string errors; nonzero process exits remain Output values.
pub fn execute(r: Request) -> Result<Output, String> {
    // Keep the IPC guard as well as the cross-process lock.
    static JOB: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = JOB
        .try_lock()
        .map_err(|_| "Another restic operation is running.".to_string())?;
    let cancelled = Arc::new(AtomicBool::new(false));
    *CANCELLATION.lock().map_err(|e| e.to_string())? =
        Some((cancelled.clone(), r.operation == "search_snapshot"));
    let result = (|| {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        let _process_lock =
            crate::coordination::acquire(&crate::scheduler::operation_lock()?, false, &cancelled)?;
        execute_cancellable(&r, &cancelled, |request, args| {
            run_command(request, args, &cancelled, Path::new("restic"))
        })
    })();
    *CANCELLATION.lock().map_err(|e| e.to_string())? = None;
    result
}

/// Filter JSON lines from a full snapshot listing and bound the response sent to the UI.
fn search_matches(
    listing: &str,
    pattern: &regex::Regex,
    match_full_path: bool,
    cancelled: &AtomicBool,
) -> Result<Option<String>, String> {
    const LIMIT: usize = 500;
    let mut matches = Vec::new();
    let mut truncated = false;
    for line in listing.lines().filter(|line| !line.trim().is_empty()) {
        if cancelled.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let entry: serde_json::Value = serde_json::from_str(line)
            .map_err(|error| format!("Could not read snapshot listing: {error}"))?;
        if entry["struct_type"] != "node" {
            continue;
        }
        let path = entry["path"]
            .as_str()
            .ok_or("Snapshot entry is missing its path.")?;
        let name = path.rsplit('/').next().unwrap_or(path);
        if pattern.is_match(if match_full_path { path } else { name }) {
            if matches.len() == LIMIT {
                truncated = true;
                break;
            }
            matches.push(entry);
        }
    }
    Ok(Some(
        serde_json::json!({ "matches": matches, "truncated": truncated }).to_string(),
    ))
}

/// Validate before modifying the repository, then remove only locks restic considers stale.
/// Skip cleanup for initialization, version queries, probes and read-only directory listings; abort if cleanup fails.
pub(crate) fn execute_with(
    r: &Request,
    run: impl FnMut(&Request, Vec<String>) -> Result<Output, String>,
) -> Result<Output, String> {
    execute_cancellable(r, &AtomicBool::new(false), run)
}

fn execute_cancellable(
    r: &Request,
    cancelled: &AtomicBool,
    mut run: impl FnMut(&Request, Vec<String>) -> Result<Output, String>,
) -> Result<Output, String> {
    let args = arguments(r)?;
    if r.operation == "search_snapshot" {
        if r.search_pattern.is_empty() || r.search_pattern.len() > 4096 {
            return Err("Enter a search pattern of at most 4096 bytes.".into());
        }
        let expression = if r.literal_search {
            regex::escape(&r.search_pattern)
        } else {
            r.search_pattern.clone()
        };
        let pattern = regex::RegexBuilder::new(&expression)
            .case_insensitive(r.literal_search)
            .build()
            .map_err(|error| format!("Invalid regular expression: {error}"))?;
        let mut result = run(r, args)?;
        if result.code == 0 {
            match search_matches(&result.stdout, &pattern, r.match_full_path, cancelled)? {
                Some(matches) => result.stdout = matches,
                None => {
                    result.stdout.clear();
                    result.code = 130;
                }
            }
        }
        return Ok(result);
    }
    let mut maintenance = Vec::new();
    if r.operation == "backup"
        && !r.dry_run
        && let Some(policy) = &r.maintenance
    {
        for operation in ["check", "forget", "prune"] {
            let mut step = r.clone();
            step.operation = operation.into();
            step.maintenance = None;
            step.read_data = policy.read_data;
            step.keep_last = policy.keep_last;
            step.keep_daily = policy.keep_daily;
            step.keep_weekly = policy.keep_weekly;
            step.keep_monthly = policy.keep_monthly;
            step.confirmation = if operation == "forget" {
                "FORGET"
            } else {
                "PRUNE"
            }
            .into();
            arguments(&step)?; // Validate the complete policy before creating a snapshot.
            maintenance.push(step);
        }
    }
    if !matches!(
        r.operation.as_str(),
        "init" | "version" | "unlock" | "ls" | "probe"
    ) {
        let mut cleanup = r.clone();
        cleanup.operation = "unlock".into();
        let unlocked = run(&cleanup, arguments(&cleanup)?)?;
        if unlocked.code == 130 || (r.operation == "snapshots" && unlocked.code == 10) {
            return Ok(unlocked);
        }
        if unlocked.code != 0 {
            return Err(format!(
                "Could not remove stale repository locks (exit {}). Operation cancelled.\n{}\n{}",
                unlocked.code, unlocked.stdout, unlocked.stderr
            ));
        }
    }
    let mut result = run(r, args)?;
    for step in maintenance {
        if result.code != 0 {
            break;
        }
        let next = match run(&step, arguments(&step)?) {
            Ok(output) => output,
            Err(error) => Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: error,
                code: 1,
            },
        };
        result.stdout.push_str(&format!(
            "\nAutomatic maintenance: {}\n{}",
            step.operation, next.stdout
        ));
        result.stderr.push_str(&next.stderr);
        result.code = next.code;
        if next.code != 0 {
            result.interrupted_maintenance = Some(step.operation.clone());
            result.stderr.push_str(&format!("\nBackup completed; automatic {} failed or was cancelled. Remaining maintenance skipped.\n", step.operation));
        }
    }
    Ok(result)
}

/// Run one restic process with the request credentials and capture its output.
pub(crate) fn run_command(
    r: &Request,
    args: Vec<String>,
    cancelled: &AtomicBool,
    executable: &Path,
) -> Result<Output, String> {
    let command = command(r, &args, executable)?;
    let mut result = capture_command(command, cancelled, r.operation == "search_snapshot")?;
    if !r.password_file.is_empty() {
        if result.code != 0 {
            result.stdout = crate::password_file::redact_path(&result.stdout, &r.password_file);
        }
        result.stderr = crate::password_file::redact_path(&result.stderr, &r.password_file);
    }
    if r.no_password
        && result.code != 0
        && result
            .stderr
            .contains("unknown flag: --insecure-no-password")
    {
        result.stderr.push_str(
            "\nUpgrade Restic to a version that supports repositories without a password.\n",
        );
    }
    if r.repository.starts_with("sftp:") && result.code != 0 && result.code != 130 {
        let error = result.stderr.to_ascii_lowercase();
        if [
            "permission denied",
            "host key verification failed",
            "read_passphrase",
            "no supported authentication",
            "unable to authenticate",
        ]
        .iter()
        .any(|message| error.contains(message))
        {
            result.stderr.push_str("\nSFTP requires non-interactive SSH authentication and a verified host key. Configure an SSH key or agent and verify the server in your SSH known_hosts file outside the app. The repository password/password file only unlocks restic encryption; it does not sign in to the SSH server. No password, key-passphrase, or host-trust prompt is opened by the app.\n");
        }
    }
    Ok(result)
}

// Finder launches apps without the PATH additions from shell startup files.
#[cfg(any(target_os = "macos", all(test, unix)))]
pub(crate) fn macos_command_path(inherited: Option<&std::ffi::OsStr>) -> std::ffi::OsString {
    let inherited = inherited.into_iter().flat_map(std::env::split_paths);
    std::env::join_paths(
        inherited.chain(
            ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
                .into_iter()
                .map(std::path::PathBuf::from),
        ),
    )
    .expect("PATH entries contain no path separators")
}

/// Build app-owned restic processes with identical credential and SSH handling.
pub(crate) fn command(r: &Request, args: &[String], executable: &Path) -> Result<Command, String> {
    let mut command = Command::new(executable);
    command.args(args).stdin(Stdio::null());
    #[cfg(target_os = "macos")]
    command.env(
        "PATH",
        macos_command_path(std::env::var_os("PATH").as_deref()),
    );
    // Do not accidentally run a password command inherited from the launching shell.
    command
        .env_remove("RESTIC_PASSWORD_COMMAND")
        .env_remove("RESTIC_PASSWORD_FILE")
        .env_remove("RESTIC_PASSWORD");
    if r.managed_password {
        // Restic trims whitespace from --password-file, but not RESTIC_PASSWORD.
        let password = std::fs::read_to_string(&r.password_file)
            .map_err(|error| format!("Could not read saved repository credential: {error}"))?;
        command.env("RESTIC_PASSWORD", password);
    } else if !r.no_password && r.password_file.is_empty() {
        command.env("RESTIC_PASSWORD", &r.password);
    }
    if r.repository.starts_with("sftp:") {
        command.env("SSH_ASKPASS_REQUIRE", "never");
    }
    Ok(command)
}

/// Drain both output pipes while polling for cancellation. Terminate read-only search
/// immediately. On Unix, give other operations ten seconds to release their locks.
fn capture_command(
    mut command: Command,
    cancelled: &AtomicBool,
    read_only_search: bool,
) -> Result<Output, String> {
    use std::{
        io::Read,
        thread,
        time::{Duration, Instant},
    };
    if cancelled.load(Ordering::SeqCst) || SIGNAL_CANCELLED.load(Ordering::SeqCst) {
        return Ok(Output {
            interrupted_maintenance: None,
            stdout: String::new(),
            stderr: "Operation cancelled.".into(),
            code: 130,
        });
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Restic is a console executable, but all interaction belongs in the desktop UI.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    if read_only_search {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start restic (check that it is on PATH): {e}"))?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let err = thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).map(|_| bytes)
    });
    let mut interrupted = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out.join();
                let _ = err.join();
                return Err(format!("Could not wait for restic: {error}"));
            }
        }
        if cancelled.load(Ordering::SeqCst) || SIGNAL_CANCELLED.load(Ordering::SeqCst) {
            if interrupted.is_none() {
                #[cfg(unix)]
                // SAFETY: child is still owned and unreaped, so its PID cannot be reused.
                unsafe {
                    let pid = child.id() as libc::pid_t;
                    if read_only_search {
                        libc::kill(-pid, libc::SIGKILL);
                    } else {
                        libc::kill(pid, libc::SIGINT);
                    }
                }
                #[cfg(not(unix))]
                let _ = child.kill();
                interrupted = Some(Instant::now());
            } else if read_only_search
                || interrupted.is_some_and(|time| time.elapsed() >= Duration::from_secs(10))
            {
                let _ = child.kill();
            }
        }
        thread::sleep(Duration::from_millis(100));
    };
    let stdout = out
        .join()
        .map_err(|_| "Output reader failed.")?
        .map_err(|e| e.to_string())?;
    let stderr = err
        .join()
        .map_err(|_| "Error reader failed.")?
        .map_err(|e| e.to_string())?;
    Ok(Output {
        interrupted_maintenance: None,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        code: if interrupted.is_some() {
            130
        } else {
            status.code().unwrap_or(-1)
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn macos_command_path_preserves_inherited_precedence() {
        let path = macos_command_path(Some(std::ffi::OsStr::new("/custom/bin:/usr/bin")));
        assert_eq!(
            path,
            "/custom/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        );
        assert_eq!(
            macos_command_path(None),
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        );
    }

    fn request(repository: &Path, operation: &str) -> Request {
        serde_json::from_value(serde_json::json!({
            "repository": repository.to_str().unwrap(), "password": "test-only-password",
            "passwordFile": "", "operation": operation
        }))
        .unwrap()
    }
    fn success(r: Request) -> Output {
        let output = execute(r).unwrap();
        assert_eq!(output.code, 0, "{}\n{}", output.stdout, output.stderr);
        output
    }
    #[cfg(unix)]
    #[test]
    fn searches_snapshot_by_name_or_path_without_unlocking() {
        let mut r = request(Path::new("/unused"), "search_snapshot");
        r.snapshot = "abcdef12".into();
        r.search_pattern = "^report".into();
        let listing = r#"{"struct_type":"snapshot"}
{"struct_type":"node","path":"/docs/report.pdf"}
{"struct_type":"node","path":"/reports/notes.txt"}
{"struct_type":"node","type":"dir","path":"/archive/Project [2026]"}"#;
        let run = |request: &Request| {
            execute_with(request, |step, args| {
                assert_eq!(step.operation, "search_snapshot");
                assert!(args.ends_with(&["ls".into(), "abcdef12".into()]));
                assert!(args.iter().any(|arg| arg == "--no-lock"));
                Ok(Output {
                    stdout: listing.into(),
                    stderr: String::new(),
                    code: 0,
                    interrupted_maintenance: None,
                })
            })
        };
        let names: serde_json::Value = serde_json::from_str(&run(&r).unwrap().stdout).unwrap();
        assert_eq!(names["matches"][0]["path"], "/docs/report.pdf");
        assert_eq!(names["matches"].as_array().unwrap().len(), 1);

        r.match_full_path = true;
        r.search_pattern = "^/reports/".into();
        let paths: serde_json::Value = serde_json::from_str(&run(&r).unwrap().stdout).unwrap();
        assert_eq!(paths["matches"][0]["path"], "/reports/notes.txt");

        r.literal_search = true;
        r.match_full_path = false;
        r.search_pattern = "project [".into();
        let folders: serde_json::Value = serde_json::from_str(&run(&r).unwrap().stdout).unwrap();
        assert_eq!(folders["matches"][0]["path"], "/archive/Project [2026]");

        r.literal_search = false;
        r.search_pattern = "[".into();
        let error = execute_with(&r, |_, _| panic!("invalid regex started Restic"))
            .err()
            .unwrap();
        assert!(error.starts_with("Invalid regular expression"));
    }

    #[test]
    fn cancelled_snapshot_search_discards_the_listing() {
        let mut r = request(Path::new("/unused"), "search_snapshot");
        r.snapshot = "abcdef12".into();
        r.search_pattern = "report".into();
        let cancelled = AtomicBool::new(false);
        let result = execute_cancellable(&r, &cancelled, |_, _| {
            cancelled.store(true, Ordering::SeqCst);
            Ok(Output {
                stdout: r#"{"struct_type":"node","path":"/report.pdf"}"#.into(),
                stderr: String::new(),
                code: 0,
                interrupted_maintenance: None,
            })
        })
        .unwrap();
        assert_eq!(result.code, 130);
        assert!(result.stdout.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn cancelling_read_only_search_reaps_its_process_group() {
        use std::{
            thread,
            time::{Duration, Instant},
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        let trigger = cancelled.clone();
        let started = Instant::now();
        let worker = thread::spawn(move || {
            let mut command = Command::new("sh");
            command.args(["-c", "trap '' INT; sleep 30 & wait"]);
            capture_command(command, &trigger, true).unwrap()
        });
        thread::sleep(Duration::from_millis(200));
        cancelled.store(true, Ordering::SeqCst);
        assert_eq!(worker.join().unwrap().code, 130);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn cancels_and_reaps_a_running_process() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let trigger = cancelled.clone();
        let thread = std::thread::spawn(move || {
            let mut command = Command::new("sh");
            command.args(["-c", "echo started; exec sleep 30"]);
            capture_command(command, &trigger, false).unwrap()
        });
        std::thread::sleep(std::time::Duration::from_millis(300));
        cancelled.store(true, Ordering::SeqCst);
        let result = thread.join().unwrap();
        assert_eq!(result.code, 130);
        assert!(result.stdout.contains("started"));
        let result = capture_command(Command::new("true"), &AtomicBool::new(false), false).unwrap();
        assert_eq!(result.code, 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn manual_operations_observe_the_cross_process_lock() {
        if std::env::var_os("TBM_MANUAL_LOCK_CHILD").is_some() {
            let r = request(Path::new("/unused"), "version");
            let error = execute(r)
                .err()
                .expect("manual work must not overlap a headless job");
            assert!(error.contains("scheduled backup is running"), "{error}");
            return;
        }
        let home = std::env::temp_dir().join(format!(
            "manual-lock-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let directory = home.join(".local/share/tauri-backup-manager");
        std::fs::create_dir_all(&directory).unwrap();
        let lock = crate::coordination::acquire(
            &directory.join("operation.lock"),
            false,
            &AtomicBool::new(false),
        )
        .unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "restic::tests::manual_operations_observe_the_cross_process_lock",
                "--nocapture",
            ])
            .env("TBM_MANUAL_LOCK_CHILD", "1")
            .env("HOME", &home)
            .output()
            .unwrap();
        drop(lock);
        std::fs::remove_dir_all(home).unwrap();
        assert!(
            child.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
    }

    #[test]
    fn listing_defaults_to_root_and_validates_directory_filters() {
        let mut r = request(Path::new("/tmp/test"), "ls");
        r.snapshot = "12345678".into();
        let args = arguments(&r).unwrap();
        assert_eq!(&args[args.len() - 2..], &["12345678", "/"]);
        r.directory = "/home/test folder".into();
        let args = arguments(&r).unwrap();
        assert_eq!(args.last().unwrap(), "/home/test folder");
        assert!(!args.iter().any(|arg| arg == "--recursive"));
        for directory in ["relative", "/home/../etc", "/bad\0path"] {
            r.directory = directory.into();
            assert!(arguments(&r).is_err());
        }
    }

    #[test]
    #[ignore = "requires restic on PATH; creates only a disposable temporary repository"]
    fn real_restic_directory_browsing() {
        let base = std::env::temp_dir().join(format!(
            "directory-browser-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = base.join("source");
        let nested = source.join("nested");
        let repository = base.join("repository");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(source.join("visible.txt"), "visible").unwrap();
        std::fs::write(nested.join("deep.txt"), "only on opening nested").unwrap();
        success(request(&repository, "init"));
        let mut backup = request(&repository, "backup");
        backup.paths = vec![source.to_str().unwrap().into()];
        success(backup);
        let snapshots = success(request(&repository, "snapshots"));
        let snapshots: Vec<serde_json::Value> = serde_json::from_str(&snapshots.stdout).unwrap();
        let mut ls = request(&repository, "ls");
        ls.snapshot = snapshots[0]["id"].as_str().unwrap().into();
        let root = success(ls.clone());
        assert!(!root.stdout.contains("visible.txt"));
        ls.directory = source.to_str().unwrap().into();
        let listing = success(ls.clone());
        assert!(listing.stdout.contains("visible.txt"));
        assert!(listing.stdout.contains("nested"));
        assert!(
            !listing.stdout.contains("deep.txt"),
            "must not traverse descendants"
        );
        ls.directory = nested.to_str().unwrap().into();
        let listing = success(ls);
        assert!(listing.stdout.contains("deep.txt"));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn browsing_skips_unlock_and_restore_selection_is_literal() {
        let mut r = request(Path::new("/tmp/repo"), "ls");
        r.snapshot = "12345678".into();
        let mut calls = Vec::new();
        execute_with(&r, |step, _| {
            calls.push(step.operation.clone());
            Ok(Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: String::new(),
                code: 0,
            })
        })
        .unwrap();
        assert_eq!(calls, ["ls"]);
        r.operation = "restore".into();
        r.target = "/tmp/rbackup-new-destination".into();
        r.restore_path = "/folder/report[1]*?.txt".into();
        let args = arguments(&r).unwrap();
        assert_eq!(args.last().unwrap(), r"/folder/report\[1\]\*\?.txt");
        for path in ["relative", "/folder/../file", "/bad\0path"] {
            r.restore_path = path.into();
            assert!(arguments(&r).is_err());
        }
    }

    #[test]
    fn multi_restore_uses_literal_includes_and_root_means_all() {
        let mut r = request(Path::new("/tmp/repo"), "restore");
        r.snapshot = "12345678".into();
        r.target = "/tmp/rbackup-new-destination".into();
        r.restore_paths = vec!["/documents/a[1].txt".into(), "/photos".into()];
        let args = arguments(&r).unwrap();
        assert_eq!(args.iter().filter(|arg| *arg == "--include").count(), 2);
        assert!(args.contains(&r"/documents/a\[1\].txt".into()));
        r.restore_paths.push("/".into());
        assert!(!arguments(&r).unwrap().iter().any(|arg| arg == "--include"));
        r.restore_paths.push("/../outside".into());
        assert!(arguments(&r).is_err());
    }

    #[test]
    #[ignore = "requires restic on PATH; creates only a disposable temporary repository"]
    fn real_restic_literal_file_and_folder_restore() {
        let base = std::env::temp_dir().join(format!(
            "selective-restore-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = base.join("source");
        let folder = source.join("folder[1]");
        let repository = base.join("repository");
        std::fs::create_dir_all(&folder).unwrap();
        let selected = source.join("report[1]*?.txt");
        let sibling = source.join("report1-any.txt");
        std::fs::write(&selected, "exact file").unwrap();
        std::fs::write(&sibling, "must not restore").unwrap();
        std::fs::write(folder.join("nested.txt"), "nested data").unwrap();
        success(request(&repository, "init"));
        let mut backup = request(&repository, "backup");
        backup.paths = vec![source.to_str().unwrap().into()];
        success(backup);
        let snapshots: serde_json::Value =
            serde_json::from_str(&success(request(&repository, "snapshots")).stdout).unwrap();
        let mut restore = request(&repository, "restore");
        restore.snapshot = snapshots[0]["id"].as_str().unwrap().into();
        let file_target = base.join("file-restore");
        restore.target = file_target.to_str().unwrap().into();
        restore.restore_path = selected.to_str().unwrap().into();
        success(restore.clone());
        assert_eq!(
            std::fs::read_to_string(file_target.join(selected.strip_prefix("/").unwrap())).unwrap(),
            "exact file"
        );
        assert!(
            !file_target
                .join(sibling.strip_prefix("/").unwrap())
                .exists()
        );
        assert!(!file_target.join(folder.strip_prefix("/").unwrap()).exists());
        let folder_target = base.join("folder-restore");
        restore.target = folder_target.to_str().unwrap().into();
        restore.restore_path = folder.to_str().unwrap().into();
        success(restore);
        assert_eq!(
            std::fs::read_to_string(
                folder_target
                    .join(folder.strip_prefix("/").unwrap())
                    .join("nested.txt")
            )
            .unwrap(),
            "nested data"
        );
        assert!(
            !folder_target
                .join(selected.strip_prefix("/").unwrap())
                .exists()
        );
        let multi_target = base.join("multi-restore");
        let mut multi = request(&repository, "restore");
        multi.snapshot = snapshots[0]["id"].as_str().unwrap().into();
        multi.target = multi_target.to_str().unwrap().into();
        multi.restore_paths = vec![
            selected.to_str().unwrap().into(),
            folder.to_str().unwrap().into(),
        ];
        success(multi);
        assert_eq!(
            std::fs::read_to_string(multi_target.join(selected.strip_prefix("/").unwrap()))
                .unwrap(),
            "exact file"
        );
        assert_eq!(
            std::fs::read_to_string(
                multi_target
                    .join(folder.strip_prefix("/").unwrap())
                    .join("nested.txt")
            )
            .unwrap(),
            "nested data"
        );
        assert!(
            !multi_target
                .join(sibling.strip_prefix("/").unwrap())
                .exists()
        );
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[ignore = "requires restic on PATH; uses only a disposable temporary repository"]
    fn real_restic_restore_selected_paths_from_snapshot() {
        let base = std::env::temp_dir().join(format!(
            "restore-process-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = base.join("source");
        let folder = source.join("photos");
        let repository = base.join("repository");
        std::fs::create_dir_all(&folder).unwrap();
        let bytes = [0, 255, 10, 42, 128];
        std::fs::write(source.join("selected[1].bin"), bytes).unwrap();
        std::fs::write(folder.join("nested.txt"), "selected folder contents").unwrap();
        std::fs::write(source.join("unchecked.txt"), "leave this out").unwrap();
        success(request(&repository, "init"));
        let mut backup = request(&repository, "backup");
        backup.paths = vec![source.to_string_lossy().into_owned()];
        success(backup);
        let snapshots: serde_json::Value =
            serde_json::from_str(&success(request(&repository, "snapshots")).stdout).unwrap();
        // Delete originals so the test proves recovery from the snapshot itself.
        std::fs::remove_dir_all(&source).unwrap();
        let destination = base.join("recovered");
        // Deserialize the same camelCase multi-selection payload sent by the tree UI.
        let mut restore: Request = serde_json::from_value(serde_json::json!({
            "repository": repository, "password": "test-only-password", "passwordFile": "",
            "operation": "restore", "snapshot": snapshots[0]["id"], "target": destination,
            "restorePaths": [source.join("selected[1].bin"), folder]
        }))
        .unwrap();
        success(restore.clone());
        let restored_source = destination.join(source.strip_prefix("/").unwrap());
        assert_eq!(
            std::fs::read(restored_source.join("selected[1].bin")).unwrap(),
            bytes
        );
        assert_eq!(
            std::fs::read_to_string(restored_source.join("photos/nested.txt")).unwrap(),
            "selected folder contents"
        );
        assert!(!restored_source.join("unchecked.txt").exists());
        // A second restore must refuse a nonempty target and preserve user edits.
        std::fs::write(restored_source.join("selected[1].bin"), "user edit").unwrap();
        assert!(
            execute(restore.clone())
                .err()
                .expect("nonempty destination must be rejected")
                .contains("new or empty directory")
        );
        assert_eq!(
            std::fs::read_to_string(restored_source.join("selected[1].bin")).unwrap(),
            "user edit"
        );
        // Checking the root restores everything, including the previously unchecked file.
        let all = base.join("entire-snapshot");
        restore.target = all.to_string_lossy().into_owned();
        restore.restore_paths = vec!["/".into()];
        success(restore);
        assert_eq!(
            std::fs::read_to_string(
                all.join(source.strip_prefix("/").unwrap())
                    .join("unchecked.txt")
            )
            .unwrap(),
            "leave this out"
        );
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn rejects_unsafe_requests() {
        let mut r = request(Path::new("/tmp/test"), "repair");
        assert!(arguments(&r).is_err());
        r.operation = "forget".into();
        r.keep_last = 1;
        assert!(arguments(&r).is_err());
        r.dry_run = true;
        assert!(arguments(&r).unwrap().contains(&"--dry-run".into()));
        r.operation = "ls".into();
        r.snapshot = "--help".into();
        assert!(arguments(&r).is_err());
        r.operation = "backup".into();
        r.paths = vec!["relative/path".into()];
        assert!(arguments(&r).is_err());
        r.operation = "prune".into();
        assert!(arguments(&r).is_err());
        r.operation = "forget".into();
        r.keep_last = u32::MAX;
        assert!(arguments(&r).is_err());
    }
    #[test]
    fn snapshot_deletion_requires_confirmation_and_a_full_id() {
        let mut r = request(Path::new("/tmp/test"), "forget_snapshot");
        r.snapshot = "01234567".repeat(8);
        assert!(arguments(&r).is_err());
        r.confirmation = "FORGET".into();
        r.keep_last = 5;
        let args = arguments(&r).unwrap();
        assert_eq!(&args[3..], ["forget", &r.snapshot]);
        r.snapshot.truncate(8);
        assert!(arguments(&r).is_err());
    }

    #[test]
    fn sftp_authentication_is_noninteractive_for_every_operation() {
        for repository in ["sftp:user@host:/backup", "sftp://user@host:2222//backup"] {
            let mut r = request(Path::new("/unused"), "snapshots");
            r.repository = repository.into();
            r.paths = vec![std::env::temp_dir().to_str().unwrap().into()];
            r.keep_last = 3;
            for operation in [
                "init",
                "snapshots",
                "unlock",
                "backup",
                "check",
                "forget",
                "prune",
            ] {
                r.operation = operation.into();
                r.confirmation = if operation == "forget" {
                    "FORGET"
                } else {
                    "PRUNE"
                }
                .into();
                let args = arguments(&r).unwrap();
                assert!(args.windows(2).any(|pair| pair == ["--repo", repository]));
                assert!(args.windows(2).any(|pair| pair == ["-o", "sftp.args=-oBatchMode=yes -oStrictHostKeyChecking=yes -oNumberOfPasswordPrompts=0"]));
                assert!(!args.iter().any(|arg| arg.contains(&r.password)));
                assert!(
                    !args
                        .iter()
                        .any(|arg| arg.contains("StrictHostKeyChecking=no"))
                );
            }
            r.operation = "snapshots".into();
            let mut operations = Vec::new();
            execute_with(&r, |step, args| {
                assert!(args.iter().any(|arg| arg.contains("BatchMode=yes")));
                operations.push(step.operation.clone());
                Ok(Output {
                    interrupted_maintenance: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    code: 0,
                })
            })
            .unwrap();
            assert_eq!(operations, ["unlock", "snapshots"]);
        }
        for repository in [
            "/backup",
            "s3:https://host/bucket",
            "rclone:remote:backup",
            "rest:https://host/backup",
        ] {
            let mut r = request(Path::new("/unused"), "snapshots");
            r.repository = repository.into();
            assert!(
                !arguments(&r)
                    .unwrap()
                    .iter()
                    .any(|arg| arg.starts_with("sftp.args="))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn sftp_failure_reports_ssh_setup_separately_from_repository_password() {
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!(
            "sftp-diagnostic-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&directory).unwrap();
        let executable = directory.join("fake-restic");
        std::fs::write(&executable, "#!/bin/sh\ntest \"$SSH_ASKPASS_REQUIRE\" = never || exit 99\necho 'Permission denied (publickey).' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut r = request(Path::new("/unused"), "snapshots");
        r.repository = "sftp:user@host:/backup".into();
        let output = run_command(
            &r,
            arguments(&r).unwrap(),
            &AtomicBool::new(false),
            &executable,
        )
        .unwrap();
        assert_eq!(output.code, 1);
        assert!(output.stderr.contains("Permission denied"));
        assert!(
            output
                .stderr
                .contains("repository password/password file only unlocks restic encryption")
        );
        assert!(!output.stderr.contains(&r.password));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn automatic_maintenance_orders_steps_and_stops_on_failure() {
        let mut r = request(Path::new("/tmp/repository"), "backup");
        r.paths = vec![std::env::temp_dir().to_str().unwrap().into()];
        r.maintenance = Some(Maintenance {
            keep_last: 3,
            keep_daily: 7,
            keep_weekly: 4,
            keep_monthly: 6,
            read_data: true,
        });
        for (failed, code, expected) in [
            ("", 0, vec!["unlock", "backup", "check", "forget", "prune"]),
            ("backup", 3, vec!["unlock", "backup"]),
            ("backup", 130, vec!["unlock", "backup"]),
            ("check", 1, vec!["unlock", "backup", "check"]),
            ("check", 3, vec!["unlock", "backup", "check"]),
            ("forget", 1, vec!["unlock", "backup", "check", "forget"]),
            ("check", 130, vec!["unlock", "backup", "check"]),
        ] {
            let mut calls = Vec::new();
            let result = execute_with(&r, |step, args| {
                calls.push(step.operation.clone());
                if step.operation == "check" {
                    assert!(args.contains(&"--read-data".into()));
                }
                if step.operation == "forget" {
                    assert!(args.windows(2).any(|pair| pair == ["--keep-last", "3"]));
                    assert!(!args.contains(&"--dry-run".into()));
                }
                Ok(Output {
                    interrupted_maintenance: None,
                    stdout: step.operation.clone(),
                    stderr: String::new(),
                    code: if step.operation == failed { code } else { 0 },
                })
            })
            .unwrap();
            assert_eq!(calls, expected);
            assert_eq!(result.code, code);
            assert_eq!(
                result.interrupted_maintenance.as_deref(),
                matches!(failed, "check" | "forget" | "prune").then_some(failed)
            );
        }
        r.dry_run = true;
        let mut calls = Vec::new();
        execute_with(&r, |step, _| {
            calls.push(step.operation.clone());
            Ok(Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: String::new(),
                code: 0,
            })
        })
        .unwrap();
        assert_eq!(calls, ["unlock", "backup"]);
        r.dry_run = false;
        let policy = r.maintenance.as_mut().unwrap();
        policy.keep_last = 0;
        policy.keep_daily = 0;
        policy.keep_weekly = 0;
        policy.keep_monthly = 0;
        assert!(
            execute_with(&r, |_, _| panic!(
                "invalid retention must fail before backup"
            ))
            .is_err()
        );
        r.maintenance = None;
        let mut calls = Vec::new();
        execute_with(&r, |step, _| {
            calls.push(step.operation.clone());
            Ok(Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: String::new(),
                code: 0,
            })
        })
        .unwrap();
        assert_eq!(calls, ["unlock", "backup"]);
    }

    #[test]
    fn stale_lock_cleanup_precedes_operations_and_stops_on_failure() {
        let mut r = request(Path::new("/tmp/test"), "snapshots");
        for operation in ["snapshots", "init", "version", "unlock"] {
            r.operation = operation.into();
            let mut calls = Vec::new();
            let result = execute_with(&r, |request, args| {
                assert!(!args.iter().any(|a| a == "--remove-all" || a == "--no-lock"));
                assert_eq!(request.password, r.password);
                assert_eq!(request.repository, r.repository);
                calls.push(request.operation.clone());
                Ok(Output {
                    interrupted_maintenance: None,
                    stdout: "[]".into(),
                    stderr: String::new(),
                    code: 0,
                })
            })
            .unwrap();
            assert_eq!(
                result.stdout, "[]",
                "cleanup must not contaminate JSON output"
            );
            let expected = if operation == "snapshots" {
                vec!["unlock", "snapshots"]
            } else {
                vec![operation]
            };
            assert_eq!(calls, expected);
        }
        r.operation = "snapshots".into();
        r.password_file = "/tmp/password".into();
        let mut calls = 0;
        let failure = execute_with(&r, |request, args| {
            calls += 1;
            assert_eq!(request.operation, "unlock");
            assert!(
                args.windows(2)
                    .any(|pair| pair == ["--password-file", "/tmp/password"])
            );
            Ok(Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: "access denied".into(),
                code: 1,
            })
        })
        .err()
        .unwrap();
        assert_eq!(calls, 1);
        assert!(failure.contains("access denied"));
        let missing = execute_with(&r, |request, _| {
            assert_eq!(request.operation, "unlock");
            Ok(Output {
                interrupted_maintenance: None,
                stdout: String::new(),
                stderr: "repository does not exist".into(),
                code: 10,
            })
        })
        .unwrap();
        assert_eq!(missing.code, 10);

        r.operation = "prune".into();
        assert!(execute_with(&r, |_, _| panic!("invalid requests must not run cleanup")).is_err());
    }

    #[test]
    fn repository_probe_does_not_unlock_and_preserves_errors() {
        let mut probe = request(Path::new("/unused"), "probe");
        probe.password.clear();
        probe.no_password = true;
        for code in [0, 1, 10, 12, 130] {
            let mut calls = 0;
            let result = execute_with(&probe, |step, args| {
                calls += 1;
                assert_eq!(step.operation, "probe");
                assert_eq!(args.last().unwrap(), "snapshots");
                assert!(args.iter().any(|arg| arg == "--no-lock"));
                assert!(args.iter().any(|arg| arg == "--insecure-no-password"));
                Ok(Output {
                    interrupted_maintenance: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    code,
                })
            })
            .unwrap();
            assert_eq!(calls, 1);
            assert_eq!(result.code, code);
        }
        probe.password = "must not be ignored".into();
        assert!(arguments(&probe).is_err());
    }

    #[test]
    #[ignore = "requires restic with --insecure-no-password on PATH"]
    fn real_restic_probe_and_init_with_and_without_password() {
        let base = std::env::temp_dir().join(format!(
            "restic-passwordless-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&base).unwrap();
        let repository = base.join("repository");
        let mut probe = request(&repository, "probe");
        probe.password.clear();
        probe.no_password = true;
        let cancelled = AtomicBool::new(false);
        let run = |request: &Request| {
            execute_with(request, |step, mut args| {
                args.insert(0, "--no-cache".into());
                run_command(step, args, &cancelled, Path::new("restic"))
            })
            .unwrap()
        };
        assert_eq!(run(&probe).code, 10);
        assert!(!repository.exists());

        let mut init = probe.clone();
        init.operation = "init".into();
        let initialized = run(&init);
        assert_eq!(initialized.code, 0, "{}", initialized.stderr);
        let connected = run(&probe);
        assert_eq!(connected.code, 0, "{}", connected.stderr);
        assert_eq!(connected.stdout.trim(), "[]");
        let protected = base.join("protected");
        let password_file = base.join("credential");
        crate::password_file::create(password_file.to_str().unwrap(), "  exact password  ")
            .unwrap();
        let mut saved = request(&protected, "init");
        saved.password.clear();
        saved.password_file = password_file.to_str().unwrap().into();
        saved.managed_password = true;
        let initialized = run(&saved);
        assert_eq!(initialized.code, 0, "{}", initialized.stderr);
        saved.operation = "probe".into();
        assert_eq!(run(&saved).code, 0);
        let mut typed = request(&protected, "probe");
        assert_eq!(run(&typed).code, 12);
        typed.password = "  exact password  ".into();
        assert_eq!(run(&typed).code, 0);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[ignore = "requires restic on PATH; uses a disposable repository"]
    fn real_restic_search_finds_nested_paths() {
        let base = std::env::temp_dir().join(format!("rbackup-search-test-{}", std::process::id()));
        let repository = base.join("repository");
        let source = base.join("source/nested");
        std::fs::create_dir_all(&source).unwrap();
        let report = source.join("report[1].pdf");
        std::fs::write(&report, "fixture").unwrap();
        let cancelled = AtomicBool::new(false);
        let run = |request: &Request| {
            let result = execute_with(request, |step, mut args| {
                args.insert(0, "--no-cache".into());
                run_command(step, args, &cancelled, Path::new("restic"))
            })
            .unwrap();
            assert_eq!(result.code, 0, "{}", result.stderr);
            result.stdout
        };
        run(&request(&repository, "init"));
        let mut backup = request(&repository, "backup");
        backup.paths = vec![base.join("source").to_str().unwrap().into()];
        run(&backup);
        let snapshots: serde_json::Value =
            serde_json::from_str(&run(&request(&repository, "probe"))).unwrap();
        let mut search = request(&repository, "search_snapshot");
        search.snapshot = snapshots[0]["id"].as_str().unwrap().into();
        search.search_pattern = r"^report\[1\]\.pdf$".into();
        let result: serde_json::Value = serde_json::from_str(&run(&search)).unwrap();
        assert_eq!(result["matches"][0]["path"], report.to_str().unwrap());
        assert_eq!(result["truncated"], false);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[ignore = "requires restic on PATH; creates only disposable temporary data"]
    fn real_restic_lifecycle() {
        let base = std::env::temp_dir().join(format!(
            "restic-manager-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = base.join("source");
        let repository = base.join("repository");
        let target = base.join("restore");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("important.txt"), "recovery round trip\n").unwrap();
        std::fs::write(source.join("excluded.tmp"), "not backed up").unwrap();
        success(request(&repository, "init"));
        let mut backup = request(&repository, "backup");
        backup.paths = vec![source.to_str().unwrap().into()];
        backup.excludes = vec!["*.tmp".into()];
        backup.tags = vec!["test".into()];
        backup.dry_run = true;
        success(backup.clone());
        let empty = success(request(&repository, "snapshots"));
        assert!(
            serde_json::from_str::<Vec<serde_json::Value>>(&empty.stdout)
                .unwrap()
                .is_empty()
        );
        backup.dry_run = false;
        success(backup);
        let output = success(request(&repository, "snapshots"));
        let snapshots: Vec<serde_json::Value> = serde_json::from_str(&output.stdout).unwrap();
        assert_eq!(snapshots.len(), 1);
        let id = snapshots[0]["id"].as_str().unwrap();
        let mut ls = request(&repository, "ls");
        ls.snapshot = id.into();
        ls.directory = source.to_str().unwrap().into();
        let files = success(ls);
        assert!(files.stdout.contains("important.txt"));
        assert!(!files.stdout.contains("excluded.tmp"));
        let mut restore = request(&repository, "restore");
        restore.snapshot = id.into();
        restore.target = target.to_str().unwrap().into();
        success(restore.clone());
        let restored = target
            .join(source.strip_prefix("/").unwrap())
            .join("important.txt");
        assert_eq!(
            std::fs::read_to_string(restored).unwrap(),
            "recovery round trip\n"
        );
        assert!(
            arguments(&restore).is_err(),
            "must refuse nonempty restore target"
        );
        // A second snapshot makes retention exercise actual deletion, not just a no-op.
        std::fs::write(source.join("important.txt"), "second revision\n").unwrap();
        let mut second = request(&repository, "backup");
        second.paths = vec![source.to_str().unwrap().into()];
        success(second.clone());

        let mut deletion = request(&repository, "forget_snapshot");
        deletion.snapshot = id.into();
        deletion.confirmation = "FORGET".into();
        success(deletion);
        let remaining = success(request(&repository, "snapshots"));
        let remaining: Vec<serde_json::Value> = serde_json::from_str(&remaining.stdout).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_ne!(remaining[0]["id"].as_str().unwrap(), id);

        success(second);
        success(request(&repository, "stats"));
        let mut check = request(&repository, "check");
        check.read_data = true;
        success(check);
        let mut retention = request(&repository, "forget");
        retention.keep_last = 1;
        retention.dry_run = true;
        success(retention.clone());
        retention.dry_run = false;
        retention.confirmation = "FORGET".into();
        success(retention);
        let remaining = success(request(&repository, "snapshots"));
        assert_eq!(
            serde_json::from_str::<Vec<serde_json::Value>>(&remaining.stdout)
                .unwrap()
                .len(),
            1
        );
        let password_file = base.join("password");
        std::fs::write(&password_file, "test-only-password\n").unwrap();
        let mut file_auth = request(&repository, "snapshots");
        file_auth.password = "ignored-when-file-is-present".into();
        file_auth.password_file = password_file.to_str().unwrap().into();
        success(file_auth);
        let mut prune = request(&repository, "prune");
        prune.confirmation = "PRUNE".into();
        success(prune);
        let mut wrong = request(&repository, "snapshots");
        wrong.password = "wrong".into();
        assert!(execute(wrong).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }
}
