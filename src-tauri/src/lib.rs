use tauri::Manager;

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod backup_history;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod coordination;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod health;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod mount;
mod password_file;
mod restic;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod scheduler;
#[cfg(desktop)]
mod window_state;

/// Dispatch a headless scheduled job before creating a Tauri application/webview.
/// Malformed scheduled-backup arguments fail instead of opening the GUI.
pub fn headless(args: &[String]) -> Option<i32> {
    if args.first().is_none_or(|arg| arg != "--scheduled-backup") {
        return None;
    }
    if args.len() != 2 {
        eprintln!("Usage: --scheduled-backup <profile-id>");
        return Some(2);
    }
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    {
        Some(scheduler::run(&args[1]))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        eprintln!(
            "Scheduled backups require Linux systemd user services, macOS launchd, or Windows Task Scheduler."
        );
        Some(2)
    }
}

/// Manage desktop schedules off the IPC thread. Password text is never accepted here.
#[tauri::command]
async fn scheduler_action(
    action: String,
    profile_id: String,
    profile: Option<serde_json::Value>,
    schedule: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            match action.as_str() {
                "status" => {
                    return serde_json::to_value(scheduler::status(&profile_id)?)
                        .map_err(|e| e.to_string());
                }
                "last_run" => {
                    return scheduler::run_summary(&profile_id);
                }
                "cancel" => scheduler::cancel(&profile_id)?,
                "remove" => scheduler::remove(&profile_id)?,
                "save" | "sync" => {
                    let profile: scheduler::Profile =
                        serde_json::from_value(profile.ok_or("Profile is required.")?)
                            .map_err(|e| e.to_string())?;
                    if profile.id != profile_id {
                        return Err("Profile ID mismatch.".into());
                    }
                    if action == "sync" {
                        scheduler::sync(profile)?;
                    } else {
                        let schedule =
                            serde_json::from_value(schedule.ok_or("Schedule is required.")?)
                                .map_err(|e| e.to_string())?;
                        scheduler::save(profile, schedule)?;
                    }
                }
                _ => return Err("Unsupported scheduler action.".into()),
            }
            Ok(serde_json::Value::Null)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (profile_id, profile, schedule);
        if matches!(action.as_str(), "sync" | "remove" | "last_run") {
            return Ok(serde_json::Value::Null);
        }
        Err("Scheduled backups require Linux systemd user services, macOS launchd, or Windows Task Scheduler. Manual backups remain available.".into())
    }
}

#[tauri::command]
/// Tauri IPC command. Execute the blocking restic work on the async runtime blocking pool and convert worker join failures into string errors. Returns the captured process result or a validation/execution error.
async fn run_restic(request: restic::Request) -> Result<restic::Output, String> {
    tauri::async_runtime::spawn_blocking(move || restic::execute(request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn run_backup(
    mut request: restic::Request,
    on_step: tauri::ipc::Channel<String>,
    profile_id: String,
) -> Result<restic::Output, String> {
    if request.operation != "backup" {
        return Err("Expected a backup request.".into());
    }
    request.verify_new_snapshot = true;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        let (started, repository, dry_run) = (
            scheduler::now(),
            request.repository.clone(),
            request.dry_run,
        );
        let mut result = restic::execute_with_updates(
            request,
            None,
            Some(Box::new(move |step| {
                let _ = on_step.send(restic::backup_step(step).to_owned());
            })),
        );
        #[cfg(any(target_os = "linux", target_os = "macos", windows))]
        if !dry_run {
            let attempt = backup_history::Attempt::manual(started, &result);
            if let Err(error) = backup_history::record(&profile_id, &repository, attempt) {
                let warning = format!("Could not save backup history: {error}");
                match &mut result {
                    Ok(output) => {
                        output.stderr.push('\n');
                        output.stderr.push_str(&warning);
                    }
                    Err(message) => {
                        message.push('\n');
                        message.push_str(&warning);
                    }
                }
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        let _ = profile_id;
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn backup_history(
    profile_id: String,
    repository: String,
) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    return tauri::async_runtime::spawn_blocking(move || {
        let history = backup_history::read(&profile_id, &repository)?;
        let calendar = scheduler::history_calendar(&profile_id, &repository);
        Ok(serde_json::json!({
            "history": history,
            "calendarUnavailable": calendar.is_err(),
            "calendar": calendar.ok().flatten(),
        }))
    })
    .await
    .map_err(|error| error.to_string())?;
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (profile_id, repository);
        Err("Backup history is available on desktop.".into())
    }
}

#[tauri::command]
fn repository_health(repository_id: String) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    return serde_json::to_value(health::read(&repository_id)?).map_err(|error| error.to_string());
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = repository_id;
        Ok(serde_json::Value::Null)
    }
}

#[tauri::command]
async fn search_restic(
    request: restic::Request,
    on_matches: tauri::ipc::Channel<Vec<serde_json::Value>>,
) -> Result<restic::Output, String> {
    if request.operation != "search_snapshot" {
        return Err("Expected a snapshot search request.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        restic::execute_with_updates(
            request,
            Some(Box::new(move |matches| {
                let _ = on_matches.send(matches);
            })),
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Request cancellation without blocking the IPC thread on the running operation.
#[tauri::command]
fn cancel_restic(search_only: Option<bool>) -> Result<bool, String> {
    restic::cancel(search_only.unwrap_or(false))
}

#[tauri::command]
async fn snapshot_mount(
    app: tauri::AppHandle,
    action: String,
    request: Option<restic::Request>,
) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            mount::action(&app, &action, request)
                .and_then(|info| serde_json::to_value(info).map_err(|e| e.to_string()))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (app, action, request);
        Err("Snapshot mounting requires Linux or macOS with FUSE. Use the snapshot browser to restore files on this platform.".into())
    }
}

#[tauri::command]
async fn snapshot_mount_entries(
    app: tauri::AppHandle,
    snapshot: String,
    directory: String,
) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            mount::entries(&app, &snapshot, &directory)
                .and_then(|entries| serde_json::to_value(entries).map_err(|e| e.to_string()))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (app, snapshot, directory);
        Err("Snapshot mounting requires Linux or macOS with FUSE.".into())
    }
}

/// Save the explicitly supplied session password to a new private password file.
#[tauri::command]
async fn create_password_file(
    app: tauri::AppHandle,
    profile_id: String,
    password: String,
) -> Result<String, String> {
    #[cfg(windows)]
    let base = app.path().local_data_dir().map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let base = app.path().home_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        password_file::create_managed(&base, &profile_id, &password)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn remove_password_files(app: tauri::AppHandle, paths: Vec<String>) -> Result<(), String> {
    #[cfg(windows)]
    let base = app.path().local_data_dir().map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let base = app.path().home_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        for path in paths {
            password_file::remove_managed(&base, std::path::Path::new(&path))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Pick a local repository directory without granting webview filesystem permissions.
#[tauri::command]
async fn browse_repository(window: tauri::Window) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;

        tauri::async_runtime::spawn_blocking(move || {
            window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title("Choose a repository folder")
                .blocking_pick_folder()
                .map(|folder| {
                    folder
                        .into_path()
                        .map_err(|error| error.to_string())?
                        .into_os_string()
                        .into_string()
                        .map_err(|_| "The selected folder path is not valid UTF-8.".to_string())
                })
                .transpose()
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
        Err("Browsing for a repository folder requires the desktop app.".into())
    }
}

/// Pick a local folder to receive restored files.
#[tauri::command]
async fn browse_restore_target(window: tauri::Window) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            window.dialog().file().set_parent(&window).set_title("Choose a restore destination")
                .blocking_pick_folder().map(|folder| folder.into_path().map_err(|e| e.to_string())?
                    .into_os_string().into_string().map_err(|_| "The selected folder path is not valid UTF-8.".to_string()))
                .transpose()
        }).await.map_err(|e| e.to_string())?
    }
    #[cfg(not(desktop))]
    { let _ = window; Err("Folder picking is available in the desktop app.".into()) }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Initialize Tauri, register the opener plugin and run_restic command, then enter the application event loop. Panics if the Tauri application cannot run.
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let builder = builder.manage(mount::MountState::default());
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(window_state::setup);
    builder
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            snapshot_mount,
            snapshot_mount_entries,
            run_restic,
            run_backup,
            backup_history,
            repository_health,
            search_restic,
            create_password_file,
            remove_password_files,
            browse_repository,
            browse_restore_target,
            cancel_restic,
            scheduler_action
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<mount::MountState>().stop();
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            let _ = (app, event);
        });
}
