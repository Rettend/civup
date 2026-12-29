fn leader_types() {
    let path = "../../../packages/civ6-mod/src/generated/catalog.generated.ts";
    println!("cargo:rerun-if-changed={path}");
    let source = std::fs::read_to_string(path).expect("Read Civ leader catalog");
    let (catalog, _) = source
        .split_once("export const componentCatalog = ")
        .unwrap()
        .1
        .split_once(" as const satisfies")
        .unwrap();
    let data: serde_json::Value = serde_json::from_str(catalog).expect("Parse Civ leader catalog");
    let leaders: std::collections::BTreeMap<_, _> = data
        .as_object()
        .unwrap()
        .iter()
        .filter_map(|(id, row)| {
            Some((
                id.strip_prefix("civblitz:leaderAbility:")?,
                row["leaderType"].as_str()?,
            ))
        })
        .collect();
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(
        out.join("ai-leaders.json"),
        serde_json::to_vec(&leaders).unwrap(),
    )
    .unwrap();
}
fn main() {
    leader_types();
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let config: serde_json::Value = std::env::var("TAURI_CONFIG")
        .map(|value| serde_json::from_str(&value).expect("Invalid Tauri build configuration"))
        .unwrap_or_default();
    let settings = config.pointer("/plugins/civup");
    for (name, field) in [
        ("CIVUP_CLIENT_SERVICE_ORIGIN", "/serviceOrigin"),
        ("CIVUP_UPDATE_ENDPOINT", "/updates/endpoint"),
        ("CIVUP_UPDATE_PUBLIC_KEY", "/updates/publicKey"),
    ] {
        // Direct Cargo check/test needs no selected service. App builds receive
        // this configuration from Tauri, after the frontend hook validates it.
        let value = settings
            .map(|settings| {
                settings
                    .pointer(field)
                    .and_then(|value| value.as_str())
                    .expect("Missing desktop build setting; use bun run desktop:build")
            })
            .unwrap_or_default();
        println!("cargo:rustc-env={name}={value}");
    }
    // Only CivUp Dev's build names an identifier. It also names the saved sign-in.
    let id = config
        .pointer("/identifier")
        .and_then(|value| value.as_str())
        .unwrap_or("app.civup.desktop");
    println!("cargo:rustc-env=CIVUP_DESKTOP_ID={id}");
    // The installer's product name, which it also names the Run entry it removes by.
    let name = config
        .pointer("/productName")
        .and_then(|value| value.as_str())
        .unwrap_or("CivUp");
    println!("cargo:rustc-env=CIVUP_DESKTOP_NAME={name}");
    tauri_build::build()
}
