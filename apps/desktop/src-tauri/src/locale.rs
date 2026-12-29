use std::sync::Mutex;
use tauri::Manager;
pub struct NativeLocale(pub Mutex<String>);
impl Default for NativeLocale {
    fn default() -> Self {
        Self(Mutex::new(
            normalize(tauri_plugin_os::locale().as_deref().unwrap_or("en")).into(),
        ))
    }
}
fn normalize(value: &str) -> &str {
    match value.split(['-', '_']).next().unwrap_or("en") {
        "de" => "de",
        "fr" => "fr",
        "ja" => "ja",
        "ko" => "ko",
        "zh" => "zh",
        "ru" => "ru",
        _ => "en",
    }
}
pub fn text(locale: &str, key: &str, brand: &str) -> String {
    let (open, quit, folder) = match normalize(locale) {
        "de" => ("Öffnen", "Beenden", "Spielstandordner auswählen"),
        "fr" => ("Ouvrir", "Quitter", "Choisir le dossier des sauvegardes"),
        "ja" => ("開く", "終了", "セーブフォルダーを選択"),
        "ko" => ("열기", "종료", "저장 폴더 선택"),
        "zh" => ("打开", "退出", "选择存档文件夹"),
        "ru" => ("Открыть", "Выйти", "Выбрать папку сохранений"),
        _ => ("Open", "Quit", "Choose save folder"),
    };
    match key {
        "open" => format!("{open} {brand}"),
        "quit" => quit.into(),
        "overlay" => match normalize(locale) {
            "de" => "Overlay öffnen",
            "fr" => "Ouvrir l’overlay",
            "ja" => "オーバーレイを開く",
            "ko" => "오버레이 열기",
            "zh" => "打开悬浮窗",
            "ru" => "Открыть оверлей",
            _ => "Open overlay",
        }
        .into(),
        "devtools" => match normalize(locale) {
            "de" => "Entwicklertools",
            "fr" => "Outils de développement",
            "ja" => "開発者ツール",
            "ko" => "개발자 도구",
            "zh" => "开发者工具",
            "ru" => "Инструменты разработчика",
            _ => "Developer tools",
        }
        .into(),
        _ => folder.into(),
    }
}
pub fn current(app: &tauri::AppHandle) -> String {
    app.state::<NativeLocale>()
        .0
        .lock()
        .map(|v| v.clone())
        .unwrap_or_else(|_| "en".into())
}
pub fn menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let locale = current(app);
    let open = tauri::menu::MenuItem::with_id(
        app,
        "open",
        text(&locale, "open", &app.package_info().name),
        true,
        None::<&str>,
    )?;
    let quit = tauri::menu::MenuItem::with_id(
        app,
        "quit",
        text(&locale, "quit", &app.package_info().name),
        true,
        None::<&str>,
    )?;
    let overlay = tauri::menu::MenuItem::with_id(
        app,
        "overlay",
        text(&locale, "overlay", ""),
        true,
        None::<&str>,
    )?;
    let menu = tauri::menu::Menu::with_items(app, &[&open, &overlay])?;
    #[cfg(any(debug_assertions, feature = "devtools"))]
    menu.append(&tauri::menu::MenuItem::with_id(
        app,
        "devtools",
        text(&locale, "devtools", &app.package_info().name),
        true,
        None::<&str>,
    )?)?;
    menu.append(&quit)?;
    Ok(menu)
}
#[tauri::command]
pub fn native_set_locale(app: tauri::AppHandle, locale: String) -> Result<(), String> {
    let locale = normalize(&locale).to_owned();
    *app.state::<NativeLocale>()
        .0
        .lock()
        .map_err(|_| "Could not change the language.")? = locale.clone();
    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(
            menu(&app).map_err(|_| "Could not change the language.")?,
        ))
        .map_err(|_| "Could not change the language.")?;
    }
    if let Ok(path) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&path);
        let _ = std::fs::write(path.join("language.txt"), locale);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_supported_languages_cover_native_controls() {
        for locale in ["en", "de", "fr", "ja", "ko", "zh", "ru"] {
            for key in ["open", "overlay", "quit", "folder", "devtools"] {
                assert!(!text(locale, key, "Synthetic").is_empty());
            }
        }
        assert_eq!(normalize("de-DE"), "de");
        assert_eq!(normalize("unknown"), "en");
    }
}
