use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::path::{Path, PathBuf};

const MAX_MODS: usize = 1000;
const MAX_DATABASE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InstalledMod {
    pub id: String,
    pub version: i64,
    pub name: String,
    pub enabled: bool,
    pub gameplay: bool,
}

fn database() -> Option<PathBuf> {
    let root = dirs::data_local_dir()?.join("Firaxis Games");
    [
        "Sid Meier's Civilization VI",
        "Sid Meier's Civilization VI (Epic)",
    ]
    .into_iter()
    .map(|game| root.join(game).join("Mods.sqlite"))
    .filter_map(|path| {
        let meta = path.symlink_metadata().ok()?;
        (meta.is_file() && meta.len() <= MAX_DATABASE_BYTES).then(|| (meta.modified().ok(), path))
    })
    .max_by_key(|(modified, _)| *modified)
    .map(|(_, path)| path)
}

/// Reads a copy so the game can keep the database open and locked.
pub(super) fn installed_mods() -> Option<Vec<InstalledMod>> {
    let source = database()?;
    let copy = tempfile::NamedTempFile::new().ok()?;
    std::fs::copy(&source, copy.path()).ok()?;
    let result = open(copy.path()).and_then(|db| read(&db));
    match result {
        Ok(mods) => Some(mods),
        Err(error) => {
            eprintln!("[companion:mod-check] {error}");
            None
        }
    }
}

fn open(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
}

fn clean_name(name: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in name.chars() {
        match c {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Lists workshop and local mods. Mods shipped with the game are skipped.
pub(super) fn read(db: &Connection) -> rusqlite::Result<Vec<InstalledMod>> {
    let group: Option<i64> = db
        .query_row(
            "SELECT ModGroupRowId FROM ModGroups WHERE Selected = 1 ORDER BY SortIndex LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let mut statement = db.prepare(
        "SELECT m.ModId, m.Version, s.Path,
            (SELECT Value FROM ModProperties p WHERE p.ModRowId = m.ModRowId AND p.Name = 'Name'),
            (SELECT Text FROM LocalizedText l, ModProperties p
               WHERE p.ModRowId = m.ModRowId AND p.Name = 'Name' AND l.ModRowId = m.ModRowId
                 AND l.Tag = p.Value AND l.Locale = 'en_US'),
            (SELECT Value FROM ModProperties p WHERE p.ModRowId = m.ModRowId AND p.Name = 'AffectsSavedGames'),
            (SELECT Value FROM ModProperties p WHERE p.ModRowId = m.ModRowId
               AND p.Name IN ('EnabledByDefault', 'EnableByDefault') LIMIT 1),
            (SELECT Disabled FROM ModGroupItems i WHERE i.ModRowId = m.ModRowId AND i.ModGroupRowId = ?1),
            EXISTS(SELECT 1 FROM Components c WHERE c.ModRowId = m.ModRowId
               AND c.ComponentType IN ('AddGameplayScripts', 'UpdateDatabase'))
         FROM Mods m JOIN ScannedFiles s ON s.ScannedFileRowId = m.ScannedFileRowId
         ORDER BY m.ModRowId",
    )?;
    let rows = statement.query_map([group], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?,
            row.get::<_, Option<bool>>(7)?,
            row.get::<_, bool>(8)?,
        ))
    })?;
    let mut mods = Vec::new();
    for row in rows {
        let (id, version, path, name, localized, affects, default_on, disabled, changes_rules) =
            row?;
        let path = path.replace('\\', "/").to_ascii_lowercase();
        if !path.contains("/workshop/content/") && !path.contains("/mods/") {
            continue;
        }
        let truthy = |value: &Option<String>| {
            value
                .as_deref()
                .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        };
        let enabled = match disabled {
            Some(disabled) => !disabled,
            None => truthy(&default_on),
        };
        // Many UI mods never declare AffectsSavedGames, so also look at what the mod loads.
        let gameplay = changes_rules
            && !affects
                .as_deref()
                .is_some_and(|v| v == "0" || v.eq_ignore_ascii_case("false"));
        let name = clean_name(localized.as_deref().or(name.as_deref()).unwrap_or(&id));
        mods.push(InstalledMod {
            id,
            version,
            name: name.chars().take(80).collect(),
            enabled,
            gameplay,
        });
        if mods.len() >= MAX_MODS {
            break;
        }
    }
    Ok(mods)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ScannedFiles(ScannedFileRowId INTEGER PRIMARY KEY, Path TEXT, LastWriteTime INTEGER);
             CREATE TABLE Mods(ModRowId INTEGER PRIMARY KEY, ScannedFileRowId INTEGER, ModId TEXT, Version INTEGER);
             CREATE TABLE ModProperties(ModRowId INTEGER, Name TEXT, Value TEXT);
             CREATE TABLE LocalizedText(ModRowId INTEGER, Tag TEXT, Locale TEXT, Text TEXT);
             CREATE TABLE Components(ComponentRowId INTEGER PRIMARY KEY, ModRowId INTEGER, ComponentType TEXT);
             CREATE TABLE ModGroups(ModGroupRowId INTEGER PRIMARY KEY, Name TEXT, CanDelete BOOLEAN, Selected BOOLEAN, SortIndex INTEGER);
             CREATE TABLE ModGroupItems(ModGroupRowId INTEGER, ModRowId INTEGER, Disabled BOOLEAN);
             INSERT INTO ModGroups VALUES (1, 'Default', 0, 0, 0), (2, 'Ranked', 1, 1, 100);
             INSERT INTO ScannedFiles VALUES
               (1, 'C:/Games/steamapps/common/Civ6/DLC/Expansion2/Expansion2.modinfo', 0),
               (2, 'C:/Games/steamapps/workshop/content/289070/100/Balance.modinfo', 0),
               (3, 'C:/Games/steamapps/workshop/content/289070/200/Panel.modinfo', 0),
               (4, 'C:/Users/Player/Documents/My Games/Civ6/Mods/local/Local.modinfo', 0),
               (5, 'C:/Games/steamapps/workshop/content/289070/300/Helper.modinfo', 0),
               (6, 'C:/Games/steamapps/workshop/content/289070/400/Cleaner.modinfo', 0);
             INSERT INTO Mods VALUES (1, 1, 'official', 1), (2, 2, 'balance', 70501), (3, 3, 'panel', 4), (4, 4, 'local', 2), (5, 5, 'helper', 180), (6, 6, 'cleaner', 4);
             INSERT INTO ModProperties VALUES
               (2, 'Name', 'Balance [COLOR_RED]Test[ENDCOLOR] 7.5.1'),
               (3, 'Name', 'LOC_PANEL_NAME'), (3, 'AffectsSavedGames', '0'),
               (4, 'Name', 'Local mod'),
               (5, 'Name', 'Helper'), (5, 'EnabledByDefault', '1'),
               (6, 'Name', 'Cleaner');
             INSERT INTO Components(ModRowId, ComponentType) VALUES
               (2, 'UpdateDatabase'), (3, 'UpdateDatabase'), (3, 'ReplaceUIScript'), (4, 'AddGameplayScripts'),
               (5, 'UpdateDatabase'), (6, 'ImportFiles'), (6, 'UpdateText');
             INSERT INTO LocalizedText VALUES (3, 'LOC_PANEL_NAME', 'en_US', 'Panel'), (3, 'LOC_PANEL_NAME', 'fr_FR', 'Panneau');
             INSERT INTO ModGroupItems VALUES (1, 2, 1), (2, 2, 0), (2, 3, 0), (2, 4, 1), (2, 6, 0);",
        )
        .unwrap();
        db
    }

    #[test]
    fn reads_enabled_state_from_the_selected_group() {
        let mods = read(&fixture()).unwrap();
        let summary: Vec<_> = mods
            .iter()
            .map(|m| {
                (
                    m.id.as_str(),
                    m.version,
                    m.name.as_str(),
                    m.enabled,
                    m.gameplay,
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("balance", 70501, "Balance Test 7.5.1", true, true),
                ("panel", 4, "Panel", true, false),
                ("local", 2, "Local mod", false, true),
                ("helper", 180, "Helper", true, true),
                ("cleaner", 4, "Cleaner", true, false),
            ]
        );
    }

    #[test]
    fn treats_an_unselected_profile_as_default_only() {
        let db = fixture();
        db.execute_batch("UPDATE ModGroups SET Selected = 0")
            .unwrap();
        let enabled: Vec<_> = read(&db)
            .unwrap()
            .into_iter()
            .filter(|m| m.enabled)
            .map(|m| m.id)
            .collect();
        assert_eq!(enabled, vec!["helper"]);
    }
}
