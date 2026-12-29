use super::model::{Failure, Result};
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const KEEP: u32 = 500;
const KEYS: [&str; 3] = ["AI_MasterLogging", "AutoSaveFrequency", "AutoSaveKeepCount"];

#[derive(Clone, Copy, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    pub logging: Option<bool>,
    frequency: Option<u32>,
    keep: Option<u32>,
    ready: bool,
    pub running: Option<bool>,
}

/// When the running Civ started, in milliseconds since 1970.
#[cfg(windows)]
pub(super) fn running_since(process: Option<u32>) -> Option<u64> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    const TO_1970_MS: u64 = 11_644_473_600_000;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process?);
        if handle.is_null() {
            return None;
        }
        let mut times: [FILETIME; 4] = std::mem::zeroed();
        let [start, exit, kernel, user] = &mut times;
        let read = GetProcessTimes(handle, start, exit, kernel, user) != 0;
        CloseHandle(handle);
        let ticks = u64::from(start.dwHighDateTime) << 32 | u64::from(start.dwLowDateTime);
        read.then(|| (ticks / 10_000).saturating_sub(TO_1970_MS))
    }
}
#[cfg(not(windows))]
pub(super) fn running_since(_: Option<u32>) -> Option<u64> {
    None
}

/// Which versions of Civ are running: DirectX 11 and DirectX 12.
pub(super) fn running_games() -> Option<(bool, bool)> {
    games().map(|(found, _)| found)
}

#[cfg(windows)]
pub(super) fn games() -> Option<((bool, bool), Option<u32>)> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::*,
    };
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let mut ok = Process32FirstW(handle, &mut entry);
        let mut found = (false, false);
        let mut pid = None;
        let found = loop {
            if ok == 0 {
                break (GetLastError() == ERROR_NO_MORE_FILES).then_some((found, pid));
            }
            let name = String::from_utf16_lossy(&entry.szExeFile);
            let name = name.split('\0').next().unwrap_or_default();
            let dx11 = name.eq_ignore_ascii_case("CivilizationVI.exe");
            let dx12 = name.eq_ignore_ascii_case("CivilizationVI_DX12.exe");
            found = (found.0 || dx11, found.1 || dx12);
            if dx11 || dx12 {
                pid = Some(entry.th32ProcessID);
            }
            ok = Process32NextW(handle, &mut entry);
        };
        CloseHandle(handle);
        found
    }
}
#[cfg(not(windows))]
pub(super) fn games() -> Option<((bool, bool), Option<u32>)> {
    None
}

pub(super) fn running() -> Option<bool> {
    running_games().map(|(dx11, dx12)| dx11 || dx12)
}

fn parse(text: &str) -> Option<[u32; 3]> {
    let mut values = [None; 3];
    for line in text.trim_start_matches('\u{feff}').lines() {
        let mut fields = line.split(';').next()?.split_whitespace();
        let Some(key) = fields.next() else { continue };
        if let Some(i) = KEYS.iter().position(|k| key.eq_ignore_ascii_case(k)) {
            if values[i].is_some() {
                return None;
            }
            values[i] = Some(fields.next()?.parse().ok()?);
            if fields.next().is_some() {
                return None;
            }
        }
    }
    Some([values[0]?, values[1]?, values[2]?])
}

fn profile(roots: impl IntoIterator<Item = PathBuf>) -> Option<(PathBuf, String)> {
    for root in roots {
        let mut profiles = [
            "Sid Meier's Civilization VI",
            "Sid Meier's Civilization VI (Epic)",
        ]
        .map(|game| root.join(game));
        profiles.sort_by_key(|p| {
            std::cmp::Reverse(
                p.join("UserOptions.txt")
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok(),
            )
        });
        for dir in profiles {
            for name in ["UserOptions.txt", "AppOptions.txt"] {
                let path = dir.join(name);
                if !path
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.len() <= 256 * 1024)
                {
                    continue;
                }
                let Ok(text) = fs::read_to_string(&path) else {
                    continue;
                };
                if parse(&text).is_some() {
                    return Some((path, text));
                }
            }
        }
    }
    None
}

pub(super) fn logs_folder() -> Option<PathBuf> {
    current().and_then(|(path, _)| Some(path.parent()?.join("Logs")))
}

fn current() -> Option<(PathBuf, String)> {
    profile(
        dirs::data_local_dir()
            .map(|p| p.join("Firaxis Games"))
            .into_iter()
            .chain(dirs::document_dir().map(|p| p.join("My Games"))),
    )
}

pub(super) fn status(running: Option<bool>) -> Status {
    let Some([logging, frequency, keep]) = current().and_then(|(_, s)| parse(&s)) else {
        return Status {
            running,
            ..Default::default()
        };
    };
    Status {
        logging: Some(logging != 0),
        frequency: Some(frequency),
        keep: Some(keep),
        ready: logging != 0 && frequency == 1 && keep >= KEEP,
        running,
    }
}

pub(super) fn enable() -> Result<()> {
    let (path, text) = current().ok_or_else(|| Failure::new("capture_options_failed"))?;
    update(&path, &text, running)
}

fn update(path: &Path, text: &str, check: impl Fn() -> Option<bool>) -> Result<()> {
    let failed = || Failure::new("capture_options_failed");
    let closed = || {
        if check() == Some(false) {
            Ok(())
        } else {
            Err(Failure::new("capture_close_game"))
        }
    };
    closed()?;
    let [_, _, keep] = parse(text).ok_or_else(failed)?;
    let mut output = String::new();
    for line in text.split_inclusive('\n') {
        let mut fields = line.trim_start_matches('\u{feff}').split_whitespace();
        if let Some(i) = fields
            .next()
            .and_then(|key| KEYS.iter().position(|k| key.eq_ignore_ascii_case(k)))
        {
            let value = fields
                .next()
                .ok_or_else(failed)?
                .split(';')
                .next()
                .ok_or_else(failed)?;
            let (before, after) = line.split_once(value).ok_or_else(failed)?;
            output.push_str(before);
            output.push_str(&[1, 1, keep.max(KEEP)][i].to_string());
            output.push_str(after);
        } else {
            output.push_str(line);
        }
    }
    if output == text {
        return Ok(());
    }
    let err = |e| Failure::diagnostic("capture_options_failed", e);
    let mut stage =
        tempfile::NamedTempFile::new_in(path.parent().ok_or_else(failed)?).map_err(err)?;
    stage.write_all(output.as_bytes()).map_err(err)?;
    stage.as_file().sync_all().map_err(err)?;
    let backup = path.with_extension("txt.civup.bak");
    if !backup.exists() {
        let mut original =
            tempfile::NamedTempFile::new_in(path.parent().ok_or_else(failed)?).map_err(err)?;
        original.write_all(text.as_bytes()).map_err(err)?;
        original.as_file().sync_all().map_err(err)?;
        original
            .persist_noclobber(backup)
            .map_err(|e| err(e.error))?;
    }
    closed()?;
    if fs::read_to_string(path).map_err(err)? != text {
        return Err(failed());
    }
    stage.persist(path).map_err(|e| err(e.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_updates_a_closed_profile_and_preserves_original() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Sid Meier's Civilization VI (Epic)");
        fs::create_dir(&dir).unwrap();
        let text = "\u{feff}[Gameplay]\r\n;AI_MasterLogging 1\r\nAI_MasterLogging 0\r\nAutoSaveFrequency  4 ; comment\r\nAutoSaveKeepCount 10";
        let path = dir.join("UserOptions.txt");
        fs::write(&path, text).unwrap();
        assert_eq!(profile([tmp.path().into()]).unwrap().0, path);
        for state in [Some(true), None] {
            assert!(update(&path, text, || state).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
        }
        update(&path, text, || Some(false)).unwrap();
        let result = fs::read_to_string(&path).unwrap();
        assert_eq!(parse(&result), Some([1, 1, KEEP]));
        assert!(result.contains("  1 ; comment\r\n"));
        assert_eq!(
            fs::read_to_string(path.with_extension("txt.civup.bak")).unwrap(),
            text
        );
        assert!(parse("AI_MasterLogging 1").is_none());
    }
}
