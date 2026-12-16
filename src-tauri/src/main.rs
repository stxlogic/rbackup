// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Start the desktop executable by delegating to the library entry point. Release builds suppress the additional Windows console window.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = tauri_backup_manager_lib::headless(&args) {
        std::process::exit(code);
    }
    #[cfg(target_os = "linux")]
    if std::env::var_os("GDK_BACKEND").is_none()
        && std::env::var_os("DISPLAY").is_some_and(|display| !display.is_empty())
        && std::env::var_os("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty())
    {
        // SAFETY: GUI startup is still single-threaded, before GTK or Tauri initializes.
        unsafe { std::env::set_var("GDK_BACKEND", "x11,wayland") };
    }
    #[cfg(target_os = "linux")]
    if std::env::var("GDK_BACKEND").is_ok_and(|backend| backend.split(',').next() == Some("x11"))
        && std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none()
    {
        // Avoid accelerated compositing artifacts with transparent X11 webviews.
        // SAFETY: GUI startup is still single-threaded.
        unsafe { std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1") };
    }
    tauri_backup_manager_lib::run()
}
