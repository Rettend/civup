//! Steam metadata is a hint, never authority to select a game folder or write a DLL.
use crate::{
    ComponentError, Detection, DiscoveryIssue, DiscoveryIssueCode, ErrorCode, GameCandidate,
    Operation, Result,
};
use bgd_updater::managed::TARGETS;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const APP_ID: &str = "289070";
const MAX_VDF: u64 = 1024 * 1024;
const MAX_LIBRARIES: usize = 64;
/// Steam's Gathering Storm core, beside which BGE installs its own proxy.
const GATHERING_STORM_DLL: &str = "GameCore_XP2_FinalRelease.dll";

pub(crate) fn canonical_game(path: &Path, operation: Operation) -> Result<PathBuf> {
    let fail = || ComponentError::new(ErrorCode::InvalidGamePath, operation);
    if !path.is_absolute() {
        return Err(fail());
    }
    let root = fs::canonicalize(path).map_err(|e| fail().with_diagnostic(e))?;
    let executable_dir = root.join(TARGETS[1].dest);
    let exe = ["CivilizationVI.exe", "CivilizationVI_DX12.exe"]
        .iter()
        .any(|name| executable_dir.join(name).is_file());
    let recoverable = root.join(".bettergamedlls/ownership.json").is_file()
        || root.join(".bettergamedlls/transaction").is_dir();
    if !exe
        || !TARGETS.iter().all(|t| root.join(t.dest).is_dir())
        || (!root
            .join(TARGETS[0].dest)
            .join(GATHERING_STORM_DLL)
            .is_file()
            && !recoverable)
    {
        return Err(fail());
    }
    Ok(root)
}

pub(crate) fn discover(roots: &[PathBuf]) -> Detection {
    let mut report = Detection::default();
    let mut libraries = Vec::new();
    for root in roots {
        add_library(&mut libraries, root.clone());
        let path = root.join("steamapps/libraryfolders.vdf");
        let parsed = match read_vdf(&path, MAX_VDF) {
            Ok(Some(parsed)) => parsed,
            Ok(None) => continue,
            Err(code) => {
                issue(&mut report, root, code);
                continue;
            }
        };
        let Some(Value::Object(entries)) = parsed.get("libraryfolders") else {
            issue(&mut report, root, DiscoveryIssueCode::InvalidSteamMetadata);
            continue;
        };
        for (key, value) in entries {
            if !key.bytes().all(|b| b.is_ascii_digit()) || key.is_empty() {
                continue;
            }
            let path = match value {
                Value::String(path) => Some(path.as_str()),
                Value::Object(entry) => entry.get("path").and_then(Value::string),
            };
            if let Some(path) = path {
                let path = PathBuf::from(path);
                if path.is_absolute() {
                    add_library(&mut libraries, path);
                }
            }
            if libraries.len() > MAX_LIBRARIES {
                break;
            }
        }
        if libraries.len() > MAX_LIBRARIES {
            issue(&mut report, root, DiscoveryIssueCode::TooManyLibraries);
            break;
        }
    }
    for library in libraries.into_iter().take(MAX_LIBRARIES) {
        let manifest = library.join(format!("steamapps/appmanifest_{APP_ID}.acf"));
        let parsed = match read_vdf(&manifest, 64 * 1024) {
            Ok(Some(parsed)) => parsed,
            Ok(None) => continue,
            Err(code) => {
                issue(&mut report, &library, code);
                continue;
            }
        };
        let state = parsed.get("appstate").and_then(Value::object);
        let install_dir = state.and_then(|s| {
            (s.get("appid").and_then(Value::string) == Some(APP_ID))
                .then(|| s.get("installdir").and_then(Value::string))
                .flatten()
        });
        let Some(install_dir) = install_dir.filter(|s| safe_basename(s)) else {
            issue(
                &mut report,
                &library,
                DiscoveryIssueCode::InvalidSteamMetadata,
            );
            continue;
        };
        match canonical_game(
            &library.join("steamapps/common").join(install_dir),
            Operation::Detect,
        ) {
            Ok(game_dir) if !report.candidates.iter().any(|c| c.game_dir == game_dir) => {
                report.candidates.push(GameCandidate {
                    game_dir,
                    steam_library: library,
                })
            }
            Ok(_) => (),
            Err(_) => issue(
                &mut report,
                &library,
                DiscoveryIssueCode::UnsupportedGameLayout,
            ),
        }
    }
    report
}
fn issue(report: &mut Detection, root: &Path, code: DiscoveryIssueCode) {
    report.issues.push(DiscoveryIssue {
        code,
        steam_library: root.into(),
    });
}
fn add_library(libraries: &mut Vec<PathBuf>, path: PathBuf) {
    let Ok(path) = fs::canonicalize(path) else {
        return;
    };
    if !libraries.contains(&path) {
        libraries.push(path);
    }
}
fn safe_basename(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && !value.ends_with(['.', ' '])
        && !value
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && ![
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ]
        .contains(
            &value
                .split('.')
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase()
                .as_str(),
        )
}

#[derive(Debug)]
enum Value {
    String(String),
    Object(BTreeMap<String, Value>),
}
impl Value {
    fn string(&self) -> Option<&str> {
        if let Self::String(s) = self {
            Some(s)
        } else {
            None
        }
    }
    fn object(&self) -> Option<&BTreeMap<String, Value>> {
        if let Self::Object(o) = self {
            Some(o)
        } else {
            None
        }
    }
}
fn read_vdf(
    path: &Path,
    limit: u64,
) -> std::result::Result<Option<BTreeMap<String, Value>>, DiscoveryIssueCode> {
    use DiscoveryIssueCode::{
        InvalidSteamMetadata as Invalid, UnreadableSteamMetadata as Unreadable,
    };
    let mut bytes = Vec::new();
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Unreadable),
    };
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Unreadable)?;
    if bytes.len() as u64 > limit {
        return Err(Invalid);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| Invalid)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lexer = Lexer {
        text: text.as_bytes(),
        pos: 0,
        tokens: 0,
    };
    let result = object(&mut lexer, 0, false).map_err(|_| Invalid)?;
    if lexer.next().map_err(|_| Invalid)?.is_some() {
        return Err(Invalid);
    }
    Ok(Some(result))
}
enum Token {
    String(String),
    Open,
    Close,
}
struct Lexer<'a> {
    text: &'a [u8],
    pos: usize,
    tokens: usize,
}
impl Lexer<'_> {
    fn next(&mut self) -> std::result::Result<Option<Token>, ()> {
        loop {
            while self.pos < self.text.len() && self.text[self.pos].is_ascii_whitespace() {
                self.pos += 1;
            }
            if self.text.get(self.pos..self.pos + 2) == Some(b"//") {
                while self.pos < self.text.len() && self.text[self.pos] != b'\n' {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
        let Some(&c) = self.text.get(self.pos) else {
            return Ok(None);
        };
        self.pos += 1;
        self.tokens += 1;
        if self.tokens > 32768 {
            return Err(());
        }
        match c {
            b'{' => Ok(Some(Token::Open)),
            b'}' => Ok(Some(Token::Close)),
            b'"' => {
                let mut out = Vec::new();
                while let Some(&c) = self.text.get(self.pos) {
                    self.pos += 1;
                    match c {
                        b'"' => {
                            return String::from_utf8(out)
                                .map(|s| Some(Token::String(s)))
                                .map_err(|_| ())
                        }
                        b'\\' => {
                            let &next = self.text.get(self.pos).ok_or(())?;
                            if next == b'\\' || next == b'"' {
                                out.push(next);
                                self.pos += 1;
                            } else {
                                out.push(c);
                            }
                        }
                        0..=31 => return Err(()),
                        _ => out.push(c),
                    }
                    if out.len() > 4096 {
                        return Err(());
                    }
                }
                Err(())
            }
            _ => Err(()),
        }
    }
}
fn object(
    lexer: &mut Lexer<'_>,
    depth: usize,
    closing: bool,
) -> std::result::Result<BTreeMap<String, Value>, ()> {
    if depth > 8 {
        return Err(());
    }
    let mut values = BTreeMap::new();
    loop {
        match lexer.next()? {
            None if !closing => return Ok(values),
            Some(Token::Close) if closing => return Ok(values),
            Some(Token::String(key)) => {
                let value = match lexer.next()? {
                    Some(Token::String(value)) => Value::String(value),
                    Some(Token::Open) => Value::Object(object(lexer, depth + 1, true)?),
                    _ => return Err(()),
                };
                if values.insert(key.to_ascii_lowercase(), value).is_some() {
                    return Err(());
                }
            }
            _ => return Err(()),
        }
    }
}

pub(crate) fn system_steam_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        #[link(name = "advapi32")]
        extern "system" {
            fn RegGetValueW(
                key: isize,
                subkey: *const u16,
                value: *const u16,
                flags: u32,
                kind: *mut u32,
                data: *mut c_void,
                size: *mut u32,
            ) -> i32;
        }
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        let mut data = [0u16; 4096];
        let mut size = (data.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                0x8000_0001u32 as i32 as isize,
                wide("Software\\Valve\\Steam").as_ptr(),
                wide("SteamPath").as_ptr(),
                2,
                std::ptr::null_mut(),
                data.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status == 0 && size >= 2 && size as usize <= data.len() * 2 {
            roots.push(PathBuf::from(String::from_utf16_lossy(
                &data[..size as usize / 2 - 1],
            )));
        }
    }
    if let Some(programs) = std::env::var_os("ProgramFiles(x86)") {
        roots.push(PathBuf::from(programs).join("Steam"));
    }
    roots
}
