# Build and test rbackup

Start with the [README](../README.md#run-from-source) to install the prerequisites.

## Build

Run these commands from the project root after installing the prerequisites and running `npm ci`:

| Command | Result |
| --- | --- |
| `npm run build` | Type-check TypeScript and build the frontend into `dist/`. |
| `npm run preview` | Preview the built frontend in a browser (run `npm run build` first). |
| `npm run tauri -- build` | Build the release desktop app and all configured package formats for the current platform. |
| `npm run tauri -- build --debug` | Build the desktop app and packages with debug information. |
| `npm run tauri -- build --no-bundle` | Build the release desktop executable without installers or packages. |
| `npm run tauri -- build --bundles deb` | Build a Linux Debian package (`.deb`). |
| `npm run tauri -- build --bundles rpm` | Build a Linux RPM package (`.rpm`). |
| `npm run build:appimage` | Build a Linux x86-64 AppImage with the WebKit sandbox path fix in `src-tauri/target/release/bundle/appimage/`. Restic must be installed on the system and available on `PATH`. |
| `npm run tauri -- build --bundles deb,rpm,appimage` | Build all three Linux formats. Run `npm run fix:appimage` afterward before distributing the AppImage. |
| `npm run tauri -- build --bundles nsis` | Build a Windows setup executable (`-setup.exe`); run on Windows. |
| `npm run tauri -- build --bundles msi` | Build a Windows MSI installer; run on Windows. |
| `npm run tauri -- build --bundles nsis,msi` | Build both Windows installer formats; run on Windows. |

Install `squashfs-tools` for AppImage packaging. Use `npm run build:appimage` for a standalone build. Raw Tauri builds skip the repair that restores WebKit’s system sandbox paths. Run `npm run fix:appimage` on the unsigned image before signing or generating checksums.

Run `npm run test:appimage` with Restic, Bubblewrap, `xdg-dbus-proxy`, `webkit2gtk-driver`, Xvfb, `xauth` and `dbus-run-session` (Ubuntu package `dbus-daemon`) installed. The test starts a private D-Bus session inside Xvfb so desktop services use the virtual display. It forces the WebKit sandbox on and exercises the packaged app with a disposable repository. The release workflow runs `npm run fix:appimage` and verifies the sandbox helper paths, system directories and bundled WebKit path in the repacked image. Run the graphical test locally because the hosted runner blocks Bubblewrap’s UID mapping.

Tauri build commands automatically build the frontend first. Desktop executables are written under `src-tauri/target/release/` (or `src-tauri/target/debug/` with `--debug`); packages are in the corresponding `bundle/` subdirectory. Package formats depend on the build platform and its installed prerequisites; run the Linux package commands on Linux.

For a specific architecture, use `npm run tauri -- build --target <target-triple>` with the required Rust target and platform toolchain installed. These outputs go under `src-tauri/target/<target-triple>/release/`. Run `npm run tauri -- build --help` for all build options.

### Windows build

On a Windows computer, install Node.js, Rust with the MSVC toolchain, and the [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows) (Microsoft C++ Build Tools with **Desktop development with C++**, and WebView2). From the project root in PowerShell:

```powershell
npm ci
npm run tauri -- build --bundles nsis,msi
```

The setup executable is under `src-tauri/target/release/bundle/nsis/`, the MSI is under `src-tauri/target/release/bundle/msi/`, and the application executable is `src-tauri/target/release/rbackup.exe`. Building MSI packages also requires the Windows VBScript optional feature. For an executable without an installer, use `npm run tauri -- build --no-bundle`.

Install restic separately and make `restic.exe` available on PATH on the destination computer. Windows supports manual and scheduled backups. Test the repository connection before enabling scheduling so rbackup can use the verified credential.

Linux builds do not produce Windows installers by default. MSI requires Windows; cross-compiling an NSIS installer requires additional tooling described in the [Tauri Windows installer guide](https://v2.tauri.app/distribute/windows-installer/).

### macOS build

On a Mac, install Node.js, Rust, and the [Tauri macOS prerequisites](https://v2.tauri.app/start/prerequisites/#macos). With Homebrew installed, run these commands from the project root:

```sh
brew install restic
npm ci
npm run tauri -- build --bundles app,dmg
```

The app bundle and disk image are under `src-tauri/target/release/bundle/`. Install `rclone` with Homebrew if you use an rclone repository. The app searches the inherited PATH followed by the standard Homebrew and macOS binary directories, including when launched from Finder.

To check an installed build, open rbackup from Finder, check that the header shows a Restic version, then preview a backup, create a snapshot, and restore a file using a disposable local repository.

The [macOS GitHub Actions workflow](../.github/workflows/macos.yml) runs tests and builds unsigned debug app bundles and disk images on Intel for pushes and pull requests. For an Apple Silicon check, select **Run on Apple Silicon** when starting the workflow manually. Public DMGs require Developer ID signing and notarization. See [Tauri's macOS signing guide](https://v2.tauri.app/distribute/sign/macos/).

The separate [macOS Apple Silicon test](../.github/workflows/apple-silicon.yml) workflow can also be run manually to check app startup on an Apple Silicon runner.

## Draft GitHub releases

Push a version tag such as `rbackup-0.2.1` or `v0.2.1` that matches the version in the tagged commit. In GitHub, open **Actions → Draft desktop release → Run workflow** and enter that tag. The [release workflow](../.github/workflows/release.yml) builds Linux DEB, RPM, and AppImage packages, Windows NSIS and MSI installers, and an unsigned universal macOS DMG. After all builds succeed, it attaches the installers to a draft GitHub Release with the Markdown notes from `docs/releases/<version>.md` in the tagged commit. If that file is absent, GitHub generates the notes. Review the draft before publishing and sign and notarize the macOS bundle for public distribution.

## Validation

Rust build caches live in `src-tauri/target/` and can grow much larger than the source, especially after toolchain or dependency updates. Development builds disable debug symbols and incremental compilation to reduce disk usage (at the cost of slower rebuilds and reduced Rust debugger information). Test builds inherit these settings. To remove all Rust build output, including app executables and installers, run `cargo clean --manifest-path src-tauri/Cargo.toml`; the next build regenerates it. Build output is ignored by Git. For one-off Rust debugging, use `CARGO_PROFILE_DEV_DEBUG=2` when building.

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo test --manifest-path src-tauri/Cargo.toml --lib real_restic_ -- --ignored --test-threads=1
```

The opt-in Restic tests require restic on PATH. The lifecycle test covers the full backup and restore workflow. It creates a disposable repository under the system temp directory, tests initialization, backup preview, exclusions, tags, snapshot/file listing, verified restore, refusal of nonempty restore targets, statistics, full data check, retention, pruning, password-file authentication and incorrect-password handling. It does not access your repositories.

Run `npm test` for the frontend tests, including profile settings, log formatting, and restore selection. Run `npm run test:restore` for the checkbox-selection checks and a focused real-restic restore regression. It backs up disposable files, deletes the originals, restores selected files and folders through the UI request format, compares binary contents, checks that unchecked files stay excluded, verifies nonempty destinations preserve user edits, and tests restoring the entire snapshot. It never uses your configured repositories or jobs.

On Linux, the desktop smoke test drives the Tauri app through WebDriver with real Restic. It checks that preview creates no snapshot, backup reloads the snapshot list and keeps its log, and restoring a selected file preserves its contents. Put Restic, `WebKitWebDriver` (from your distribution's WebKitGTK driver package), and `tauri-driver` (`cargo install tauri-driver --locked`) on `PATH`. Build with `npm run tauri -- build --debug --no-bundle`, then run `npm run test:desktop`. On a headless machine, use `xvfb-run -a npm run test:desktop`. The test uses a temporary app home and repository.

## Scheduler checks

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo test --manifest-path src-tauri/Cargo.toml --test scheduler_headless
cargo test --manifest-path src-tauri/Cargo.toml --lib scheduler::tests::generated_units_pass_systemd_validation -- --ignored --exact
cargo test --manifest-path src-tauri/Cargo.toml --test scheduler_headless systemd_user_timer_runs_closed_app_and_catches_up -- --ignored --exact
```

The normal headless tests use temporary homes and repositories, cover password-file backups, queued/running cancellation, serialization, validation, and argument forwarding, and do not install timers. The unit verifier creates temporary unit files without activating them. The final, opt-in test needs a real systemd user session and installs uniquely named **runtime** units for generated temporary backup data, verifies app-closed execution and one missed-run catch-up, and removes its units and timer state afterward. It never enables a saved user schedule.
