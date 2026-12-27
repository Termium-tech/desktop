#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cloud;
mod edits;
mod exchange;
#[cfg(windows)]
mod explorer;
mod files;
mod keys;
mod local;
mod localization;
mod operations;
mod releases;
mod session;
mod systems;

use files::*;
use session::*;
use systems::{identify_system, known_systems};
use tauri::{Manager, State};
use termium_storage::{Host, Store, VersionedHost};

// Keep the local terminal usable if Keychain/DPAPI is unavailable. SSH and
// profile commands must still fail closed, including one-off connections.
struct Profiles(Result<Store, String>);

impl Profiles {
    fn storage(&self) -> Result<&Store, String> {
        self.0.as_ref().map_err(Clone::clone)
    }
}

#[tauri::command]
fn hosts(store: State<'_, Profiles>) -> Result<Vec<VersionedHost>, String> {
    store.storage()?.versioned_hosts()
}

#[tauri::command]
fn known_hosts(
    store: State<'_, Profiles>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let db = store.storage()?;
    let mut pins = std::collections::HashMap::new();
    for host in db.hosts()? {
        if let Some(pin) = db.fingerprint(&host.host, host.port)? {
            pins.insert(host.id, pin);
        }
    }
    Ok(pins)
}

#[tauri::command]
async fn save_host(
    app: tauri::AppHandle,
    profile: Host,
    secret: Option<String>,
    forget: Option<bool>,
    embed_key: Option<bool>,
    expected: Option<Vec<u8>>,
) -> Result<VersionedHost, String> {
    tokio::task::spawn_blocking(move || {
        app.state::<Profiles>().storage()?.save_checked(
            profile,
            secret,
            forget.unwrap_or(false),
            embed_key.unwrap_or(false),
            expected,
        )
    })
    .await
    .map_err(|_| "Не удалось записать профиль".to_string())?
}

#[tauri::command]
fn set_favorite(
    store: State<'_, Profiles>,
    id: String,
    favorite: bool,
    expected: Vec<u8>,
) -> Result<VersionedHost, String> {
    store
        .storage()?
        .set_favorite_checked(&id, favorite, &expected)
}

#[tauri::command]
fn delete_host(store: State<'_, Profiles>, id: String, expected: Vec<u8>) -> Result<(), String> {
    store.storage()?.delete_checked(&id, expected)
}

#[tauri::command]
fn open_feedback_contact() -> Result<(), String> {
    // Keep reports local. Only the fixed public contact opens in the browser.
    webbrowser::open("https://t.me/swat1x").map_err(|_| "Не удалось открыть Telegram.".to_owned())
}

fn main() {
    let languages: Vec<_> = sys_locale::get_locales()
        .filter(|s| {
            s.len() <= 64
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
        .take(32)
        .collect();
    tauri::Builder::default()
        // navigator.platform can say MacIntel or Win32 regardless of the binary's CPU.
        .append_invoke_initialization_script(format!(
            "\nObject.defineProperty(window, '__TERMIUM_ARCH__', {{ value: '{}' }});\nObject.defineProperty(window, '__TERMIUM_LANGUAGES__', {{ value: {} }});\n",
            std::env::consts::ARCH, serde_json::json!(languages)
        ))
        .plugin(tauri_plugin_dialog::init())
        .manage(Sessions::default())
        .manage(exchange::Exchange::default())
        .manage(cloud::Cloud::default())
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::DragDrop(drop) = event {
                    exchange::drop_event(window, drop);
                }
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<Sessions>().release_edits();
            }
        })
        .setup(|app| {
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                disable_browser_controls(&window)?;
            }
            let storage = app
                .path()
                .app_local_data_dir()
                .map_err(|e| e.to_string())
                .and_then(|dir| Store::open(&dir));
            app.manage(Profiles(storage));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            releases::open_release,
            localization::set_dialog_language,
            hosts,
            known_hosts,
            save_host,
            set_favorite,
            delete_host,
            pick_key,
            keys::vault_keys,
            keys::pick_vault_key,
            keys::add_vault_key,
            keys::change_key_passphrase,
            keys::export_vault_key,
            keys::rename_vault_key,
            keys::delete_vault_key,
            verify_server,
            cloud::cloud_action,
            cloud::cancel_browser_login,
            open_feedback_contact,
            shell_disconnected,
            wait_for_disconnect,
            known_systems,
            identify_system,
            systems::refresh_profile_system,
            open_ssh,
            open_companion,
            cancel_ssh,
            open_local,
            start_terminal,
            terminal_input,
            #[cfg(windows)]
            terminal_clipboard,
            terminal_resize,
            terminal_ack,
            close_session,
            remote_folder,
            local_folder,
            operations::file_action,
            exchange::clipboard_files,
            exchange::can_paste,
            exchange::exchange_files,
            #[cfg(windows)]
            exchange::drag_files,
            exchange::resolve_conflict,
            cancel_transfer,
            edits::open_edit,
            edits::check_edits,
            edits::save_edit,
            edits::reveal_edit,
            edits::finish_edit
        ])
        .run(tauri::generate_context!())
        .expect("termium failed to launch");
}

#[cfg(windows)]
fn disable_browser_controls(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;

    window.with_webview(|webview| {
        // Only touch the controller on its owning WebView2 thread. The DOM
        // layer also cancels contextmenu on every platform.
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|view| view.Settings())
                .and_then(|settings| {
                    settings.SetAreDefaultContextMenusEnabled(false)?;
                    // Keep the embedded browser from consuming Ctrl+R and F5.
                    // File and terminal shortcuts still receive DOM key events.
                    settings
                        .cast::<ICoreWebView2Settings3>()?
                        .SetAreBrowserAcceleratorKeysEnabled(false)
                })
        };
        if let Err(e) = result {
            eprintln!("WebView2 browser controls: {e}");
        }
    })
}
