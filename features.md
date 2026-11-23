# rbackup feature support

| Feature | Linux | Windows | macOS |
| --- | --- | --- | --- |
| Manual backup and dry-run preview | Yes | Yes | Yes |
| Browse snapshots and restore selected files or folders | Yes | Yes | Yes |
| Repository integrity checks, retention, and pruning | Yes | Yes | Yes |
| Automatic maintenance after successful backups | Yes | Yes | Yes |
| Daily and weekly scheduled backups | systemd user timers | Task Scheduler | launchd |
| Read-only snapshot mounting | FUSE with `fusermount3` or `fusermount` | Unavailable | FUSE-T or macFUSE |
| Installer formats built by the draft release workflow | DEB, RPM | NSIS, MSI | Universal DMG for Apple Silicon and Intel |

Install Restic separately. Scheduled backups require a saved repository password file. Snapshot browsing and restores work without mounting.

See the [README](README.md) for installation, scheduling, and mounting instructions.
