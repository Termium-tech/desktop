//! Open the first-party release page or a matching installer in the default browser.
//! No URLs from the webview or release metadata are passed to the OS.
const ROOT: &str = "https://github.com/Termium-tech/desktop/releases";

fn release_url(version: Option<&str>, os: &str, arch: &str) -> Option<String> {
    let Some(v) = version else {
        return Some(ROOT.into());
    };
    if v.len() > 26
        || v.split('.').count() != 3
        || !v.split('.').all(|part| {
            !part.is_empty()
                && part.len() <= 8
                && (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return None;
    }
    let suffix = match (os, arch) {
        ("windows", "x86_64") => "windows-x64-setup.exe",
        ("macos", "aarch64") => "macos-arm64.dmg",
        ("macos", "x86_64") => "macos-x64.dmg",
        _ => return None,
    };
    Some(format!("{ROOT}/download/v{v}/termium-{v}-{suffix}"))
}

#[tauri::command]
pub fn open_release(version: Option<String>) -> Result<(), String> {
    let url = release_url(
        version.as_deref(),
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .ok_or("Недопустимая версия приложения.")?;
    webbrowser::open(&url).map_err(|_| "Не удалось открыть браузер по умолчанию.".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_known_artifacts_can_open() {
        for (os, arch, suffix) in [
            ("macos", "x86_64", "macos-x64.dmg"),
            ("macos", "aarch64", "macos-arm64.dmg"),
            ("windows", "x86_64", "windows-x64-setup.exe"),
        ] {
            assert_eq!(
                release_url(Some("0.11.0"), os, arch),
                Some(format!("{ROOT}/download/v0.11.0/termium-0.11.0-{suffix}"))
            );
        }
        for bad in [
            "",
            "1.2",
            "1.2.3/../",
            "0.1.1\n",
            "v1.2.3",
            "1.2.3?token",
            "٠.٢.٣",
            "1.02.3",
            "..",
        ] {
            assert!(release_url(Some(bad), "windows", "x86_64").is_none());
        }
        assert!(release_url(Some("0.11.0"), "linux", "aarch64").is_none());
    }
}
