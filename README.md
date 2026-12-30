# rbackup

rbackup is a desktop app for [Restic](https://restic.net/) on Linux, Windows, and macOS. Use it to preview, run, and schedule backups, search and restore snapshots, and check repository health.

![rbackup’s Backup overview in light mode showing snapshot statistics, the backup workflow, and repository health](docs/images/screenshot.png)

## Get started

Download a package for your platform from [GitHub Releases](https://github.com/stxlogic/rbackup/releases). Install [Restic](https://restic.readthedocs.io/en/stable/020_installation.html) separately and make it available on your PATH. See [feature support by platform](features.md) for packaging, scheduling, and mounting options.

1. Open **Repository**, enter the location and password, and select **Connect repository**. If Restic confirms the repository is missing, rbackup offers to create it. Use **+ New repository** to add another profile.
2. Open **Backup** and enter one absolute source path per line. Add excludes or tags as needed. Turn on **Dry run** and select **Preview backup** to see what would be backed up. Turn it off and select **Back up now** to create a snapshot.
3. Open **Snapshots**. Use a snapshot’s actions menu to **Browse / restore**, or use file search to find matches across snapshots by name, wildcard, or regular expression. Select the files or folders to restore and enter a new or empty absolute destination directory. Restic verifies restored content and the app preserves existing files.
4. Use **Repository health** to check the repository structure or verify all stored data. Full verification can take much longer. Snapshot-specific checks in the row actions menu require Restic 0.19 or later.
5. In **Maintenance → Manual**, preview retention before applying it. Prune separately to reclaim space from unreferenced data. **Logs** shows operation output and scheduled-run results for the selected profile.

For an existing repository, select **Edit**. Use **Save** for a name or read-only change, **Connect repository** to verify a changed location or password, or **Cancel** to discard edits. Desktop profiles are stored in `profiles.json` and `repositories.json` under `~/.config/rbackup/` on Linux. The first launch imports existing WebView profiles. See [configuration and recovery](docs/operations.md#desktop-configuration). After a successful connection, rbackup stores a supplied password in private local storage for later use. Keep an independent copy of the repository password. For S3, SFTP, and other remote backends, configure credentials for the desktop app and, if applicable, the scheduled account. See [remote repository setup](docs/operations.md#remote-repositories).

## Schedule backups

In **Backup → Backup schedule**, choose a daily or weekly time and enable the schedule after connecting the repository. Jobs can run with the app closed through systemd user timers on Linux, Task Scheduler on Windows, or launchd on macOS. The schedule panel shows run status and recent output.

**Maintenance → Automatic** can run an integrity check, retention, and pruning after successful backups. Review the retention counts before enabling it. See [scheduling and maintenance details](docs/operations.md) for platform setup, missed runs, and troubleshooting.

## Run from source

Install Node.js 22.18+ or 24+, Rust, Restic, and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). From the project root:

```sh
npm ci
npm run tauri dev
```

Use `npm run dev` for a browser-only UI preview. Running Restic commands requires the desktop app.

```sh
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build
```

See [build and test instructions](docs/build-and-test.md) for platform packages, desktop smoke tests, and draft GitHub releases. The [developer reference](docs/index.html) covers application internals.
