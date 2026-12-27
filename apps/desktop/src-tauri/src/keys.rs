//! No private key bytes or passphrases are returned to the WebView.
use crate::Profiles;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use termium_storage::{ExportMode, KeyInfo, KeyPreview, Store};
use zeroize::Zeroizing;

async fn with_keys<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&Store) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || operation(app.state::<Profiles>().storage()?))
        .await
        .map_err(|_| "Не удалось открыть библиотеку ключей.".to_string())?
}

#[tauri::command]
pub async fn vault_keys(app: AppHandle) -> Result<Vec<KeyInfo>, String> {
    with_keys(app, Store::keys).await
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum KeySource {
    File { path: String, fingerprint: String },
    Generate,
}

#[derive(serde::Serialize)]
pub struct PickedKey {
    path: String,
    #[serde(flatten)]
    preview: KeyPreview,
}

#[tauri::command]
pub async fn pick_vault_key(app: AppHandle) -> Result<Option<PickedKey>, String> {
    let Some(path) = crate::files::pick_key(app.clone(), app.state()).await? else {
        return Ok(None);
    };
    with_keys(app, move |db| {
        let preview = db.preview_picked_key(&path)?;
        Ok(Some(PickedKey { path, preview }))
    })
    .await
}

#[tauri::command]
pub async fn add_vault_key(
    app: AppHandle,
    name: String,
    source: KeySource,
    passphrase: Option<Zeroizing<String>>,
) -> Result<String, String> {
    with_keys(app, move |db| {
        let (file, reviewed) = match &source {
            KeySource::File { path, fingerprint } => {
                (Some(path.as_str()), Some(fingerprint.as_str()))
            }
            KeySource::Generate => (None, None),
        };
        db.add_key_with_passphrase(
            &name,
            file,
            reviewed,
            passphrase.as_ref().map(|p| p.as_str()),
        )
    })
    .await
}

#[tauri::command]
pub async fn change_key_passphrase(
    app: AppHandle,
    id: String,
    expected: Vec<u8>,
    current: Option<Zeroizing<String>>,
    passphrase: Zeroizing<String>,
) -> Result<(), String> {
    with_keys(app, move |db| {
        db.change_key_passphrase(
            &id,
            &expected,
            current.as_ref().map(|p| p.as_str()),
            &passphrase,
        )
    })
    .await
}

#[tauri::command]
pub async fn export_vault_key(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    expected: Vec<u8>,
    mode: ExportMode,
    confirmed: bool,
) -> Result<bool, String> {
    if window.label() != "main" || !confirmed {
        return Err("Подтвердите экспорт приватного ключа.".into());
    }
    // The WebView cannot specify a path or fetch key bytes. Re-check the
    // revision after the picker closes in case another instance changed it.
    let name = app
        .state::<Profiles>()
        .storage()?
        .key_export_name(&id, &expected)?;
    let Some(file) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(crate::localization::title(
            "Сохранить приватный ключ OpenSSH в новый файл",
        ))
        .set_file_name(name)
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let path = file
        .into_path()
        .map_err(|_| "Укажите путь к файлу на компьютере.")?;
    with_keys(app, move |db| {
        db.export_private_key(&id, &expected, mode, &path)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn rename_vault_key(
    app: AppHandle,
    id: String,
    name: String,
    expected: Vec<u8>,
) -> Result<(), String> {
    with_keys(app, move |db| db.rename_key(&id, &name, &expected)).await
}

#[tauri::command]
pub async fn delete_vault_key(app: AppHandle, id: String, expected: Vec<u8>) -> Result<(), String> {
    with_keys(app, move |db| db.delete_key(&id, &expected)).await
}
