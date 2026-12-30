//! Native desktop scheduling and a shared headless backup runner. Configuration never contains passwords.
use crate::{backup_history, coordination, restic};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(target_os = "linux")]
use std::process::Command;
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{cancel, status};
#[cfg(target_os = "macos")]
use macos::{notify_failure, remove_locked, save_locked, stop, write_output};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{cancel, status};
#[cfg(windows)]
use windows::{notify_failure, remove_locked, save_locked, stop, write_output};

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub repository: String,
    pub password_file: String,
    #[serde(default)]
    pub no_password: bool,
    #[serde(default)]
    pub managed_password: bool,
    #[serde(default)]
    pub read_only: bool,
    pub sources: String,
    pub excludes: String,
    pub tags: String,
    #[serde(default)]
    pub maintenance: Option<restic::Maintenance>,
}

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Schedule {
    pub enabled: bool,
    pub frequency: String,
    pub time: String,
    pub weekdays: Vec<u8>,
}
impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            frequency: "daily".into(),
            time: "03:00".into(),
            weekdays: vec![0],
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    profile: JobIdentity,
    schedule: Schedule,
    restic_path: PathBuf,
    #[serde(default)]
    calendar_since: Option<u64>,
}

// Legacy jobs contain a full profile here. Keep only the identity used for
// schedule history. Backup inputs always come from the current catalog.
#[derive(Clone, Deserialize, Serialize)]
struct JobIdentity {
    id: String,
    // Linux development schedules can launch the installed executable.
    #[serde(default = "tauri::is_dev")]
    dev: bool,
    repository: String,
}

impl From<&Profile> for JobIdentity {
    fn from(profile: &Profile) -> Self {
        Self {
            id: profile.id.clone(),
            dev: tauri::is_dev(),
            repository: profile.repository.clone(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_started: Option<u64>,
    pub started: u64,
    #[serde(default)]
    pub last_success: Option<u64>,
    pub finished: Option<u64>,
    pub code: Option<i32>,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub available: bool,
    pub reason: String,
    pub schedule: Schedule,
    pub active: bool,
    pub service_error: String,
    pub next_run: String,
    pub last_run: Option<RunState>,
    pub logs: String,
}

/// Reject path traversal and unit-name syntax in profile identifiers.
pub(crate) fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid repository profile ID.".into());
    }
    Ok(())
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[cfg(unix)]
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("Cannot locate the user's home directory.".into())
}
pub(crate) fn root() -> Result<PathBuf, String> {
    #[cfg(unix)]
    return Ok(home()?.join(".local/share/tauri-backup-manager"));
    #[cfg(windows)]
    return std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .map(|path| path.join("tauri-backup-manager"))
        .ok_or("Cannot locate the user's local app data directory.".into());
}
fn directory() -> Result<PathBuf, String> {
    Ok(root()?.join("schedules"))
}
#[cfg(target_os = "linux")]
fn unit_directory() -> Result<PathBuf, String> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(home()?.join(".config"));
    Ok(config.join("systemd/user"))
}
#[cfg(target_os = "linux")]
fn stem(id: &str) -> String {
    format!("tauri-backup-manager-{id}")
}
fn job_path(id: &str) -> Result<PathBuf, String> {
    validate_id(id)?;
    Ok(directory()?.join(format!("{id}.json")))
}
fn state_path(id: &str) -> Result<PathBuf, String> {
    validate_id(id)?;
    Ok(directory()?.join(format!("{id}.status.json")))
}

pub(crate) fn read_state(id: &str) -> Result<Option<RunState>, String> {
    match fs::read(state_path(id)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Create private app-owned directories, refusing symlinks for the leaf directory.
pub(crate) fn private_directory(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|e| e.to_string())?;
    if !fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .is_dir()
    {
        return Err("App data directory must not be a symlink.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Atomically replace private metadata; interrupted writes leave the previous file intact.
fn atomic_write(path: &Path, contents: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(contents)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&temporary, path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}
pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    atomic_write(
        path,
        &serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?,
    )
}
fn read_job(id: &str) -> Result<Option<Job>, String> {
    match fs::read(job_path(id)?) {
        Ok(data) => serde_json::from_slice(&data)
            .map(Some)
            .map_err(|e| format!("Invalid schedule configuration: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn installed_schedule(id: &str) -> Result<Option<Schedule>, String> {
    Ok(read_job(id)?.map(|job| job.schedule))
}

fn calendar_since(previous: Option<&Job>, profile: &Profile, schedule: &Schedule) -> Option<u64> {
    schedule.enabled.then(|| {
        previous
            .filter(|job| {
                job.schedule == *schedule
                    && job.profile.repository.trim() == profile.repository.trim()
            })
            .and_then(|job| job.calendar_since)
            .unwrap_or_else(now)
    })
}

pub(crate) fn history_calendar(
    id: &str,
    repository: &str,
) -> Result<Option<serde_json::Value>, String> {
    fn matches(job: &Job, repository: &str) -> bool {
        job.schedule.enabled && job.profile.repository.trim() == repository.trim()
    }
    let Some(mut job) = read_job(id)?.filter(|job| matches(job, repository)) else {
        return Ok(None);
    };
    if job.calendar_since.is_none() {
        let _lock = management_lock()?;
        let Some(current) = read_job(id)?.filter(|job| matches(job, repository)) else {
            return Ok(None);
        };
        job = current;
        if job.calendar_since.is_none() {
            job.calendar_since = Some(now());
            write_json(&job_path(id)?, &job)?;
        }
    }
    Ok(Some(
        serde_json::json!({"schedule": job.schedule, "since": job.calendar_since}),
    ))
}

/// All app restic processes coordinate through this stable lock file.
pub fn operation_lock() -> Result<PathBuf, String> {
    let root = root()?;
    private_directory(&root)?;
    Ok(root.join("operation.lock"))
}
fn management_lock() -> Result<fs::File, String> {
    private_directory(&directory()?)?;
    coordination::acquire(
        &directory()?.join("management.lock"),
        false,
        &AtomicBool::new(false),
    )
}

#[cfg(target_os = "linux")]
fn tool(program: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(program)
        .args(args)
        .env("LC_ALL", "C")
        .output()
        .map_err(|e| format!("Could not run {program}: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "{program} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().into())
}
#[cfg(target_os = "linux")]
fn systemctl(args: &[&str]) -> Result<String, String> {
    let mut arguments = vec!["--user"];
    arguments.extend_from_slice(args);
    tool("systemctl", &arguments)
}
#[cfg(target_os = "linux")]
fn available() -> Result<(), String> {
    systemctl(&["show-environment"]).map(|_| ())
}

const WEEKDAYS: [&str; 7] = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];

pub(crate) fn schedule_days(schedule: &Schedule) -> Result<Vec<&'static str>, String> {
    let bytes = schedule.time.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || ![bytes[0], bytes[1], bytes[3], bytes[4]]
            .iter()
            .all(u8::is_ascii_digit)
    {
        return Err("Choose a valid time (HH:MM).".into());
    }
    let hour: u8 = schedule.time[..2].parse().map_err(|_| "Invalid hour.")?;
    let minute: u8 = schedule.time[3..].parse().map_err(|_| "Invalid minute.")?;
    if hour > 23 || minute > 59 {
        return Err("Choose a valid local time.".into());
    }
    match schedule.frequency.as_str() {
        "daily" => Ok(Vec::new()),
        "weekly" if schedule.weekdays.is_empty() || schedule.weekdays.iter().any(|d| *d > 6) => {
            Err("Choose at least one valid weekday.".into())
        }
        "weekly" => Ok(WEEKDAYS
            .iter()
            .enumerate()
            .filter(|(index, _)| schedule.weekdays.contains(&(*index as u8)))
            .map(|(_, name)| *name)
            .collect()),
        _ => Err("Schedule frequency must be daily or weekly.".into()),
    }
}

#[cfg(target_os = "linux")]
fn calendar(schedule: &Schedule) -> Result<String, String> {
    let days = schedule_days(schedule)?;
    let time = &schedule.time;
    if days.is_empty() {
        return Ok(format!("*-*-* {time}:00"));
    }
    let days = days
        .iter()
        .map(|day| &day[..3])
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!("{days} *-*-* {time}:00"))
}
fn split(value: &str) -> Vec<String> {
    value
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}
fn request(profile: &Profile) -> Result<restic::Request, String> {
    serde_json::from_value(serde_json::json!({"repository": profile.repository, "password":"", "passwordFile":profile.password_file, "noPassword":profile.no_password, "managedPassword":profile.managed_password, "readOnly":profile.read_only,
        "operation":"backup", "paths":split(&profile.sources), "excludes":split(&profile.excludes), "tags":split(&profile.tags), "maintenance":profile.maintenance})).map_err(|e| e.to_string())
}
fn validate_backup(profile: &Profile) -> Result<(), String> {
    validate_id(&profile.id)?;
    if !profile.no_password {
        let password = Path::new(&profile.password_file);
        if !password.is_absolute() || !password.is_file() {
            return Err("Test the repository connection before enabling scheduled backups.".into());
        }
        fs::File::open(password)
            .map_err(|e| format!("Cannot read saved repository credential: {e}"))?;
    }
    restic::arguments(&request(profile)?)?;
    if Path::new(&profile.repository).is_absolute()
        && !Path::new(&profile.repository).join("config").is_file()
    {
        return Err("Local repository is unavailable or not mounted (config is missing).".into());
    }
    Ok(())
}
fn executable(path: &Path) -> bool {
    path.is_absolute()
        && fs::metadata(path).is_ok_and(|metadata| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            }
            #[cfg(windows)]
            metadata.is_file()
        })
}
fn resolve_restic() -> Result<PathBuf, String> {
    let path = std::env::var_os("PATH");
    #[cfg(target_os = "macos")]
    let path = Some(restic::macos_command_path(path.as_deref()));
    std::env::split_paths(&path.unwrap_or_default())
        .map(|p| {
            p.join(if cfg!(windows) {
                "restic.exe"
            } else {
                "restic"
            })
        })
        .find(|p| executable(p))
        .and_then(|p| fs::canonicalize(p).ok())
        .ok_or("Cannot find an executable restic on PATH.".into())
}
fn app_executable() -> Result<PathBuf, String> {
    #[cfg(all(target_os = "linux", any(not(debug_assertions), test)))]
    let path = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .map(Ok)
        .unwrap_or_else(std::env::current_exe)
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "linux"))]
    let path = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(all(target_os = "linux", debug_assertions, not(test)))]
    let path = {
        let installed = PathBuf::from("/usr/bin/rbackup");
        if !executable(&installed) {
            return Err(
                "Install rbackup before enabling a schedule from a development build.".into(),
            );
        }
        installed
    };
    if !executable(&path) {
        return Err("The app executable must be an existing absolute executable path.".into());
    }
    Ok(path)
}
/// Quote systemd ExecStart words (including literal percent and dollar characters), not shell words.
#[cfg(target_os = "linux")]
fn quote(value: &str) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("Executable paths cannot contain control characters.".into());
    }
    Ok(format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
            .replace('$', "$$")
    ))
}
#[cfg(target_os = "linux")]
fn units(id: &str, schedule: &Schedule, executable: &Path) -> Result<(String, String), String> {
    validate_id(id)?;
    let executable = executable
        .to_str()
        .ok_or("Executable path is not valid UTF-8.")?;
    // Run independently of rbackup so even an EXEC failure reaches the desktop.
    let notify = r#"ExecStopPost=-:/bin/sh -c 'if [ "$SERVICE_RESULT" != success ] && [ "$EXIT_STATUS" != 130 ]; then /usr/bin/notify-send -a rbackup -u critical "Scheduled backup needs attention" "Backup or maintenance failed or was incomplete. Open rbackup Logs for details."; fi'"#;
    let service = format!(
        "[Unit]\nDescription=Restic scheduled backup ({id})\n\n[Service]\nType=oneshot\nExecStart={} --scheduled-backup {}\n{notify}\nTimeoutStartSec=infinity\nTimeoutStopSec=15s\nKillMode=mixed\nKillSignal=SIGINT\nUMask=0077\nStandardOutput=journal\nStandardError=journal\n",
        quote(executable)?,
        quote(id)?
    );
    let timer = format!(
        "[Unit]\nDescription=Restic backup schedule ({id})\n\n[Timer]\nOnCalendar={}\nPersistent=true\nAccuracySec=1s\nUnit={}.service\n\n[Install]\nWantedBy=timers.target\n",
        calendar(schedule)?,
        stem(id)
    );
    Ok((service, timer))
}

/// Restore all previous configuration files if applying a schedule fails.
fn transaction(
    paths: &[PathBuf],
    apply: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let previous = paths
        .iter()
        .map(|path| match fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        })
        .collect::<Result<Vec<_>, _>>()?;
    if let Err(error) = apply() {
        let mut failures = Vec::new();
        for (path, bytes) in paths.iter().zip(previous) {
            let result = match bytes {
                Some(data) => atomic_write(path, &data),
                None => remove_file(path),
            };
            if let Err(e) = result {
                failures.push(e);
            }
        }
        return Err(if failures.is_empty() {
            error
        } else {
            format!("{error}; rollback failed: {}", failures.join("; "))
        });
    }
    Ok(())
}
fn remove_file(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Install or replace a timer explicitly; failed installation restores the previous files.
pub fn save(profile: Profile, schedule: Schedule) -> Result<(), String> {
    let _lock = management_lock()?;
    save_locked(profile, schedule)
}
#[cfg(target_os = "linux")]
fn save_locked(profile: Profile, schedule: Schedule) -> Result<(), String> {
    validate_id(&profile.id)?;
    if schedule.enabled {
        calendar(&schedule)?;
    }
    let old = read_job(&profile.id)?;
    let id = &profile.id;
    let calendar_since = calendar_since(old.as_ref(), &profile, &schedule);
    if !schedule.enabled {
        if old.as_ref().is_some_and(|j| j.schedule.enabled)
            || unit_directory()?
                .join(format!("{}.timer", stem(id)))
                .exists()
        {
            available()?;
            stop(id)?;
        }
        let job = Job {
            calendar_since,
            profile: (&profile).into(),
            schedule,
            restic_path: old.map(|j| j.restic_path).unwrap_or_default(),
        };
        return write_json(&job_path(&job.profile.id)?, &job);
    }
    available()?;
    validate_backup(&profile)?;
    let expression = calendar(&schedule)?;
    tool("systemd-analyze", &["calendar", &expression])?;
    let (service, timer) = units(id, &schedule, &app_executable()?)?;
    let job = Job {
        calendar_since,
        profile: (&profile).into(),
        schedule,
        restic_path: resolve_restic()?,
    };
    let dir = unit_directory()?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let service_path = dir.join(format!("{}.service", stem(id)));
    let timer_path = dir.join(format!("{}.timer", stem(id)));
    let timer_name = format!("{}.timer", stem(id));
    let previously_enabled = systemctl(&["is-enabled", &timer_name]).is_ok();
    let result = transaction(
        &[job_path(id)?, service_path.clone(), timer_path.clone()],
        || {
            // Pause the timer during replacement; an already-running backup uses its loaded snapshot.
            if timer_path.exists() {
                systemctl(&["stop", &timer_name])?;
            }
            write_json(&job_path(id)?, &job)?;
            atomic_write(&service_path, service.as_bytes())?;
            atomic_write(&timer_path, timer.as_bytes())?;
            systemctl(&["daemon-reload"])?;
            systemctl(&["enable", "--now", &timer_name])?;
            Ok(())
        },
    );
    if let Err(error) = result {
        let recovery = (|| {
            systemctl(&["disable", "--now", &timer_name])?;
            systemctl(&["daemon-reload"])?;
            if previously_enabled {
                systemctl(&["enable", "--now", &timer_name])?;
            }
            Ok::<(), String>(())
        })();
        return Err(match recovery {
            Ok(()) => error,
            Err(e) => format!("{error}; could not restore timer state: {e}"),
        });
    }
    Ok(())
}
#[cfg(target_os = "linux")]
fn stop(id: &str) -> Result<(), String> {
    let timer = format!("{}.timer", stem(id));
    let service = format!("{}.service", stem(id));
    systemctl(&["disable", "--now", &timer])?;
    systemctl(&["stop", &service])?;
    Ok(())
}

/// Hold the scheduler lock while the configuration store stages the matching schedule.
/// Apply the job update only after both configuration files have been verified.
pub(crate) fn sync_with(
    profile: Profile,
    commit: impl FnOnce(&Schedule, &dyn Fn() -> Result<(), String>) -> Result<(), String>,
) -> Result<Option<String>, String> {
    let _lock = management_lock()?;
    let mut job =
        read_job(&profile.id)?.ok_or("The installed schedule changed. Reload and retry.")?;
    let invalid = if job.schedule.enabled {
        validate_backup(&profile).err()
    } else {
        None
    };
    if invalid.is_some() {
        job.schedule.enabled = false;
    }
    job.calendar_since = calendar_since(Some(&job), &profile, &job.schedule);
    job.profile = (&profile).into();
    commit(&job.schedule, &|| {
        if invalid.is_some() {
            stop(&job.profile.id)?;
        }
        write_json(&job_path(&job.profile.id)?, &job)
    })?;
    Ok(invalid
        .filter(|_| !profile.read_only)
        .map(|error| format!("Schedule disabled: {error}")))
}

#[cfg(test)]
fn sync(profile: Profile) -> Result<(), String> {
    if installed_schedule(&profile.id)?.is_none() {
        return Ok(());
    }
    match sync_with(profile, |_, apply| apply())? {
        Some(warning) => Err(warning),
        None => Ok(()),
    }
}

/// Disable and stop both units before removing configuration; never delete repository/password data.
pub fn remove(id: &str) -> Result<(), String> {
    validate_id(id)?;
    let _lock = management_lock()?;
    remove_locked(id)?;
    match fs::remove_dir_all(root()?.join("backup-history").join(id)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

#[cfg(target_os = "linux")]
fn remove_locked(id: &str) -> Result<(), String> {
    let dir = unit_directory()?;
    let service = dir.join(format!("{}.service", stem(id)));
    let timer = dir.join(format!("{}.timer", stem(id)));
    if !service.exists() && !timer.exists() && read_job(id)?.is_none() {
        return Ok(());
    }
    let had_units = service.exists() || timer.exists();
    if had_units {
        available()?;
        stop(id)?;
    }
    remove_file(&service)?;
    remove_file(&timer)?;
    if read_job(id)?.is_some() {
        remove_file(&job_path(id)?)?;
        remove_file(&state_path(id)?)?;
    }
    if had_units {
        systemctl(&["daemon-reload"])?;
    }
    Ok(())
}

/// Stop the scheduled service, including jobs waiting for the cross-process lock.
#[cfg(target_os = "linux")]
pub fn cancel(id: &str) -> Result<(), String> {
    validate_id(id)?;
    systemctl(&["stop", &format!("{}.service", stem(id))]).map(|_| ())
}

/// Read the latest result and check for failures before the runner could write one.
pub fn run_summary(id: &str) -> Result<serde_json::Value, String> {
    let mut last_run = read_state(id)?;
    let enabled = read_job(id)?.is_some_and(|job| job.schedule.enabled);
    let mut service_error = String::new();
    #[cfg(target_os = "linux")]
    if enabled {
        let service = format!("{}.service", stem(id));
        (_, service_error) = service_state(&service, true, &mut last_run);
        // Older runs stored a generic result. Recover details only from that attempt's journal.
        if let Some(run) = last_run.as_mut()
            && run.state == "incomplete"
            && run.message.starts_with(INCOMPLETE_BACKUP)
            && let Some(finished) = run.finished
            && let Ok(output) = tool(
                "journalctl",
                &[
                    "--user", "--unit", &service, "--no-pager", "--output=cat",
                    "--since", &format!("@{}", run.started),
                    "--until", &format!("@{}", finished.saturating_add(1)),
                    "--grep", r#""message_type"\s*:\s*"error""#,
                    "--lines=101",
                ],
            )
            && let Some(message) = skipped_paths(&output, output.lines().count() >= 101)
        {
            run.message = message;
        }
    }
    Ok(serde_json::json!({"enabled": enabled, "lastRun": last_run, "serviceError": service_error}))
}

#[cfg(target_os = "linux")]
fn service_state(
    service: &str,
    available: bool,
    last_run: &mut Option<RunState>,
) -> (bool, String) {
    let state = if available {
        systemctl(&["show", service, "--property=ActiveState", "--value"]).unwrap_or_default()
    } else {
        String::new()
    };
    let active = matches!(state.as_str(), "active" | "activating" | "deactivating");
    if matches!(state.as_str(), "inactive" | "failed")
        && let Some(run) = last_run
        && matches!(run.state.as_str(), "running" | "waiting")
    {
        run.state = "failed".into();
        run.message =
            "The scheduled service stopped before recording a result. Check the journal.".into();
    }
    let service_error = if state == "failed" {
        let exit_status = systemctl(&["show", service, "--property=ExecMainStatus", "--value"])
            .unwrap_or_default();
        let code = exit_status.parse::<i32>().ok();
        let attempt = systemctl(&[
            "show",
            service,
            "--property=ExecMainStartTimestamp",
            "--value",
        ])
        .unwrap_or_default();
        if last_run.as_ref().is_some_and(|run| {
            run.code == code && !matches!(run.state.as_str(), "waiting" | "running")
        }) {
            String::new()
        } else if code == Some(203) {
            format!(
                "Scheduled backup failed to start (systemd 203/EXEC). No snapshot was created. Check the rbackup executable path. {attempt}"
            )
        } else {
            format!(
                "The scheduled service failed to start or finish (systemd exit {exit_status}). {attempt} Review the journal. If the app executable moved, save the schedule again."
            )
        }
    } else {
        String::new()
    };
    (active, service_error)
}

/// Read systemd's actual timer/service state and bounded recent journal output.
#[cfg(target_os = "linux")]
pub fn status(id: &str) -> Result<Status, String> {
    validate_id(id)?;
    let job = read_job(id)?;
    let availability = available();
    let service = format!("{}.service", stem(id));
    let mut last_run = read_state(id)?;
    let (active, service_error) = service_state(&service, availability.is_ok(), &mut last_run);
    let next_run = if job.as_ref().is_some_and(|j| j.schedule.enabled) && availability.is_ok() {
        systemctl(&[
            "show",
            &format!("{}.timer", stem(id)),
            "--property=NextElapseUSecRealtime",
            "--value",
        ])
        .unwrap_or_default()
    } else {
        String::new()
    };
    let logs = if job.is_some() && availability.is_ok() {
        tool(
            "journalctl",
            &[
                "--user",
                "--unit",
                &service,
                "--lines=100",
                "--no-pager",
                "--output=short-iso",
            ],
        )
        .unwrap_or_else(|e| e)
    } else {
        String::new()
    };
    let logs: String = logs
        .chars()
        .rev()
        .take(64000)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    Ok(Status {
        available: availability.is_ok(),
        reason: availability.err().unwrap_or_default(),
        schedule: job.map(|j| j.schedule).unwrap_or_default(),
        active,
        service_error,
        next_run,
        last_run,
        logs,
    })
}

#[cfg(unix)]
extern "C" fn signal_cancel(_: libc::c_int) {
    restic::SIGNAL_CANCELLED.store(true, Ordering::SeqCst);
}
/// Register async-signal-safe cancellation before loading or waiting on scheduled work.
#[cfg(unix)]
fn install_signals() -> Result<(), String> {
    // SAFETY: handler only updates a lock-free atomic; sigaction structs are fully initialized.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = signal_cancel as *const () as usize;
        libc::sigemptyset(&mut action.sa_mask);
        for signal in [libc::SIGINT, libc::SIGTERM] {
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
        }
    }
    Ok(())
}

/// Run one saved backup without initializing Tauri or requiring a graphical session.
pub fn run(id: &str) -> i32 {
    let started = now();
    match run_job(id) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("Scheduled backup failed: {error}");
            if validate_id(id).is_ok() {
                if let Err(error) = backup_history::startup_failure(id, started) {
                    eprintln!("Could not save startup failure: {error}");
                }
                #[cfg(any(target_os = "macos", windows))]
                if let Err(error) = notify_failure() {
                    eprintln!("Could not show backup notification: {error}");
                }
            }
            1
        }
    }
}

const INCOMPLETE_BACKUP: &str = "Backup continued with unreadable files skipped. Review the scheduled-run output for the errors.";

fn skipped_paths(output: &str, truncated: bool) -> Option<String> {
    let mut paths = std::collections::HashSet::new();
    let mut example = None;
    for line in output.lines() {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if event["message_type"] != "error" {
            continue;
        }
        let Some(path) = event["item"].as_str().filter(|path| !path.is_empty()) else {
            continue;
        };
        if example.is_none() {
            let path: String = path.chars().take(400).collect();
            let reason = event["error"]["message"].as_str().unwrap_or("").trim();
            let reason: String = reason.chars().take(240).collect();
            example = Some(if reason.is_empty() {
                path
            } else if reason.contains(&path) {
                reason
            } else {
                format!("{path} — {reason}")
            });
        }
        paths.insert(path.to_owned());
    }
    let example = example?;
    Some(match paths.len() {
        1 if !truncated => format!("1 path skipped: {example}"),
        count => {
            if truncated {
                format!("At least {count} paths skipped, including {example}")
            } else {
                format!("{count} paths skipped, including {example}")
            }
        }
    })
}

fn restic_diagnostic(stderr: &str) -> Option<String> {
    stderr.lines().map(str::trim).find_map(|line| {
        let entry;
        let message = if line.starts_with('{') {
            entry = serde_json::from_str::<serde_json::Value>(line).ok()?;
            if !matches!(
                entry["message_type"].as_str(),
                Some("error" | "exit_error" | "warning")
            ) {
                return None;
            }
            entry["error"]["message"]
                .as_str()
                .or_else(|| entry["message"].as_str())?
                .trim()
        } else {
            line
        };
        (!message.is_empty()).then(|| message.chars().take(400).collect())
    })
}

fn run_job(id: &str) -> Result<i32, String> {
    validate_id(id)?;
    #[cfg(unix)]
    install_signals()?;
    #[cfg(windows)]
    let _watch = windows::watch_cancel(id)?;
    let job = read_job(id)?.ok_or("Scheduled backup configuration was not found.")?;
    if !job.schedule.enabled {
        eprintln!("Schedule is disabled.");
        return Ok(1);
    }
    if job.profile.id != id {
        return Err("Scheduled profile ID mismatch.".into());
    }
    let state_file = state_path(id)?;
    let mut state = RunState {
        state: "waiting".into(),
        step: None,
        step_started: None,
        started: now(),
        last_success: read_state(id).ok().flatten().and_then(|previous| {
            if previous.state == "success" {
                previous.finished
            } else {
                previous.last_success
            }
        }),
        finished: None,
        code: None,
        message: "Waiting for other app operations to finish.".into(),
    };
    let mut current_operation = String::new();
    let mut diagnostic = None;
    let mut repository = job.profile.repository;
    let mut backup_result = None;
    #[cfg(any(target_os = "macos", windows))]
    let mut saved_output = None;
    let result = (|| {
        write_json(&state_file, &state)?;
        #[cfg(target_os = "macos")]
        macos::clear_output(id)?;
        let _lock = coordination::acquire(&operation_lock()?, true, &restic::SIGNAL_CANCELLED)?;
        if restic::SIGNAL_CANCELLED.load(Ordering::SeqCst) {
            return Ok(130);
        }
        // Disable/remove can occur while this service waits. Never run a stale enabled snapshot.
        let current = read_job(id)?.ok_or("Schedule was removed.")?;
        if current.profile.id != id {
            return Err("Scheduled profile ID does not match its configuration.".into());
        }
        if !current.schedule.enabled {
            return Ok(130);
        }
        let Some(profile) = crate::config::scheduled_profile(id, current.profile.dev)? else {
            return Ok(130);
        };
        repository = profile.repository.clone();
        validate_backup(&profile)?;
        if !executable(&current.restic_path) {
            return Err("Saved restic executable is unavailable. Save the schedule again.".into());
        }
        state.state = "running".into();
        state.step = Some("prepare".into());
        state.step_started = Some(now());
        state.message = "Preparing backup.".into();
        write_json(&state_file, &state)?;
        println!("Scheduled backup started: {}", profile.name);
        let result = restic::execute_job(
            &request(&profile)?,
            &restic::SIGNAL_CANCELLED,
            |request, args| {
                if request.operation != "stats" {
                    current_operation = request.operation.clone();
                }
                state.step = Some(restic::backup_step(request).into());
                state.step_started = Some(now());
                if matches!(request.operation.as_str(), "check" | "forget" | "prune") {
                    state.message = format!(
                        "Backup completed; automatic {} in progress.",
                        current_operation
                    );
                    println!("{}", state.message);
                }
                if let Err(error) = write_json(&state_file, &state) {
                    eprintln!("Could not update scheduled backup progress: {error}");
                }
                let output = restic::run_command(
                    request,
                    args,
                    &restic::SIGNAL_CANCELLED,
                    &current.restic_path,
                )?;
                if output.code != 0 && request.operation != "stats" {
                    diagnostic = if output.code == 3 && request.operation == "backup" {
                        skipped_paths(&output.stderr, false)
                            .or_else(|| skipped_paths(&output.stdout, false))
                            .or_else(|| restic_diagnostic(&output.stderr))
                    } else {
                        restic_diagnostic(&output.stderr)
                    };
                }
                Ok(output)
            },
        )?;
        backup_result = Some((result.code, result.interrupted_maintenance.clone()));
        #[cfg(unix)]
        {
            eprint!("{}", result.stderr);
            // Captured progress arrives all at once and can exhaust the journal's rate limit.
            for line in result.stdout.lines() {
                if !line.starts_with(r#"{"message_type":"status""#) {
                    println!("{line}");
                }
            }
        }
        let code = result.code;
        #[cfg(any(target_os = "macos", windows))]
        {
            saved_output = Some(result);
        }
        Ok::<i32, String>(code)
    })();
    state.step = None;
    state.step_started = None;
    let code = if restic::SIGNAL_CANCELLED.load(Ordering::SeqCst) {
        130
    } else {
        result.as_ref().copied().unwrap_or(1)
    };

    state.code = Some(code);
    state.state = match code {
        0 => "success",
        3 if current_operation == "backup" => "incomplete",
        130 => "cancelled",
        _ => "failed",
    }
    .into();
    state.message = match result {
        Err(e) if code != 130 => e,
        _ if matches!(current_operation.as_str(), "check" | "forget" | "prune") && code != 0 => {
            format!(
                "Backup completed; automatic {} {}. Later maintenance steps skipped. Review the scheduled-run output.",
                current_operation,
                if code == 130 { "cancelled" } else { "failed" }
            )
        }
        _ => match code {
            0 if current_operation == "prune" => "Backup and automatic maintenance completed.",
            0 => "Backup completed.",
            3 if current_operation == "backup" => {
                "Some paths could not be backed up; restic did not identify them in its error records."
            }
            130 => "Backup cancelled; completed changes are not undone.",
            _ => "Backup failed. Review the scheduled-run output.",
        }
        .into(),
    };
    if !matches!(code, 0 | 130)
        && let Some(diagnostic) = diagnostic
    {
        if state.state == "incomplete" {
            state.message = diagnostic;
        } else {
            state.message.push(' ');
            state.message.push_str(&diagnostic);
        }
    }
    if state.message.len() > 2000 {
        state.message = state.message.chars().take(1000).collect();
    }
    let (backup_code, maintenance) = match &backup_result {
        Some((code, step)) => (Some(*code), step.as_deref()),
        None => ((code == 130).then_some(code), None),
    };
    let mut attempt =
        backup_history::Attempt::from_result(state.started, true, backup_code, maintenance);
    state.finished = Some(attempt.finished);
    if attempt.complete() {
        state.last_success = state.finished;
    }
    attempt.diagnose(&state.message);
    #[cfg(any(target_os = "macos", windows))]
    let alert = attempt.needs_alert();
    let mut warnings = Vec::new();
    if let Err(error) = backup_history::record(id, &repository, attempt) {
        warnings.push(format!("Could not save backup history: {error}"));
    }
    #[cfg(any(target_os = "macos", windows))]
    {
        if alert && let Err(error) = notify_failure() {
            warnings.push(format!("Could not show backup notification: {error}"));
        }
        if saved_output.is_some() || !warnings.is_empty() {
            let mut output = saved_output.unwrap_or_else(|| restic::Output {
                stdout: String::new(),
                stderr: state.message.clone(),
                code,
                interrupted_maintenance: None,
                repository_id: None,
            });
            for warning in &warnings {
                output.stderr.push('\n');
                output.stderr.push_str(warning);
            }
            if let Err(error) = write_output(id, &output) {
                warnings.push(format!("Could not save scheduled output: {error}"));
            }
        }
    }
    for warning in warnings {
        eprintln!("{warning}");
        state.message.push(' ');
        state.message.push_str(&warning);
    }
    if let Err(error) = write_json(&state_file, &state) {
        eprintln!("Could not save final scheduled status: {error}");
    }
    println!("{}", state.message);
    Ok(code)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn incomplete_backup_names_skipped_paths_without_counting_duplicates() {
        let file = r#"{"message_type":"error","item":"/home/me/report.txt","error":{"message":"permission denied"}}"#;
        assert_eq!(
            skipped_paths(&format!("{file}\n{file}"), false).as_deref(),
            Some("1 path skipped: /home/me/report.txt — permission denied")
        );
        let another = file.replace("report.txt", "notes.txt");
        assert_eq!(
            skipped_paths(&format!("{file}\n{another}"), false).as_deref(),
            Some("2 paths skipped, including /home/me/report.txt — permission denied")
        );
        assert_eq!(skipped_paths(r#"{"message_type":"exit_error"}"#, false), None);
    }

    #[test]
    fn scheduled_diagnostic_uses_one_restic_error_message() {
        let stderr = concat!(
            r#"{"message_type":"status","message":"progress"}"#,
            "\n",
            r#"{"message_type":"error","error":{"message":"permission denied"}}"#,
            "\n",
            "Fatal: read failed"
        );
        assert_eq!(restic_diagnostic(stderr).as_deref(), Some("permission denied"));
        assert_eq!(
            restic_diagnostic("\nFatal: read failed").as_deref(),
            Some("Fatal: read failed")
        );
        assert_eq!(restic_diagnostic("  "), None);
    }

    #[test]
    fn scheduled_backups_use_verified_passwordless_mode() {
        let sources = std::env::temp_dir().to_str().unwrap().to_owned();
        let profile: Profile = serde_json::from_value(serde_json::json!({
            "id": "test", "name": "Passwordless", "repository": "sftp:test:/backup",
            "passwordFile": "", "noPassword": true, "sources": sources, "excludes": "", "tags": ""
        }))
        .unwrap();
        validate_backup(&profile).unwrap();
        let args = restic::arguments(&request(&profile).unwrap()).unwrap();
        assert!(args.iter().any(|arg| arg == "--insecure-no-password"));
        assert!(!args.iter().any(|arg| arg == "--password-file"));
    }

    #[test]
    fn scheduled_backup_obeys_repository_read_only_setting() {
        let sources = std::env::temp_dir().to_str().unwrap().to_owned();
        let profile: Profile = serde_json::from_value(serde_json::json!({
            "id": "test", "name": "Read only", "repository": "sftp:test:/backup",
            "passwordFile": "", "noPassword": true, "readOnly": true,
            "sources": sources, "excludes": "", "tags": ""
        })).unwrap();
        assert!(request(&profile).unwrap().read_only);
        assert!(validate_backup(&profile).unwrap_err().contains("read-only mode"));
    }

    #[test]
    fn validates_calendar_and_quotes_unit_arguments() {
        let mut schedule = Schedule::default();
        assert_eq!(calendar(&schedule).unwrap(), "*-*-* 03:00:00");
        schedule.frequency = "weekly".into();
        schedule.weekdays = vec![6, 0, 0];
        assert_eq!(schedule_days(&schedule).unwrap(), ["Monday", "Sunday"]);
        assert_eq!(calendar(&schedule).unwrap(), "Mon,Sun *-*-* 03:00:00");
        schedule.weekdays.clear();
        assert!(calendar(&schedule).is_err());
        schedule.weekdays = vec![7];
        assert!(calendar(&schedule).is_err());
        schedule.frequency = "daily".into();
        for time in ["24:00", "03:60", "3:00", "💥:0", "03:00\n"] {
            schedule.time = time.into();
            assert!(calendar(&schedule).is_err());
        }
        for id in ["", "../bad", "bad.service", "bad\n", "%n"] {
            assert!(validate_id(id).is_err());
        }
        assert_eq!(
            quote("/my app/100%/$x/\"run\"").unwrap(),
            "\"/my app/100%%/$$x/\\\"run\\\"\""
        );
        assert!(quote("/tmp/new\nline").is_err());
        let (service, timer) =
            units("job_123", &Schedule::default(), Path::new("/usr/bin/true")).unwrap();
        assert!(timer.contains("Persistent=true"));
        assert_eq!(timer.matches("OnCalendar=").count(), 1);
        assert!(service.contains("TimeoutStartSec=infinity"));
        assert!(!service.contains("Restart="));
    }
    #[test]
    fn private_storage_rollback_and_credential_free_configuration() {
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!(
            "schedule-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        private_directory(&directory).unwrap();
        let path = directory.join("job.json");
        atomic_write(&path, b"previous").unwrap();
        let new = directory.join("new.timer");
        assert!(
            transaction(&[path.clone(), new.clone()], || {
                atomic_write(&path, b"replacement")?;
                atomic_write(&new, b"timer")?;
                Err("installation failed".into())
            })
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        assert!(!new.exists());
        assert_eq!(
            fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let profile: Profile = serde_json::from_value(serde_json::json!({"id":"test", "name":"test", "repository":"/backup", "passwordFile":"/private/password", "sources":" /one\n/two\n", "excludes":"*.tmp", "tags":"daily\nlocal", "password":"must-not-persist"})).unwrap();
        let request = request(&profile).unwrap();
        assert!(request.password.is_empty());
        assert!(!request.dry_run);
        assert_eq!(request.paths, ["/one", "/two"]);
        assert_eq!(request.excludes, ["*.tmp"]);
        assert_eq!(request.tags, ["daily", "local"]);
        let job = Job {
            profile: (&profile).into(),
            schedule: Schedule::default(),
            calendar_since: None,
            restic_path: "/usr/bin/restic".into(),
        };
        let json = serde_json::to_string(&job).unwrap();
        assert!(!json.contains("must-not-persist"));
        assert!(!json.contains("passwordFile"));
        assert!(!json.contains("\"password\":"));
        write_json(&path, &job).unwrap();
        let restored: Job = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(restored.schedule, Schedule::default());
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn management_lifecycle_and_failed_installation() {
        use std::os::unix::fs::PermissionsExt;
        if std::env::var_os("TBM_SCHEDULER_TEST_CHILD").is_some() {
            let home = home().unwrap();
            let profile = Profile {
                id: "management_test".into(),
                name: "test".into(),
                repository: home.join("repository").to_str().unwrap().into(),
                password_file: home.join("password").to_str().unwrap().into(),
                no_password: false,
                managed_password: false,
                read_only: false,
                sources: home.join("source").to_str().unwrap().into(),
                excludes: "*.tmp".into(),
                maintenance: None,
                tags: "nightly".into(),
            };
            let mut schedule = Schedule::default();
            save(profile.clone(), schedule.clone()).unwrap();
            assert!(!read_job(&profile.id).unwrap().unwrap().schedule.enabled);
            schedule.enabled = true;
            save(profile.clone(), schedule.clone()).unwrap();
            let saved = read_job(&profile.id).unwrap().unwrap();
            assert!(saved.schedule.enabled);
            assert!(saved.restic_path.is_absolute());
            assert!(home.join("enabled").exists());
            let mut edited = profile.clone();
            edited.tags = "edited".into();
            sync(edited.clone()).unwrap();
            assert!(
                !fs::read_to_string(job_path(&profile.id).unwrap())
                    .unwrap()
                    .contains("edited")
            );
            edited.read_only = true;
            sync(edited.clone()).unwrap();
            let paused = read_job(&profile.id).unwrap().unwrap();
            assert!(!paused.schedule.enabled);
            assert_eq!(paused.schedule.time, schedule.time);
            edited.read_only = false;
            sync(edited.clone()).unwrap();
            assert!(!read_job(&profile.id).unwrap().unwrap().schedule.enabled);
            save(edited.clone(), schedule.clone()).unwrap();
            // One failed enable must restore the prior working enabled configuration and timer.
            fs::write(home.join("fail-once"), "").unwrap();
            let mut failed = schedule.clone();
            failed.time = "04:00".into();
            assert!(save(edited.clone(), failed).is_err());
            assert_eq!(
                read_job(&profile.id).unwrap().unwrap().schedule.time,
                "03:00"
            );
            assert!(home.join("enabled").exists());
            let mut weekly = schedule.clone();
            weekly.frequency = "weekly".into();
            weekly.time = "07:45".into();
            weekly.weekdays = vec![2, 4];
            save(edited.clone(), weekly.clone()).unwrap();
            weekly.enabled = false;
            save(edited.clone(), weekly.clone()).unwrap();
            let disabled = status(&profile.id).unwrap();
            assert!(!disabled.schedule.enabled);
            assert!(disabled.next_run.is_empty());
            assert_eq!(disabled.schedule.time, "07:45");
            assert_eq!(disabled.schedule.weekdays, vec![2, 4]);
            assert!(!home.join("enabled").exists());
            let mut reenabled = disabled.schedule;
            reenabled.enabled = true;
            save(edited.clone(), reenabled).unwrap();
            let restored = status(&profile.id).unwrap().schedule;
            assert!(restored.enabled);
            assert_eq!(restored.frequency, "weekly");
            assert_eq!(restored.time, "07:45");
            assert_eq!(restored.weekdays, vec![2, 4]);
            assert!(home.join("enabled").exists());
            // A service that fails before the runner launches must not display an old success as current.
            write_json(
                &state_path(&profile.id).unwrap(),
                &RunState {
                    state: "success".into(),
                    step: None,
                    step_started: None,
                    started: now(),
                    last_success: None,
                    finished: Some(now()),
                    code: Some(0),
                    message: "Previous success".into(),
                },
            )
            .unwrap();
            fs::write(home.join("service-failure"), "").unwrap();
            assert!(status(&profile.id).unwrap().service_error.contains("203"));
            let summary = run_summary(&profile.id).unwrap();
            assert!(
                summary["serviceError"]
                    .as_str()
                    .unwrap()
                    .contains("No snapshot")
            );
            assert_eq!(summary["lastRun"]["state"], "success");
            fs::remove_file(home.join("service-failure")).unwrap();
            assert_eq!(run_summary(&profile.id).unwrap()["serviceError"], "");
            // Invalid profile edits stop the timer before saving the disabled configuration.
            edited.sources.clear();
            assert!(sync(edited).is_err());
            assert!(!read_job(&profile.id).unwrap().unwrap().schedule.enabled);
            assert!(!home.join("enabled").exists());
            backup_history::startup_failure(&profile.id, now()).unwrap();
            let history = root().unwrap().join("backup-history").join(&profile.id);
            assert!(history.join("startup.json").exists());
            remove(&profile.id).unwrap();
            assert!(!history.exists());
            assert!(read_job(&profile.id).unwrap().is_none());
            assert!(Path::new(&profile.password_file).exists());
            // A failed first installation leaves no enabled schedule behind.
            fs::write(home.join("fail-once"), "").unwrap();
            assert!(save(profile.clone(), schedule).is_err());
            assert!(read_job(&profile.id).unwrap().is_none());
            assert!(!home.join("enabled").exists());
            assert!(
                !unit_directory()
                    .unwrap()
                    .join(format!("{}.timer", stem(&profile.id)))
                    .exists()
            );
            return;
        }
        let temporary = std::env::temp_dir().join(format!(
            "scheduler-management-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(temporary.join("bin")).unwrap();
        fs::create_dir(temporary.join("repository")).unwrap();
        fs::create_dir(temporary.join("source")).unwrap();
        fs::write(temporary.join("repository/config"), "test").unwrap();
        fs::write(temporary.join("password"), "test-only").unwrap();
        let systemctl = temporary.join("bin/systemctl");
        fs::write(&systemctl, r#"#!/bin/sh
shift
case "$1" in
 is-enabled) test -f "$HOME/enabled" ;;
 show) if test -f "$HOME/service-failure"; then case "$3" in --property=ActiveState) echo failed ;; --property=ExecMainStatus) echo 203 ;; esac; fi ;;
 enable) if test -f "$HOME/fail-once"; then rm "$HOME/fail-once"; echo 'injected installation failure' >&2; exit 1; fi; touch "$HOME/enabled" ;;
 disable) rm -f "$HOME/enabled" ;;
 *) exit 0 ;;
esac
"#).unwrap();
        fs::set_permissions(&systemctl, fs::Permissions::from_mode(0o700)).unwrap();
        let journal = temporary.join("bin/journalctl");
        fs::write(&journal, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(journal, fs::Permissions::from_mode(0o700)).unwrap();
        let restic = temporary.join("bin/restic");
        fs::write(&restic, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(restic, fs::Permissions::from_mode(0o700)).unwrap();
        let path = format!(
            "{}:{}",
            temporary.join("bin").display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "scheduler::tests::management_lifecycle_and_failed_installation",
                "--nocapture",
            ])
            .env("TBM_SCHEDULER_TEST_CHILD", "1")
            .env("HOME", &temporary)
            .env("XDG_CONFIG_HOME", temporary.join("config"))
            .env("PATH", path)
            .env("APPIMAGE", "/usr/bin/true")
            .output()
            .unwrap();
        fs::remove_dir_all(temporary).unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[test]
    #[ignore = "requires systemd-analyze sandbox permissions; does not install or activate units"]
    fn generated_units_pass_systemd_validation() {
        let directory = std::env::temp_dir().join(format!("schedule-units-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let (service, timer) =
            units("test", &Schedule::default(), Path::new("/usr/bin/true")).unwrap();
        let service_path = directory.join("tauri-backup-manager-test.service");
        let timer_path = directory.join("tauri-backup-manager-test.timer");
        fs::write(&service_path, service).unwrap();
        fs::write(&timer_path, timer).unwrap();
        let result = Command::new("systemd-analyze")
            .arg("--user")
            .arg("verify")
            .arg(&service_path)
            .arg(&timer_path)
            .output();
        fs::remove_dir_all(directory).unwrap();
        if let Ok(result) = result {
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
    }
}
