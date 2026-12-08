# rbackup feature support

| Feature | Linux | Windows | macOS |
| --- | --- | --- | --- |
| Manual backup and dry-run preview | Yes | Yes | Yes |
| Browse and search snapshots, then restore selected files or folders | Yes | Yes | Yes |
| Repository integrity checks, retention, and pruning | Yes | Yes | Yes |
| Automatic maintenance after successful backups | Yes | Yes | Yes |
| Daily and weekly scheduled backups | systemd user timers | Task Scheduler | launchd |
| Read-only snapshot mounting | FUSE with `fusermount3` or `fusermount` | Unavailable | FUSE-T or macFUSE |
| Installer formats built by the draft release workflow | DEB, RPM | NSIS, MSI | Universal DMG for Apple Silicon and Intel |

Install Restic separately. Connect the repository before enabling a schedule so the app can use its verified credentials. Snapshot browsing and restores work without mounting.

See the [README](README.md) for installation and first use, and the [operations reference](docs/operations.md) for scheduling and mounting.
