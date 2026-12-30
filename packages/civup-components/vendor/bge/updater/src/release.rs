//! Signed release transport. The pinned upstream key also applies to local distributions.
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const MAX_DLL_SIZE: u64 = 128 * 1024 * 1024;
pub const MAX_MANIFEST_SIZE: u64 = 64 * 1024;
const RELEASES: &str = "https://github.com/Goaterino/Civ6-BetterGameExperience/releases";
const API_RELEASES: &str = "https://api.github.com/repos/Goaterino/Civ6-BetterGameExperience/releases?per_page=30";
const PUBLIC_KEY: &str = include_str!("../../release/public_key.txt");
static WORK: OnceLock<PathBuf> = OnceLock::new();

#[derive(Debug, Deserialize)]
pub struct Manifest {
    pub version: String,
    pub files: Vec<File>,
}

#[derive(Debug, Deserialize)]
pub struct File {
    pub name: String,
    pub dest: String,
    pub size: u64,
    pub sha256: String,
}

/// A private directory per process, rather than a shared mutable download cache.
pub fn work_dir() -> PathBuf {
    WORK.get_or_init(|| {
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!("BetterGameExperience-{}-{time}", std::process::id()))
    })
    .clone()
}

/// Best-effort lifecycle cleanup for work_dir(), after all its users and elevated operations have
/// finished. Never creates the directory, sweeps other processes' downloads or follows links.
/// Caller-supplied package paths and game recovery journals are not managed by this function.
pub fn cleanup_work_dir() -> Result<(), String> {
    match WORK.get() {
        Some(work) => cleanup_downloads(work),
        None => Ok(()),
    }
}

fn cleanup_downloads(work: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(work) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        result => result.map_err(|e| e.to_string())?,
    };
    if !metadata.is_dir() || crate::managed::is_link(&metadata) {
        return Err("The download directory changed; it will not be cleaned up.".into());
    }
    // No recursive delete: unexpected files or directories belong to someone else.
    for name in [
        "manifest.json",
        "manifest.json.sig",
        "comctl32.manifest",
        "erreur.txt",
        "releases.json",
    ]
    .into_iter()
    .chain(crate::managed::TARGETS.iter().map(|t| t.name))
    {
        let path = work.join(name);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Ok(m) if m.is_file() || crate::managed::is_link(&m) => {
                fs::remove_file(path).map_err(|e| e.to_string())?
            }
            Ok(_) => {
                return Err("Unexpected download files; preserve them before cleaning up.".into())
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    fs::remove_dir(work).map_err(|e| e.to_string())
}

pub fn fetch_manifest(work: &Path) -> Result<Manifest, String> {
    fs::create_dir_all(work).map_err(|e| e.to_string())?;
    let base = if prerelease() && std::env::var_os("BGD_DIST").is_none() {
        let path = work.join("releases.json");
        download(API_RELEASES, &path, 2 * 1024 * 1024)?;
        let list: Vec<ReleaseInfo> = serde_json::from_slice(&read_bounded(&path, 2 * 1024 * 1024)?).map_err(|e| format!("Unreadable release list: {e}"))?;
        format!("{RELEASES}/download/{}", pick_newest(&list).ok_or("No published release.")?)
    } else { format!("{RELEASES}/latest/download") };
    download(
        &format!("{base}/manifest.json"),
        &work.join("manifest.json"),
        MAX_MANIFEST_SIZE,
    )?;
    download(
        &format!("{base}/manifest.json.sig"),
        &work.join("manifest.json.sig"),
        256,
    )?;
    verify_manifest(work)
}

pub fn fetch_version(version: &str, work: &Path) -> Result<Manifest, String> {
    if version.is_empty() || version.len() > 64 || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Err("Invalid release version.".into());
    }
    let base = format!("{RELEASES}/download/v{version}");
    download(&format!("{base}/manifest.json"), &work.join("manifest.json"), MAX_MANIFEST_SIZE)?;
    download(&format!("{base}/manifest.json.sig"), &work.join("manifest.json.sig"), 256)?;
    let manifest = verify_manifest(work)?;
    if manifest.version != version { return Err("Release version mismatch.".into()); }
    Ok(manifest)
}

pub fn fetch_files(m: &Manifest, work: &Path) -> Result<(), String> {
    validate(m)?;
    for f in &m.files {
        if check_file(work, f).is_err() {
            download(
                &format!("{RELEASES}/download/v{}/{}", m.version, f.name),
                &work.join(&f.name),
                f.size,
            )?;
            check_file(work, f)?;
        }
    }
    Ok(())
}

/// Reverify the signature and both files, including in the elevated process.
pub fn load(work: &Path) -> Result<Manifest, String> {
    let m = verify_manifest(work)?;
    for f in &m.files {
        check_file(work, f)?;
    }
    Ok(m)
}

pub fn verify_manifest(work: &Path) -> Result<Manifest, String> {
    let data = read_bounded(&work.join("manifest.json"), MAX_MANIFEST_SIZE)?;
    let sig = read_bounded(&work.join("manifest.json.sig"), 256)?;
    let b64 = base64::engine::general_purpose::STANDARD;
    let key: [u8; 32] = b64.decode(PUBLIC_KEY.trim()).unwrap().try_into().unwrap();
    verify_with_key(&data, &sig, &VerifyingKey::from_bytes(&key).unwrap())
}

fn verify_with_key(data: &[u8], sig: &[u8], key: &VerifyingKey) -> Result<Manifest, String> {
    if data.len() as u64 > MAX_MANIFEST_SIZE || sig.len() > 256 {
        return Err("Release metadata is too large.".into());
    }
    let sig = std::str::from_utf8(sig).map_err(|_| "Unreadable manifest signature.")?;
    let sig = base64::engine::general_purpose::STANDARD
        .decode(sig.trim())
        .ok()
        .and_then(|s| <[u8; 64]>::try_from(s).ok())
        .ok_or("Unreadable manifest signature.")?;
    key.verify_strict(data, &Signature::from_bytes(&sig))
        .map_err(|_| "Invalid manifest signature.")?;
    let m: Manifest = serde_json::from_slice(data).map_err(|_| "Unreadable release manifest.")?;
    validate(&m)?;
    Ok(m)
}

/// Exact pair, no duplicate names, no paths or URL syntax supplied by metadata.
pub fn validate(m: &Manifest) -> Result<(), String> {
    if m.version.is_empty()
        || m.version.len() > 64
        || !m
            .version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
    {
        return Err("Unsupported release version.".into());
    }
    if m.files.len() != 2
        || !crate::managed::TARGETS.iter().all(|t| {
            m.files
                .iter()
                .filter(|f| f.name == t.name && f.dest == t.dest)
                .count()
                == 1
        })
        || m.files
            .iter()
            .any(|f| f.size == 0 || f.size > MAX_DLL_SIZE || !valid_hash(&f.sha256))
    {
        return Err("Unsupported release file layout, size or hash.".into());
    }
    Ok(())
}

pub(crate) fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Expected a regular file.".into());
    }
    if metadata.len() > limit {
        return Err(format!("{} is too large.", path.display()));
    }
    let mut data = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() as u64 > limit {
        return Err(format!("{} is too large.", path.display()));
    }
    Ok(data)
}

/// Hash files without allocating their contents. Count bytes actually read so concurrent growth
/// is still bounded and a signed size is never inferred from metadata alone.
pub(crate) fn fingerprint(path: &Path, limit: u64) -> Result<(u64, String), String> {
    let file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Expected a regular file.".into());
    }
    if metadata.len() > limit {
        return Err(format!("{} is too large.", path.display()));
    }
    let mut reader = file.take(limit + 1);
    let mut buffer = [0; 64 * 1024];
    let mut hash = Sha256::new();
    let mut size = 0;
    loop {
        let n = match reader.read(&mut buffer) {
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result.map_err(|e| e.to_string())?,
        };
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > limit {
            return Err(format!("{} is too large.", path.display()));
        }
        hash.update(&buffer[..n]);
    }
    Ok((size, format!("{:x}", hash.finalize())))
}

pub(crate) fn digest(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn check_file(work: &Path, f: &File) -> Result<(), String> {
    let (size, hash) = fingerprint(&work.join(&f.name), f.size.min(MAX_DLL_SIZE))?;
    if size != f.size || hash != f.sha256 {
        return Err(format!(
            "{}: size or SHA-256 differs from the manifest.",
            f.name
        ));
    }
    Ok(())
}

fn download(url: &str, dest: &Path, limit: u64) -> Result<(), String> {
    if let Some(dir) = std::env::var_os("BGD_DIST") {
        let name = url.rsplit('/').next().unwrap();
        let data = read_bounded(&Path::new(&dir).join(name), limit)?;
        let mut file = fs::File::create(dest).map_err(|e| e.to_string())?;
        return file.write_all(&data).map_err(|e| e.to_string());
    }
    #[cfg(windows)]
    {
        let data = crate::http::get_bounded(url, limit)?;
        fs::write(dest, data).map_err(|e| format!("{}: {e}", dest.display()))
    }
    #[cfg(not(windows))]
    Err("Windows release transport is unavailable.".into())
}

pub fn data_dir() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("BetterGameExperience"))
}

pub fn migrate_data_dir() {
    let (Some(new), Some(local)) = (data_dir(), std::env::var_os("LOCALAPPDATA")) else { return };
    let old = PathBuf::from(local).join("BetterGameDLLs");
    if new.exists() || !old.is_dir() { return; }
    let _ = fs::create_dir_all(&new);
    for name in ["langue.txt", "canal.txt", "installe.txt"] { let _ = fs::copy(old.join(name), new.join(name)); }
}

pub fn prerelease() -> bool {
    data_dir().and_then(|d| fs::read_to_string(d.join("canal.txt")).ok()).is_some_and(|c| c.trim() == "prerelease")
}

pub fn set_prerelease(on: bool) {
    if let Some(dir) = data_dir() {
        let _ = fs::create_dir_all(&dir);
        let _ = fs::write(dir.join("canal.txt"), if on { "prerelease" } else { "release" });
    }
}

pub fn installed_version() -> Option<String> {
    data_dir().and_then(|d| fs::read_to_string(d.join("installe.txt")).ok()).map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

pub fn remember_installed(version: Option<&str>) {
    let Some(dir) = data_dir() else { return };
    let _ = match version {
        Some(v) => fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join("installe.txt"), v)),
        None => fs::remove_file(dir.join("installe.txt")),
    };
}

pub fn is_newer(a: &str, b: &str) -> bool {
    matches!((version_key(&format!("v{a}")), version_key(&format!("v{b}"))), (Some(a), Some(b)) if a > b)
}

#[derive(Deserialize)]
struct ReleaseInfo { tag_name: String, #[serde(default)] draft: bool }

fn pick_newest(list: &[ReleaseInfo]) -> Option<String> {
    list.iter().filter(|r| !r.draft).filter_map(|r| Some((version_key(&r.tag_name)?, &r.tag_name))).max().map(|(_, tag)| tag.clone())
}

fn version_key(tag: &str) -> Option<(u32, u32, u32, bool, String)> {
    let v = tag.strip_prefix('v')?;
    let (core, suffix) = v.split_once('-').map_or((v, None), |(c, s)| (c, Some(s)));
    let mut it = core.split('.').map(|n| n.parse().ok());
    let key = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then(|| (key.0, key.1, key.2, suffix.is_none(), suffix.unwrap_or("").to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::{process::Command, os::windows::process::CommandExt};
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn release_channels_keep_upstream_version_ordering() {
        let list: Vec<ReleaseInfo> = serde_json::from_str(r#"[{"tag_name":"v0.9.0","draft":false},{"tag_name":"v0.10.0-rc.1","draft":false},{"tag_name":"v0.10.0-rc.2","draft":false},{"tag_name":"v0.11.0","draft":true},{"tag_name":"other","draft":false}]"#).unwrap();
        assert_eq!(pick_newest(&list).as_deref(), Some("v0.10.0-rc.2"));
        assert!(is_newer("0.10.0", "0.10.0-rc.2"));
        assert!(is_newer("0.10.0-rc.2", "0.9.0"));
        assert!(!is_newer("dev", "0.10.0"));
        let final_release = [ReleaseInfo { tag_name: "v0.10.0-rc.2".into(), draft: false }, ReleaseInfo { tag_name: "v0.10.0".into(), draft: false }];
        assert_eq!(pick_newest(&final_release).as_deref(), Some("v0.10.0"));
    }
    fn manifest() -> Manifest {
        Manifest {
            version: "0.1.2".into(),
            files: crate::managed::TARGETS
                .iter()
                .map(|t| File {
                    name: t.name.into(),
                    dest: t.dest.into(),
                    size: 5,
                    sha256: "a".repeat(64),
                })
                .collect(),
        }
    }
    #[test]
    fn exact_pair_and_bounded_metadata() {
        let mut m = manifest();
        assert!(validate(&m).is_ok());
        m.files[1].name = m.files[0].name.clone();
        assert!(validate(&m).is_err());
        let mut m = manifest();
        m.files[0].dest = "../outside".into();
        assert!(validate(&m).is_err());
        let mut m = manifest();
        m.version = "../../other".into();
        assert!(validate(&m).is_err());
        let mut m = manifest();
        m.files[0].size = MAX_DLL_SIZE + 1;
        assert!(validate(&m).is_err());
        assert!(verify_with_key(
            &vec![0; MAX_MANIFEST_SIZE as usize + 1],
            b"",
            &SigningKey::from_bytes(&[7; 32]).verifying_key()
        )
        .is_err());
    }
    #[test]
    fn authenticates_exact_bytes_before_parsing() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let data = br#"{"version":"0.1.2","files":[{"name":"BGD_GameCore_XP2.dll","dest":"DLC/Expansion2/Binaries/Win64","size":5,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},{"name":"winmm.dll","dest":"Base/Binaries/Win64Steam","size":5,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}"#;
        let sig = base64::engine::general_purpose::STANDARD.encode(key.sign(data).to_bytes());
        assert!(verify_with_key(data, sig.as_bytes(), &key.verifying_key()).is_ok());
        assert!(verify_with_key(
            data,
            sig.as_bytes(),
            &SigningKey::from_bytes(&[8; 32]).verifying_key()
        )
        .is_err());
        let mut changed = data.to_vec();
        changed.push(b' ');
        assert!(verify_with_key(&changed, sig.as_bytes(), &key.verifying_key()).is_err());
    }
    #[test]
    fn checks_size_even_with_matching_hash() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("sample.dll"), b"abc").unwrap();
        let mut f = File {
            name: "sample.dll".into(),
            dest: String::new(),
            size: 4,
            sha256: digest(b"abc"),
        };
        assert!(check_file(dir.path(), &f).is_err());
        f.size = 3;
        assert!(check_file(dir.path(), &f).is_ok());
    }

    #[test]
    fn download_cleanup_is_idempotent_and_preserves_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("downloads");
        fs::create_dir(&work).unwrap();
        for name in [
            "manifest.json",
            "manifest.json.sig",
            "comctl32.manifest",
            "erreur.txt",
            "releases.json",
        ]
        .into_iter()
        .chain(crate::managed::TARGETS.iter().map(|t| t.name))
        {
            fs::write(work.join(name), b"synthetic download").unwrap();
        }
        let journal = dir.path().join("game/.bettergamedlls/transaction");
        fs::create_dir_all(&journal).unwrap();
        fs::write(journal.join("ready.json"), b"keep recovery").unwrap();
        fs::write(work.join("unrelated"), b"keep unrelated").unwrap();
        assert!(cleanup_downloads(&work).is_err());
        assert_eq!(fs::read(work.join("unrelated")).unwrap(), b"keep unrelated");
        assert_eq!(
            fs::read(journal.join("ready.json")).unwrap(),
            b"keep recovery"
        );
        assert!(!work.join(crate::managed::TARGETS[0].name).exists());
        fs::remove_file(work.join("unrelated")).unwrap();
        cleanup_downloads(&work).unwrap();
        cleanup_downloads(&work).unwrap();
        assert!(!work.exists());
    }

    #[test]
    fn streaming_fingerprints_match_bytes_at_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("synthetic.dll");
        for size in [0, 1, 65535, 65536, 65537, 196608] {
            let bytes = vec![37; size];
            fs::write(&path, &bytes).unwrap();
            assert_eq!(
                fingerprint(&path, size as u64).unwrap(),
                (size as u64, digest(&bytes))
            );
            if size > 0 {
                assert!(fingerprint(&path, size as u64 - 1).is_err());
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn cleanup_does_not_follow_a_replaced_download_directory() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let work = dir.path().join("downloads");
        fs::write(outside.path().join("manifest.json"), b"unrelated manifest").unwrap();
        let status = Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(&work)
            .arg(outside.path())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(cleanup_downloads(&work).is_err());
        assert_eq!(
            fs::read(outside.path().join("manifest.json")).unwrap(),
            b"unrelated manifest"
        );
        fs::remove_dir(work).unwrap();
    }
}
