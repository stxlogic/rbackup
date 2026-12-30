# Repository and scheduling reference

See the [README](../README.md) for the backup and restore workflow.

## Desktop configuration

On Linux, packaged builds use `$XDG_CONFIG_HOME/rbackup/`, normally `~/.config/rbackup/`. On other desktop platforms the folder is `rbackup` under the platform configuration directory. The Tauri development server uses `rbackup-dev` and imports its own WebView data. Browser preview continues to use browser storage.

| File | Contents |
| --- | --- |
| [profiles.json](../schemas/profiles.schema.json) | Profile IDs and names, ordered sources, exclusions and tags, one repository ID per profile and the schedule |
| [repositories.json](../schemas/repositories.schema.json) | Stable repository configuration IDs, names, locations, credential file references, read-only flags and optional maintenance |
| window-geometry.json | Normal window size and position |

The first desktop launch imports the current WebView's profiles, preferences and pending credential references. It preserves profile IDs, reads existing schedules and copies valid legacy window geometry. The old files and WebView entries stay in place. The desktop app subsequently reads the native files, even when the profile list is empty. On a machine with existing profiles, `rbackup --migrate-config` runs the import in the desktop session and exits without opening a repository. Keep the original app identifier and use the same user account.

Close the app before editing files. Back up and restore the two versioned documents together. Each profile's `repositoryIds` array must contain exactly one ID, and each repository must belong to exactly one profile. The configuration ID differs from the repository ID stored by Restic. Rust validates both documents locally. Validation errors stop loading before autosave, reconnect or scheduler synchronization. Correct the files and select **Retry**. If another editor changes the configuration while the app is running, copy any unsaved input before discarding edits and reloading.

Keep the password files separately. A restored profile cannot use credentials missing from the new machine. Review the Schedule screen after restoring files. The installed scheduler controls execution. Copying a JSON file does not install a timer or update an existing service. Each scheduled run reads both files after waiting for other operations. Saved changes to sources, exclusions, tags, credentials, repository location and maintenance take effect on the next run, even with rbackup closed. A running backup keeps its original settings. Invalid or missing configuration stops the run. After upgrading from WebView storage, open rbackup once or run `rbackup --migrate-config` before the first scheduled backup.

When editing both files externally, pause affected timers until both files are in place. A backup could otherwise read one old file and one new file. Setting `schedule.enabled` to false blocks a run. Use the app to install or reapply the OS trigger when changing the time, frequency or weekdays.

Private preferences, a migration marker, and recovery data live under the app's local data directory in `settings/` (normally `~/.local/share/com.michael.backup-manager/settings/` on Linux). An interrupted pair of file writes is recovered on the next load. For manual recovery, close the app, preserve your current files, and check `previous.json` if present. Its top-level `profiles` and `repositories` values are the two previous complete documents, each with its own version. Restore each value to its corresponding file. A downgrade sees only pre-migration WebView data. Review installed schedules before using an older version.

## Remote repositories

Remote backend support uses restic repository URLs and credentials inherited from the environment launching the desktop app. No provider-specific credential manager is included. Avoid credentials in URLs because profile metadata is stored unencrypted.

For AWS S3 or compatible storage, select **S3** under **Repository type** and enter the service endpoint, bucket, and optional repository prefix. Select **Use S3 location**, then **Connect repository**. Configure provider credentials for the desktop process and the scheduled account, for example through `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with `AWS_SESSION_TOKEN` for temporary credentials. Set `AWS_DEFAULT_REGION` in those environments when the provider requires a region override.

## Read-only repositories

In Repository settings, select **Edit**, enable **Open repository in read-only mode** and select **Save**. The change takes effect after the scheduler synchronizes. Check the schedule before closing the app. Turning read-only mode off leaves the schedule disabled until you enable it again. The time and weekday settings are preserved.

You can browse, search, mount, verify and restore to a separate local folder. These operations run without repository locks. Avoid pruning or repairing the repository from another client during a read. Backup settings remain visible and locked. Initialization, backup, lock cleanup, deletion, retention, pruning, repair and recovery are blocked.

## Repair and recovery

Run an integrity check under **Maintenance → Manual** before opening **Repair and recovery**. Follow the Restic diagnostics: rebuild the index for index errors; enter the full damaged pack IDs reported by Restic before salvaging packs; preview snapshot repair before confirming it. Snapshot repair forgets the original damaged snapshots after creating repaired ones and can remove inaccessible files or directories. Recover creates a new snapshot from data not referenced by existing snapshots. Re-run an integrity check after repairs. Repair commands are serialized with other repository operations and use the active profile credential.

SFTP connections use non-interactive SSH batch mode with strict host-key verification. Set up an SSH key or agent and verify the server's host key outside the app first; missing authentication or unknown/changed host keys fail in the app instead of asking for passwords or host approval. An encrypted SSH key must already be unlocked through an agent. The restic repository password and password file are separate from SSH authentication. These rules apply to stale-lock cleanup, manual backups, automatic maintenance and scheduled backups. On Windows, restic is launched without a console window; native Windows verification is still required for SSH subprocess behavior.

## Mount snapshots

**Mount snapshot** uses Restic’s read-only FUSE mount on Linux and macOS. On Linux, install FUSE and `fusermount3` or `fusermount`. On macOS, install FUSE-T or macFUSE and complete its setup. The [Restic mount documentation](https://restic.readthedocs.io/en/stable/050_restore.html#restoring-using-mount) links to both macOS options.

The repository is mounted in a private temporary directory. The workspace banner’s **Browse mounted snapshot** opens it in the app, and **Copy path** lets you open the selected snapshot in your file manager. In Finder, use **Go → Go to Folder** and paste the path. Snapshot symbolic links are displayed without following their targets. One repository can be mounted at a time.

Use **Unmount** before repository maintenance. On a writable profile, Restic holds a lock that protects mounted data from pruning. A mount started in read-only mode has no such lock. Unmount it before pruning from any client. The app also unmounts on normal exit. After a crash or forced quit, the mountpoint is the `files` directory above `ids/`. To unmount it manually, use `/sbin/umount <mountpoint>` on macOS or `fusermount3 -u <mountpoint>` on Linux. Windows supports the built-in snapshot browser and restores.

To test a macOS mount, use a disposable repository with a known file. Confirm that the file opens from the mounted snapshot in Finder, unmount in rbackup, and check that the mount path disappears. Mount again and quit the app to check exit cleanup. The opt-in smoke test exercises the Restic mount command, read-only access, and cleanup on a machine with FUSE installed.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib mount::tests::real_fuse_mount_exposes_selected_snapshot_and_unmounts -- --ignored --exact
```

## Scheduled backups (Linux)

1. Configure the repository, sources, exclusions, and tags. Use **Connect repository** in Repository settings before enabling the schedule.
2. Open **Backup → Backup schedule**, select daily or weekly, choose a local time and weekdays, then turn on **Enable scheduled backups**. Schedule settings save automatically. Turning the switch off keeps your frequency, time, and weekdays for the next time you enable it. Every profile defaults to daily 3:00 AM **disabled**. No legacy schedule is activated automatically.
3. The panel shows the next timer occurrence, active/waiting state, last result, and the last 100 journal lines (up to 64,000 characters). **Cancel scheduled backup** stops running or queued work. Closing the app does not cancel a scheduled service.

Scheduled jobs always create snapshots; the manual backup dry-run checkbox does not affect them. Automatic maintenance runs after a successful backup when enabled for that profile. Backups run during your systemd user login session, even with the app closed. A persistent timer catches up once after missed runs when the user manager resumes; it does not replay each missed occurrence or wake a sleeping computer. Scheduling before login requires separately configuring systemd user lingering; the app does not change it. Local times and daylight-saving behavior follow systemd and the computer's timezone. Failed runs are recorded without automatic retries.

Schedule metadata and the Restic executable path live in `~/.local/share/tauri-backup-manager/schedules/<profile-id>.json`, with mode 0600 inside an owner-only directory. Password text is never included. Last-run results are in `<profile-id>.status.json`. Other app processes share `~/.local/share/tauri-backup-manager/operation.lock`. Do not delete lock files while operations are running; locks are released by closing their descriptors.

Timers and services are named `tauri-backup-manager-<profile-id>.timer` and `.service` under `$XDG_CONFIG_HOME/systemd/user` (default `~/.config/systemd/user`). Saving validates the calendar with `systemd-analyze`, captures the absolute restic executable path, and installs/enables the timer. The service launches the app executable with `--scheduled-backup <profile-id>` before any GUI initialization. AppImages use the original AppImage path. Keep that executable installed at its saved location; after moving or deleting an app/build or restic installation, save schedules again. Linux development builds use the installed `/usr/bin/rbackup` for schedules and refuse to enable a timer if it is missing.

Overview’s Health card shows failed or incomplete attempts for the active schedule with a short diagnostic and a shortcut to Logs. For incomplete backups, the card reports how many paths restic recorded as skipped and names an affected path when available. Backup separates the latest attempt from the last successful scheduled run. Logs shows the error above the journal. A systemd 203/EXEC failure means the runner could not launch and no snapshot was created. Check the executable and save the schedule from the installed application. The service also requests a desktop notification on failure, including launch failures, using `/usr/bin/notify-send` when available. Existing services gain notifications when the schedule is saved again.

Saving read-only mode or invalid backup settings disables the timer. The currently running backup uses its loaded settings; later runs use the updated profile. Disabling or removing a schedule stops its timer and service first. Removing a profile deletes its rbackup-managed password file when no other profile uses it. Repository data and external password files are preserved. Installation errors restore previous configuration where possible and report recovery errors explicitly.

Scheduled remote backups inherit the **systemd user manager environment**, which may differ from the desktop app or terminal environment. SSH agents, remote provider credentials, and mount availability must work in that session. Missing mounts, unreadable password files, and external active repository locks cause a visible failure; no force-unlock is used. Scheduled cancellation uses SIGINT with a ten-second grace period before forced termination, and service shutdown has a fifteen-second limit. Completed changes are not rolled back.

For troubleshooting (replace `<profile-id>` with the profile's ID):

```sh
systemctl --user status tauri-backup-manager-<profile-id>.timer
systemctl --user status tauri-backup-manager-<profile-id>.service
journalctl --user -u tauri-backup-manager-<profile-id>.service -n 100
```

Linux scheduling requires an accessible systemd user session.

## Scheduled backups on Windows

In **Repository**, test the repository connection. In **Backup → Backup schedule**, choose a daily or weekly local time and enable the schedule. Changes save automatically. Windows Task Scheduler runs the headless backup using your account while you're signed in, including when the app is closed or the workstation is locked. Windows can start missed runs when the task becomes available. The task runs without elevation, allows battery power, and uses the credentials and drives available to that Windows session. See [Windows Task Scheduler settings](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset).

The app shows the next run, active state, last result, and recent output from the latest run. **Cancel scheduled backup** requests cancellation through the app so the headless runner can stop its restic child. Profile changes update future runs. Invalid settings disable the task, and removing a profile removes its task.

Tasks appear in the Task Scheduler Library as `tauri-backup-manager-<user-SID>-<profile-id>`. Schedule settings, results, and logs are stored under `%LOCALAPPDATA%\tauri-backup-manager\schedules`. The schedule stores the absolute Restic executable path. The runner reads the password-file path from the repository configuration. Turn the schedule off and back on after moving the app or restic.

To verify a Windows installation, use a disposable repository and save a schedule. Close the app, select the matching task in Task Scheduler, and click **Run**. Reopen the app to verify the result, output, and snapshot. For a longer run, verify cancellation in the app, then disable the schedule and remove the test profile.

## Automatic maintenance

In **Maintenance → Automatic**, enable **After each successful backup** for the selected repository. Choose the retention counts (initially 3 last, 7 daily, 4 weekly, and 6 monthly) and optionally enable reading all backup data during the integrity check. Settings save automatically and apply to the next scheduled run. Existing profiles start with automatic maintenance off.

After a successful manual or scheduled backup, the app runs `restic check`, then `restic forget` with the saved automatic retention policy, then `restic prune`. This policy is separate from the manual retention preview controls. Automatic retention deletes snapshots outside the policy and pruning reclaims their unreferenced data. At least one retention count must be positive; invalid policies stop the operation before backup begins. Check uses metadata validation unless reading all data is enabled.

Restic can continue past unreadable files and save a partial snapshot of the readable data. An incomplete backup (exit 3) shows a warning with details in the operation or scheduled-run output. Dry runs, failed backups, incomplete backups, and cancelled backups skip maintenance. A failed or cancelled maintenance step stops all later steps. Backup and maintenance share the operation lock and cancellation handling. Results and output include maintenance; a maintenance failure does not undo the completed backup. Scheduled maintenance runs in the same headless job as the backup, using its verified repository credential on Linux, macOS, and Windows.

## Scheduled backups on macOS

Install rbackup in `/Applications` or another stable location. In **Repository**, test the repository connection. In **Backup → Backup schedule**, choose a daily or weekly local time and enable the schedule. Each enabled profile installs a LaunchAgent in `~/Library/LaunchAgents`. Jobs can run with rbackup closed while you are signed in, and launchd can catch up on calendar events missed during sleep. If rbackup moves, save the schedule again from its new location.

The schedule panel shows the last result and recent output from the last scheduled run. If macOS denies access to a source or destination, review the scheduled-run output and the relevant privacy or background item settings in System Settings. Schedule metadata and the operation lock are stored under `~/.local/share/tauri-backup-manager/`.

To test with a disposable repository, enable a schedule, quit rbackup, and run `launchctl kickstart "gui/$(id -u)/com.michael.backup-manager.schedule.<profile-id>"` with the ID from the LaunchAgent filename. Reopen rbackup to verify the snapshot and logs. Test cancellation during a longer run, then disable the schedule and check that its LaunchAgent file has been removed.

## Backup history and alerts

**Overview** shows the most recent complete manual or scheduled backup recorded for the selected profile and repository location. A complete backup still counts when automatic maintenance fails. Incomplete and cancelled backups leave this time unchanged. An enabled schedule shows **Backup overdue** when an expected backup is two hours past due and no complete backup has been recorded since that occurrence. A manual backup can clear the overdue status. A new or changed schedule starts counting from its first expected occurrence.

Overdue status uses the schedule's local time and selected weekdays. Disabled schedules do not show as overdue. The status is calculated for Overview and is not written to backup history or operation logs. Backup history records attempts and outcomes only.

**Logs → Backup history** keeps the latest 100 completed attempts for each profile and repository location. The history starts with backups run after the upgrade. It contains result summaries, while **Operation output** and the scheduled job log contain command details.

Scheduled failures, incomplete backups, and maintenance failures can show a desktop notification while rbackup is closed. Linux uses the systemd user service and `notify-send`. Windows uses the installed Start menu shortcut in the signed-in session, and macOS uses Notification Center from its LaunchAgent session. OS notification permissions and focus settings control whether a banner appears. If a runner never starts, check the scheduler result in Logs.
