use std::sync::Mutex;
use tauri::{Emitter, Manager};

#[derive(Default)]
pub struct Links(Mutex<Option<String>>);
pub fn match_link(value: &str) -> Option<String> {
    // Reconstruct, never forward the input. Unknown query/fragment fields are rejected.
    if value.len() > 256 {
        return None;
    }
    // Validate before URL parsing can normalize dot segments or encoded paths.
    if !crate::transport::valid_id(value.strip_prefix("civup://match/")?) {
        return None;
    }
    let url = tauri::Url::parse(value).ok()?;
    if url.scheme() != "civup"
        || url.host_str() != Some("match")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let id = url.path().strip_prefix('/')?;
    crate::transport::valid_id(id).then(|| format!("civup://match/{id}"))
}
pub fn dispatch(app: &tauri::AppHandle, args: impl IntoIterator<Item = String>) {
    for value in args.into_iter().take(32) {
        if crate::account::is_callback(&value) {
            if let Ok(claim) =
                crate::account::claim_callback(&app.state::<crate::account::AccountState>(), &value)
            {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    crate::account::accept_callback(app, claim).await;
                });
            }
        } else if let Some(link) = match_link(&value) {
            if let Ok(mut pending) = app.state::<Links>().0.lock() {
                *pending = Some(link.clone());
            }
            let _ = app.emit("match-link", link);
        }
    }
}
#[tauri::command]
pub fn current_match_links(state: tauri::State<'_, Links>) -> Vec<String> {
    state
        .0
        .lock()
        .ok()
        .and_then(|mut v| v.take())
        .into_iter()
        .collect()
}
#[cfg(windows)]
fn registration_command(exe: &std::path::Path) -> String {
    // The Windows shell can reject verbatim paths accepted by filesystem APIs.
    format!("\"{}\" \"%1\"", dunce::simplified(exe).display())
}
#[cfg(windows)]
pub fn register(brand: &str) -> Result<(), Box<dyn std::error::Error>> {
    // Per-user registration also supports the standalone executable (--no-bundle).
    // No deep-link plugin: its global event/get_current exposes raw OAuth grants.
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let exe = tauri::utils::platform::current_exe()?;
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey("Software\\Classes\\civup")?;
    key.set_value("", &format!("URL:{brand}"))?;
    key.set_value("URL Protocol", &"")?;
    let (command, _) = key.create_subkey("shell\\open\\command")?;
    command.set_value("", &registration_command(&exe))?;
    Ok(())
}
#[cfg(windows)]
pub fn unregister(exe: &std::path::Path) {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let root = RegKey::predef(HKEY_CURRENT_USER);
    let path = r"Software\Classes\civup";
    let Ok(key) = root.open_subkey(path) else {
        return;
    };
    let cmd = key
        .open_subkey(r"shell\open\command")
        .and_then(|k| k.get_value::<String, _>(""));
    if cmd.as_deref().ok() == Some(registration_command(exe).as_str()) {
        let _ = root.delete_subkey_all(path);
    }
}

#[cfg(not(windows))]
pub fn register(_brand: &str) -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn protocol_registration_uses_shell_compatible_paths_and_quotes() {
        for path in [
            r"\\?\C:\Program Files\Example Client\client.exe",
            r"C:\Program Files\Example Client\client.exe",
        ] {
            assert_eq!(
                registration_command(std::path::Path::new(path)),
                r#""C:\Program Files\Example Client\client.exe" "%1""#
            );
        }
    }
    #[test]
    fn cold_start_never_exposes_oauth_or_arbitrary_link_fields() {
        assert_eq!(
            match_link("civup://match/session-1"),
            Some("civup://match/session-1".into())
        );
        for value in [
            "civup://oauth/callback?code=secret&state=private",
            "civup://match/session-1?token=secret",
            "civup://match/session-1#code=secret",
            "civup://user@match/session-1",
            "civup://match/%2e%2e",
            "civup://match/session-1/other",
            "civup://match/other/../session-1",
        ] {
            assert!(match_link(value).is_none());
        }
    }
}
