#![windows_subsystem = "windows"]
use std::{fs, time::Duration};
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--uninstall-integrations") {
        std::process::exit(1);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let handle = app.handle().clone();
            let dir = handle.path().app_local_data_dir()?;
            assert!(dir.ends_with(env!("PROBE_IDENTIFIER")));
            tauri::async_runtime::spawn(async move {
                let result = async {
                    let version = handle.package_info().version.to_string();
                    if fs::read_to_string(dir.join("sentinel"))? != env!("PROBE_IDENTIFIER") {
                        return Err("data changed".into());
                    }
                    if version == "0.1.1" {
                        if !std::env::args().any(|arg| arg == "--background") {
                            return Err("lost background mode".into());
                        }
                        return Ok::<_, Box<dyn std::error::Error>>("updated");
                    }
                    if version != "0.1.0" {
                        return Err("unexpected version".into());
                    }
                    let endpoint = env!("PROBE_ENDPOINT");
                    let updater = handle
                        .updater_builder()
                        .no_proxy()
                        .timeout(Duration::from_secs(60))
                        .restart_after_install(false)
                        .installer_arg(format!("/WAITPID={}", std::process::id()))
                        .installer_arg("/BACKGROUND")
                        .endpoints(vec![endpoint.parse()?])?
                        .build()?;
                    let update = updater.check().await?.ok_or("no update")?;
                    if update.version != "0.1.1"
                        || update.download_url.as_str() != env!("PROBE_PACKAGE")
                    {
                        return Err("wrong release".into());
                    }
                    let client = reqwest::Client::builder()
                        .no_proxy()
                        .redirect(reqwest::redirect::Policy::none())
                        .timeout(Duration::from_secs(60))
                        .build()?;
                    let bytes = client
                        .get(update.download_url.clone())
                        .send()
                        .await?
                        .error_for_status()?
                        .bytes()
                        .await?;
                    if dir.join("bad").exists() {
                        if update.verify(&bytes).is_ok() {
                            return Err("wrong signature accepted".into());
                        }
                        return Ok("rejected");
                    }
                    update.install(&bytes)?;
                    Err("installer returned".into())
                }
                .await;
                let _ = fs::write(dir.join("result"), result.unwrap_or("failed"));
                handle.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("update probe");
}
