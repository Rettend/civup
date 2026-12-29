//! Local notifications only: no schedules, remote content, or background service.
use tauri_plugin_notification::{NotificationExt, PermissionState};

fn permission(value: PermissionState) -> &'static str {
    match value {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        _ => "default",
    }
}

#[tauri::command]
pub fn notification_permission(app: tauri::AppHandle) -> &'static str {
    // Windows development executables are not installed notification identities.
    if cfg!(all(windows, debug_assertions)) {
        return "unavailable";
    }
    app.notification()
        .permission_state()
        .map(permission)
        .unwrap_or("unavailable")
}

#[tauri::command]
pub fn notification_request_permission(app: tauri::AppHandle) -> &'static str {
    if cfg!(all(windows, debug_assertions)) {
        return "unavailable";
    }
    app.notification()
        .request_permission()
        .map(permission)
        .unwrap_or("failed")
}

fn valid_body(body: &str) -> bool {
    !body.trim().is_empty() && body.len() <= 256 && !body.chars().any(char::is_control)
}

#[tauri::command]
pub fn notification_show(app: tauri::AppHandle, body: String) -> Result<(), &'static str> {
    if !valid_body(&body) || notification_permission(app.clone()) != "granted" {
        return Err("Notification unavailable.");
    }
    // Desktop plugin permission reports API access, not delivery confirmation or OS DND state.
    app.notification()
        .builder()
        .title(
            app.config()
                .product_name
                .as_deref()
                .unwrap_or(&app.package_info().name),
        )
        .body(body)
        .show()
        .map_err(|_| "Notification unavailable.")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_plain_local_labels_only() {
        assert!(valid_body("Match result corrected"));
        assert!(!valid_body(""));
        assert!(!valid_body(" \t"));
        assert!(!valid_body("title\nbody"));
        assert!(!valid_body(&"a".repeat(257)));
        assert_eq!(permission(PermissionState::Denied), "denied");
        assert_eq!(permission(PermissionState::Granted), "granted");
    }
}
