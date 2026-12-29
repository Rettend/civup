mod files;
mod json;
#[cfg(test)]
mod tests;
mod toml;

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

#[derive(Clone, Serialize, Debug, PartialEq)]
pub(super) struct App {
    name: &'static str,
    pub(super) connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    restart: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    leftover: Option<bool>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Client {
    Opencode,
    ClaudeCode,
    Codex,
}

fn external_key(
    entry: &Value,
    headers: &str,
    secret: Option<&str>,
    lookup: impl Fn(&str) -> Option<String>,
) -> Option<bool> {
    let auth = entry[headers]
        .as_object()
        .and_then(|values| {
            values
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("Authorization"))
        })
        .and_then(|(_, v)| v.as_str());
    if let Some(var) = entry.get("bearer_token_env_var") {
        return Some(
            auth.is_none()
                && secret.is_some_and(|s| var.as_str().and_then(&lookup).as_deref() == Some(s)),
        );
    }
    let auth = auth?;
    let raw = auth.strip_prefix("Bearer ").unwrap_or(auth);
    let var = raw.strip_prefix("{env:")?;
    Some(secret.is_some_and(|s| {
        let Some(value) = var.strip_suffix('}').and_then(&lookup) else {
            return false;
        };
        if raw == auth {
            value == format!("Bearer {s}")
        } else {
            value == s
        }
    }))
}
impl Client {
    fn name(self) -> &'static str {
        match self {
            Self::Opencode => "OpenCode",
            Self::ClaudeCode => "Claude Code",
            Self::Codex => "Codex",
        }
    }
    pub(super) fn entry(self, url: &str, secret: &str) -> Value {
        let headers = json!({"Authorization":format!("Bearer {secret}")});
        match self {
            Self::Opencode => json!({"type":"remote","url":url,"headers":headers}),
            Self::ClaudeCode => json!({"type":"http","url":url,"headers":headers}),
            Self::Codex => json!({"url":url,"http_headers":headers}),
        }
    }
    fn parse(self, src: &str) -> Option<Value> {
        match self {
            Self::Codex => ::toml::from_str(src).ok(),
            _ => json::parse(src, self == Self::Opencode),
        }
    }

    fn plan(
        self,
        source: &str,
        name: &str,
        url: &str,
        key: Option<&str>,
        record: Option<&Record>,
    ) -> Option<Plan> {
        let src = source.strip_prefix('\u{feff}').unwrap_or(source);
        let mut expected = self.parse(src)?;
        let root = match self {
            Self::Opencode => "mcp",
            Self::ClaudeCode => "mcpServers",
            Self::Codex => "mcp_servers",
        };
        let absent = !expected.as_object()?.contains_key(root);
        let mut path = vec![root];
        if self == Self::Opencode && expected[root].get("servers").is_some() {
            if expected[root].get(name).is_none() {
                path.push("servers");
            } else if expected[root]["servers"].get(name).is_some() {
                return None;
            }
        }
        let mut parent = &mut expected;
        for &part in &path {
            parent = parent
                .as_object_mut()?
                .entry(part)
                .or_insert_with(|| json!({}));
        }
        let servers = parent.as_object_mut()?;
        let existing = servers.get(name).cloned();
        let wrapper = record.map_or(absent, |r| r.wrapper);
        let mut plan = Plan {
            out: source.into(),
            wrapper,
            connected: false,
            entry: existing.as_ref().map(|value| digest(&value.to_string())),
        };
        let headers = if self == Self::Codex {
            "http_headers"
        } else {
            "headers"
        };
        if let Some(entry) = &existing {
            let current = entry.get("url")?.as_str()?;
            if current != url && !record.is_some_and(|r| current == endpoint(r.port)) {
                return None;
            }
            if let Some(matches) = external_key(entry, headers, key, |name| env::var(name).ok()) {
                plan.connected = matches
                    && current == url
                    && entry["disabled"] != true
                    && entry["enabled"] != false;
                return Some(plan);
            }
        } else if key.is_none() || record.is_some_and(|r| r.registered) {
            if key.is_some() || !wrapper || absent || !servers.is_empty() || path.len() != 1 {
                return Some(plan);
            }
        }
        path.push(name);
        let mut out = src.to_owned();
        if let Some(secret) = key {
            let mut entry = existing.clone().unwrap_or_else(|| self.entry(url, secret));
            if existing.is_none() && path.len() == 3 {
                entry["codemode"] = json!(true);
            }
            let auth = entry
                .as_object_mut()?
                .entry(headers)
                .or_insert_with(|| json!({}))
                .as_object_mut()?;
            let mut keys = auth
                .keys()
                .filter(|k| k.eq_ignore_ascii_case("Authorization"));
            let field = keys
                .next()
                .cloned()
                .unwrap_or_else(|| "Authorization".into());
            if keys.next().is_some() {
                return None;
            }
            auth.insert(field.clone(), json!(format!("Bearer {secret}")));
            entry["url"] = json!(url);
            plan.connected = entry["disabled"] != true && entry["enabled"] != false;
            plan.entry = Some(digest(&entry.to_string()));
            if existing.as_ref() == Some(&entry) {
                return Some(plan);
            }
            servers.insert(name.into(), entry.clone());
            if self == Self::Codex {
                out = toml::edit(src, name, url, Some(secret), &field)?;
            } else if let Some(old) = existing {
                for (tail, value, prior) in [
                    (vec!["url"], &entry["url"], &old["url"]),
                    (
                        vec![headers, &field],
                        &entry[headers][&field],
                        &old[headers][&field],
                    ),
                ] {
                    if value != prior {
                        let mut nested = path.clone();
                        nested.extend(tail);
                        out = json::edit(&out, &nested, Some(value), self == Self::Opencode)?;
                    }
                }
            } else {
                out = json::edit(src, &path, Some(&entry), self == Self::Opencode)?;
            }
        } else {
            servers.remove(name);
            if self == Self::Codex {
                out = toml::edit(src, name, url, None, "Authorization")?;
                if servers.is_empty() && self.parse(&out)?.get(root).is_none() {
                    expected.as_object_mut()?.remove(root);
                }
            } else {
                if wrapper && servers.is_empty() && path.len() == 2 {
                    path.pop();
                    expected.as_object_mut()?.remove(root);
                }
                out = json::edit(src, &path, None, self == Self::Opencode)?;
            }
        }
        if self.parse(&out)? != expected {
            return None;
        }
        if src.len() != source.len() {
            out.insert(0, '\u{feff}');
        }
        plan.out = out;
        Some(plan)
    }
    fn edit(self, source: &str, name: &str, url: &str, key: Option<&str>) -> Option<String> {
        self.plan(source, name, url, key, None).map(|p| p.out)
    }
}

struct Plan {
    entry: Option<[u8; 32]>,
    out: String,
    wrapper: bool,
    connected: bool,
}
fn endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}/mcp")
}
struct Target {
    client: Client,
    path: PathBuf,
}
fn installed(binary: &str, dirs: &[PathBuf]) -> bool {
    dirs.iter().any(|d| {
        ["exe", "cmd", "bat", "ps1", ""]
            .iter()
            .any(|ext| d.join(binary).with_extension(ext).is_file())
    })
}
fn directory(var: &str) -> Option<PathBuf> {
    env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}
fn detect() -> Vec<Target> {
    let Some(home) = dirs::home_dir() else {
        return vec![];
    };
    let mut bins: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    bins.extend([
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".opencode/bin"),
    ]);
    let oc = directory("OPENCODE_CONFIG_DIR").unwrap_or_else(|| {
        directory("XDG_CONFIG_HOME")
            .unwrap_or_else(|| home.join(".config"))
            .join("opencode")
    });
    let oc_path = directory("OPENCODE_CONFIG").unwrap_or_else(|| {
        let jsonc = oc.join("opencode.jsonc");
        if !jsonc.exists() && oc.join("opencode.json").exists() {
            oc.join("opencode.json")
        } else {
            jsonc
        }
    });
    let claude = directory("CLAUDE_CONFIG_DIR")
        .unwrap_or_else(|| home.clone())
        .join(".claude.json");
    let codex = directory("CODEX_HOME")
        .unwrap_or_else(|| home.join(".codex"))
        .join("config.toml");
    let rune = dirs::data_local_dir()
        .is_some_and(|p| p.join("Programs/OpenCode Rune/opencode-cli.exe").is_file());
    [
        (Client::Opencode, oc_path, "opencode"),
        (Client::ClaudeCode, claude, "claude"),
        (Client::Codex, codex, "codex"),
    ]
    .into_iter()
    .filter(|(client, path, bin)| {
        path.is_file() || installed(bin, &bins) || (*client == Client::Opencode && rune)
    })
    .map(|(client, path, _)| Target { client, path })
    .collect()
}

struct ClaudeLock(PathBuf);
impl Drop for ClaudeLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn read(path: &Path) -> io::Result<Option<String>> {
    files::retry(|| read_once(path))
}
fn read_once(path: &Path) -> io::Result<Option<String>> {
    use io::Read;
    const MAX: u64 = 16 * 1024 * 1024;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(windows))]
    match path.symlink_metadata() {
        Ok(meta) if !meta.is_file() => return Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let text = io::read_to_string(file.take(MAX + 1))?;
    if text.len() as u64 > MAX {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(text))
}
impl Target {
    fn select(self, name: &str, url: &str) -> Option<Self> {
        if self.client != Client::Opencode || self.path.file_name()? != "opencode.jsonc" {
            return Some(self);
        }
        let other = self.path.with_extension("json");
        let Some(src) = read(&other).ok()? else {
            return Some(self);
        };
        if self.client.edit(&src, name, url, None)? == src {
            return Some(self);
        }
        if let Some(preferred) = read(&self.path).ok()? {
            if self.client.edit(&preferred, name, url, None)? != preferred {
                return None;
            }
        }
        Some(Self {
            path: other,
            ..self
        })
    }
}
#[derive(Serialize, serde::Deserialize, Clone, PartialEq, Debug)]
struct Record {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    entry: Option<[u8; 32]>,
    path: PathBuf,
    port: u16,
    wrapper: bool,
    registered: bool,
    nonce: [u8; 16],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest: Option<[u8; 32]>,
}
fn digest(text: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(text).into()
}
impl Record {
    fn temp(&self) -> PathBuf {
        self.path.with_file_name(format!(
            ".civup-ai-{:032x}.tmp",
            u128::from_le_bytes(self.nonce)
        ))
    }
    fn save(&self, file: &Path) -> Option<()> {
        crate::companion::model::persist(file, self).ok()
    }
    fn load(file: &Path) -> Option<Option<Self>> {
        let Some(src) = read(file).ok()? else {
            return Some(None);
        };
        let record: Self = serde_json::from_str(&src).ok()?;
        if !record.path.is_absolute() || record.path.file_name().is_none() {
            return None;
        }
        Some(Some(record))
    }
}
struct Outcome {
    changed: bool,
    connected: bool,
}
impl Target {
    fn update(
        &self,
        file: &Path,
        name: &str,
        port: u16,
        key: Option<&str>,
        uninstall: Option<&Record>,
        before: impl FnOnce(),
    ) -> Option<Outcome> {
        let prior = Record::load(file)?;
        if uninstall.is_some() {
            if prior.as_ref() != uninstall {
                return None;
            }
        } else if let Some(rec) = &prior {
            files::recover(rec, self.client).ok()?;
        }
        let path = prior.as_ref().map_or(&self.path, |r| &r.path);
        let original = read(path).ok()?;
        let source = original
            .as_deref()
            .unwrap_or(if self.client == Client::Codex {
                ""
            } else {
                "{}"
            });
        let url = endpoint(port);
        let plan = self.client.plan(source, name, &url, key, prior.as_ref())?;
        let changed = plan.out != source;
        if uninstall.is_some_and(|r| r.entry != plan.entry || !changed) {
            return None;
        }
        let mut record = if let Some(r) = &prior {
            r.clone()
        } else {
            let mut nonce = [0; 16];
            getrandom::fill(&mut nonce).ok()?;
            Record {
                path: path.to_owned(),
                port,
                registered: false,
                owner: None,
                entry: None,
                wrapper: plan.wrapper,
                nonce,
                digest: None,
            }
        };
        if changed {
            let _lock = if self.client == Client::ClaudeCode {
                fs::create_dir_all(path.parent()?).ok()?;
                let lock = path.with_extension("json.lock");
                fs::create_dir(&lock).ok()?;
                Some(ClaudeLock(lock))
            } else {
                None
            };
            record.digest = Some(digest(&plan.out));
            record.save(file)?;
            files::write(path, &record.temp(), original.as_deref(), &plan.out, before).ok()?;
        }
        if key.is_some() {
            record.digest = None;
            record.port = port;
            record.registered = true;
            if changed
                || prior.as_ref().is_some_and(|r| {
                    r.registered && (r.entry == plan.entry || r.entry.is_none() && plan.connected)
                })
            {
                record.owner = tauri::utils::platform::current_exe().ok();
                record.entry = plan.entry;
            }
            if changed || prior.as_ref() != Some(&record) {
                record.save(file)?;
            }
        } else if prior.is_some() || changed {
            fs::remove_file(file).ok()?;
        }
        Some(Outcome {
            changed,
            connected: plan.connected,
        })
    }
    #[cfg(test)]
    fn apply(
        &self,
        file: &Path,
        name: &str,
        url: &str,
        key: Option<&str>,
        before: impl FnOnce(),
    ) -> Option<bool> {
        self.update(
            file,
            name,
            url.strip_prefix("http://127.0.0.1:")?
                .strip_suffix("/mcp")?
                .parse()
                .ok()?,
            key,
            None,
            before,
        )
        .map(|v| v.changed)
    }
}

#[derive(Clone, Copy)]
pub(super) enum Action<'a> {
    Connect(&'a str),
    Remove,
}
const CLIENTS: [Client; 3] = [Client::Opencode, Client::ClaudeCode, Client::Codex];
fn receipt(root: &Path, c: Client) -> PathBuf {
    root.join(format!("{}.json", c.name()))
}
#[cfg(any(windows, test))]
pub(super) fn uninstall(root: &Path, name: &str, exe: &Path) {
    for client in CLIENTS {
        let file = receipt(root, client);
        let Some(Some(record)) = Record::load(&file) else {
            continue;
        };
        if !record.registered
            || record.owner.as_deref() != Some(exe)
            || record.entry.is_none()
            || record.digest.is_some()
        {
            continue;
        }
        let target = Target {
            client,
            path: record.path.clone(),
        };
        let _ = target.update(&file, name, record.port, None, Some(&record), || {});
    }
}

pub(super) fn pending(root: &Path) -> bool {
    CLIENTS.iter().any(|&c| receipt(root, c).exists())
}
pub(super) fn sync(root: &Path, name: &str, port: u16, action: Action) -> Vec<App> {
    let mut targets = detect();
    for client in CLIENTS {
        let file = receipt(root, client);
        if file.exists() && !targets.iter().any(|t| t.client == client) {
            targets.push(Target { client, path: file });
        }
    }
    apply_all(targets, root, name, port, action)
}
fn apply_all(
    targets: impl IntoIterator<Item = Target>,
    root: &Path,
    name: &str,
    port: u16,
    action: Action,
) -> Vec<App> {
    let url = endpoint(port);
    targets
        .into_iter()
        .map(|target| {
            let client = target.client;
            let file = receipt(root, client);
            let tracked = file.exists();
            let key = match action {
                Action::Connect(secret) => Some(secret),
                Action::Remove => None,
            };
            let result = if key.is_none() && !tracked {
                None
            } else {
                let selected = if tracked {
                    Some(target)
                } else {
                    target.select(name, &url)
                };
                selected.and_then(|t| t.update(&file, name, port, key, None, || {}))
            };
            App {
                name: client.name(),
                connected: result.as_ref().is_some_and(|o| o.connected),
                restart: (client != Client::Opencode && result.as_ref().is_some_and(|o| o.changed))
                    .then_some(true),
                leftover: (key.is_none() && tracked && result.is_none()).then_some(true),
            }
        })
        .collect()
}
#[cfg(test)]
pub(super) fn fixture(root: &Path, port: u16, secret: &str) {
    let targets = [
        (Client::Opencode, "opencode.jsonc"),
        (Client::ClaudeCode, ".claude.json"),
        (Client::Codex, "config.toml"),
    ]
    .map(|(client, file)| Target {
        client,
        path: root.join(file),
    });
    let apps = apply_all(
        targets,
        &root.join("records"),
        "civup",
        port,
        Action::Connect(secret),
    );
    assert!(apps.iter().all(|a| a.connected));
}
