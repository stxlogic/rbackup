# Repository connection and password handling

## Repository setup

Keep the repository type, backend-specific fields, location and Browse button. Below the location, show one masked **Repository password** field and a primary **Test connection** button. Enable the button once the location is valid for the selected type, including when the password field is blank.

- A typed password is used for the test. When a profile already has a saved credential, show “Saved password will be used if left blank.” Typing a replacement tests it against the repository before saving it.
- A blank field on a profile without a saved credential means try Restic’s no-password mode. A protected repository that cannot be opened should prompt the user to enter its password. SSH and cloud storage authentication still follow the selected backend’s configuration.
- Remove the password-file field, **Create password file**, and **Clear session password**. Keep the field empty after a successful save and show the saved-password hint where applicable.

## Test connection and create a repository

1. Run a read-only repository probe such as `restic --no-lock snapshots --json` without the existing stale-lock cleanup step. An existing repository that opens successfully becomes connected and the app loads its snapshots. Save the tested password if one was supplied.
2. If Restic reports that the repository is missing, open a **Create repository?** modal immediately. Show the destination, with **Cancel** and **Create repository** actions. For a blank password with no saved credential, make the creation choice explicit with **Create without a password** and explain that anyone who can access the repository storage can read its contents. Cancel returns to the form with the input preserved.
3. On confirmation, run `restic init` with the same destination and credential that were tested. Re-run the probe after initialization and show **Repository created and connected** only after it opens. A missing-repository result on a remote backend may come before write permissions have been checked. If initialization fails, report the failure and keep the input for a retry.
4. Show wrong passwords, missing storage permissions, offline hosts, SSH errors, and ambiguous backend responses as connection errors. Only a confirmed missing repository opens the modal. If another process creates the repository before initialization finishes, re-test it before offering creation again.

Keep the test result and modal tied to the tested profile, location, and credential. Changing any of them invalidates the result. Disable duplicate submissions while a test or creation is in progress. Automatic reconnect can report a missing repository, with the creation modal reserved for an explicit test.

## Credential handling

- Resolve credentials in the Rust backend for tests, initialization, backups, restores, mounts, maintenance, and scheduled jobs. Pass Restic’s `--insecure-no-password` flag on every command that opens a no-password repository. Persist the verified mode in the profile and require the flag to be supported by the installed Restic version. Show a clear upgrade message if it is unavailable.
- Reuse the app’s private managed password storage, accessible to the desktop app and the scheduled runner under the same account. Keep password text out of frontend storage, scheduler configuration, command arguments, and logs. Stage a supplied password privately before initialization so a storage failure cannot create a repository whose password the app cannot save. Promote it only after verification. If creation succeeds but verification is interrupted, retain the staged credential for retry and state that creation may already have happened.
- Continue using existing password-file paths internally so saved profiles and schedules keep working. A verified replacement switches the profile to an app-managed credential without changing the old file or rotating any Restic key. If saving a replacement fails, keep the previous credential active and report the failure.
- Update the scheduler’s password-file requirement to accept a verified no-password profile. Keep legacy profiles usable and update the scheduler only after the new credential has been verified and saved.

## Acceptance checks

- Test an existing protected repository using a new password, a saved credential, and an incorrect replacement. Verify that an incorrect replacement leaves the saved credential and schedule usable.
- Test an existing no-password repository with a blank field, restart the app, and verify that interactive and scheduled operations still work.
- Test a missing repository with and without a password. Verify that cancel creates nothing, confirmation initializes once, and the app connects afterward.
- Test unreachable SFTP, denied access, a read-only destination, and a remote location with no repository. Verify that the probe writes nothing and that errors or insufficient write permissions get clear messages.
- Test legacy password-file profiles and simulate credential-save failure, interrupted initialization, and a profile or location change during a probe.

Local CLI check with Restic 0.18.1 confirmed that the no-password probe reports exit 10 for a missing local repository and returns an empty snapshot list after initialization. Remote error classification and scheduling are implementation checks.
