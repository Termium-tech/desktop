use std::collections::HashMap;
use std::sync::{LazyLock, RwLock};

type Catalog = HashMap<String, HashMap<String, String>>;
static TITLES: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("dialogs.json")).expect("invalid dialog translations")
});
static CURRENT: RwLock<&'static str> = RwLock::new("ru");

#[tauri::command]
pub fn set_dialog_language(language: String) {
    if let Some((id, _)) = TITLES.get_key_value(&language) {
        if let Ok(mut active) = CURRENT.write() {
            *active = id.as_str();
        }
    }
}

pub fn title(source: &'static str) -> &'static str {
    CURRENT
        .read()
        .ok()
        .and_then(|id| TITLES.get(*id))
        .and_then(|messages| messages.get(source))
        .map(|text| text.as_str())
        .unwrap_or(source)
}
