//! Reads the uncompressed header at the start of a Civ VI save: turn, speed and each full civilization's slot.
//! Mirrors `packages/civ6-save-metadata/src/save-metadata.ts`.

const START_ACTOR: [u8; 4] = [0x58, 0xba, 0x7f, 0x4c];
const END_UNCOMPRESSED: [u8; 4] = [0x00, 0x00, 0x01, 0x00];
const COMPRESSED_DATA_END: [u8; 4] = [0x00, 0x00, 0xff, 0xff];
const GAME_TURN: [u8; 4] = [0x9d, 0x2c, 0xe6, 0xbd];
const GAME_SPEED: [u8; 4] = [0x99, 0xb0, 0xd9, 0x05];
const GAME_RANDOM_SEED: [u8; 4] = [0x8c, 0x54, 0xee, 0x04];
const MAP_RANDOM_SEED: [u8; 4] = [0x7c, 0xc7, 0xc5, 0x96];
const ACTOR_NAME: [u8; 4] = [0x2f, 0x5c, 0x5e, 0x9d];
const LEADER_NAME: [u8; 4] = [0x5f, 0x5e, 0xcd, 0xe8];
const ACTOR_TYPE: [u8; 4] = [0xbe, 0xab, 0x55, 0xca];
const ACTOR_AI_HUMAN: [u8; 4] = [0x95, 0xb9, 0x42, 0xce];
const ACTOR_DESCRIPTION: [u8; 4] = [0x65, 0x19, 0x9b, 0xff];
/// `Name@76561…` for a player who is on Steam.
const PLAYER_ACCOUNT: [u8; 4] = [0x9a, 0x24, 0x72, 0x8e];
const SLOT_HEADERS: [[u8; 4]; 12] = [
    [0xc8, 0x9b, 0x5f, 0x65],
    [0x5e, 0xab, 0x58, 0x12],
    [0xe4, 0xfa, 0x51, 0x8b],
    [0x72, 0xca, 0x56, 0xfc],
    [0xd1, 0x5f, 0x32, 0x62],
    [0x47, 0x6f, 0x35, 0x15],
    [0xfd, 0x3e, 0x3c, 0x8c],
    [0x6b, 0x0e, 0x3b, 0xfb],
    [0xfa, 0x13, 0x84, 0x6b],
    [0x6c, 0x23, 0x83, 0x1c],
    [0xf4, 0x14, 0x18, 0xaa],
    [0x62, 0x24, 0x1f, 0xdd],
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SavePlayer {
    pub slot: u8,
    pub name: Option<String>,
    pub leader: Option<String>,
    pub civilization: String,
    pub human: Option<bool>,
    pub steam_id: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SaveHeader {
    /// Game and map seed, which tell one game from another.
    pub seeds: [Option<u32>; 2],
    pub turn: Option<u32>,
    pub speed: Option<String>,
    pub players: Vec<SavePlayer>,
}

#[derive(Clone, Debug, PartialEq)]
enum Data {
    Skip,
    Int(u32),
    Bool(bool),
    Text(String),
    Other,
}

struct Entry {
    marker: [u8; 4],
    data: Data,
}

#[derive(Default)]
struct Actor {
    slot: Option<u8>,
    name: Option<String>,
    leader: Option<String>,
    kind: Option<String>,
    ai_human: Option<u32>,
    steam_id: Option<u64>,
    player: Option<String>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: u32,
}

type Parse<T> = std::result::Result<T, ()>;

impl Reader<'_> {
    fn u8_at(&self, at: usize) -> Parse<u8> {
        self.bytes.get(at).copied().ok_or(())
    }
    fn u16_at(&self, at: usize) -> Parse<u32> {
        Ok(u32::from(self.u8_at(at)?) | u32::from(self.u8_at(at + 1)?) << 8)
    }
    fn u24_at(&self, at: usize) -> Parse<u32> {
        Ok(self.u16_at(at)? | u32::from(self.u8_at(at + 2)?) << 16)
    }
    fn u32_at(&self, at: usize) -> Parse<u32> {
        Ok(self.u24_at(at)? | u32::from(self.u8_at(at + 3)?) << 24)
    }
    fn slice(&self, at: usize, len: usize) -> Parse<&[u8]> {
        self.bytes.get(at..at.checked_add(len).ok_or(())?).ok_or(())
    }
    fn find(&self, needle: &[u8], from: usize) -> Option<usize> {
        self.bytes
            .get(from..)?
            .windows(needle.len())
            .position(|window| window == needle)
            .map(|index| from + index)
    }

    /// The first number stored under a marker anywhere in the header.
    fn packet_int(&self, marker: &[u8; 4]) -> Option<u32> {
        let mut from = 0;
        while let Some(at) = self.find(marker, from) {
            if matches!(self.u32_at(at + 4), Ok(2 | 3)) {
                return self.u32_at(at + 16).ok();
            }
            from = at + 1;
        }
        None
    }

    fn entry(&mut self) -> Parse<Entry> {
        if self.depth > 16 {
            return Err(());
        }
        while self.pos + 8 < self.bytes.len() {
            let start = self.pos;
            let marker: [u8; 4] = self.slice(start, 4)?.try_into().map_err(|_| ())?;
            let kind = self.u32_at(start + 4)?;
            self.pos += 8;
            if u32::from_le_bytes(marker) < 256 || kind == 0 {
                return Ok(Entry {
                    marker,
                    data: Data::Skip,
                });
            }
            if kind == 0x18 || self.slice(start + 4, 2)? == [0x78, 0x9c] {
                self.pos = self
                    .find(&COMPRESSED_DATA_END, self.pos)
                    .map_or(self.bytes.len(), |end| end + COMPRESSED_DATA_END.len());
                return Ok(Entry {
                    marker,
                    data: Data::Other,
                });
            }
            let data = match kind {
                1 => {
                    self.pos += 8;
                    let value = self.u8_at(self.pos)? != 0;
                    self.pos += 4;
                    Data::Bool(value)
                }
                2 => {
                    self.pos += 8;
                    let value = self.u32_at(self.pos)?;
                    self.pos += 4;
                    Data::Int(value)
                }
                0x0a => self.array_a()?,
                3 => {
                    self.pos += 12;
                    Data::Other
                }
                0x15 => {
                    self.pos += if self.slice(self.pos, 4)? == [0, 0, 0, 0x80] {
                        20
                    } else {
                        12
                    };
                    Data::Other
                }
                4 | 5 => self.string()?,
                6 => self.utf_string()?,
                0x14 | 0x0d => {
                    self.pos += 16;
                    Data::Other
                }
                0x0b => self.array_b()?,
                _ => {
                    self.pos = start + 1;
                    continue;
                }
            };
            return Ok(Entry { marker, data });
        }
        Err(())
    }

    fn array_a(&mut self) -> Parse<Data> {
        self.pos += 8;
        let len = self.u32_at(self.pos)?;
        self.pos += 4;
        self.depth += 1;
        for _ in 0..len {
            if self.u32_at(self.pos)? > len {
                break;
            }
            self.entry()?;
        }
        self.depth -= 1;
        Ok(Data::Other)
    }

    fn array_b(&mut self) -> Parse<Data> {
        self.pos += 8;
        let len = self.u32_at(self.pos)?;
        self.pos += 4;
        self.depth += 1;
        for _ in 0..len {
            if self.u8_at(self.pos)? != 0x0a {
                break;
            }
            self.pos += 16;
            let mut safety = 0;
            while self.pos + 8 < self.bytes.len() && safety < 200 {
                safety += 1;
                if self.entry()?.data == Data::Text("1".into()) {
                    break;
                }
            }
        }
        self.depth -= 1;
        Ok(Data::Other)
    }

    fn string(&mut self) -> Parse<Data> {
        let len = self.u24_at(self.pos)? as usize;
        self.pos += 2;
        match self.u8_at(self.pos + 1)? {
            0 | 0x20 => {
                self.pos += 10;
                Ok(Data::Other)
            }
            0x21 => {
                self.pos += 6;
                let end = self.find(&[0], self.pos).ok_or(())?;
                let text = String::from_utf8_lossy(&self.bytes[self.pos..end]).into_owned();
                self.pos += len;
                Ok(Data::Text(text))
            }
            _ => Ok(Data::Other),
        }
    }

    fn utf_string(&mut self) -> Parse<Data> {
        let len = self.u16_at(self.pos)? as usize * 2;
        self.pos += 2;
        if self.slice(self.pos, 6)? != [0x00, 0x21, 0x02, 0x00, 0x00, 0x00] {
            return Ok(Data::Other);
        }
        self.pos += 6;
        let units: Vec<u16> = self
            .slice(self.pos, len.saturating_sub(2))?
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        self.pos += len;
        Ok(Data::Text(String::from_utf16_lossy(&units)))
    }
}

fn text(data: Data) -> Option<String> {
    match data {
        Data::Text(value)
            if !value.is_empty()
                && !value.starts_with("ERROR ")
                && !value.starts_with("UNKNOWN") =>
        {
            Some(value)
        }
        _ => None,
    }
}

/// `None` when the bytes are not a readable Civ VI save.
pub fn parse(bytes: &[u8]) -> Option<SaveHeader> {
    if bytes.get(..4)? != b"CIV6" {
        return None;
    }
    let mut reader = Reader {
        bytes,
        pos: 0,
        depth: 0,
    };
    reader.pos = reader.find(&GAME_SPEED, 4)?;
    let mut header = SaveHeader::default();
    let mut actors: Vec<Actor> = Vec::new();
    let mut current: Option<usize> = None;
    let mut whole = false;
    while reader.pos + 4 < bytes.len() {
        if bytes[reader.pos..reader.pos + 4] == END_UNCOMPRESSED {
            whole = true;
            break;
        }
        let Ok(entry) = reader.entry() else { break };
        if let Some(slot) = SLOT_HEADERS
            .iter()
            .position(|marker| *marker == entry.marker)
        {
            actors.push(Actor {
                slot: Some(slot as u8),
                ..Default::default()
            });
            current = Some(actors.len() - 1);
            continue;
        }
        if current.is_none() && entry.marker == START_ACTOR {
            actors.push(Actor::default());
            current = Some(actors.len() - 1);
            continue;
        }
        if entry.marker == ACTOR_DESCRIPTION {
            current = None;
            continue;
        }
        match (entry.marker, &entry.data) {
            (GAME_TURN, Data::Int(turn)) if header.turn.is_none() => header.turn = Some(*turn),
            (GAME_SPEED, _) if header.speed.is_none() => header.speed = text(entry.data.clone()),
            _ => {}
        }
        if let Some(actor) = current.and_then(|index| actors.get_mut(index)) {
            match entry.marker {
                ACTOR_NAME => actor.name = text(entry.data),
                LEADER_NAME => actor.leader = text(entry.data),
                ACTOR_TYPE => actor.kind = text(entry.data),
                PLAYER_ACCOUNT => {
                    if let Some(account) = text(entry.data) {
                        let (name, id) = account.rsplit_once('@').unwrap_or((&account, ""));
                        actor.player = Some(name.to_owned()).filter(|name| !name.is_empty());
                        actor.steam_id = id.parse().ok();
                    }
                }
                ACTOR_AI_HUMAN => {
                    if let Data::Int(value) = entry.data {
                        actor.ai_human = Some(value);
                    }
                }
                _ => {}
            }
        }
    }
    // A header read in part would list only some of the players.
    if !whole {
        actors.clear();
    }
    for slot in 0..SLOT_HEADERS.len() as u8 {
        let Some(actor) = actors.iter().find(|actor| {
            actor.slot == Some(slot)
                && actor.ai_human != Some(2)
                && actor.kind.as_deref() == Some("CIVILIZATION_LEVEL_FULL_CIV")
                && actor.name.is_some()
        }) else {
            continue;
        };
        header.players.push(SavePlayer {
            slot,
            name: actor.player.clone(),
            leader: actor.leader.clone(),
            civilization: actor.name.clone().unwrap_or_default(),
            human: match actor.ai_human {
                Some(3) => Some(true),
                Some(1) => Some(false),
                _ => None,
            },
            steam_id: actor.steam_id,
        });
    }
    header.seeds = [GAME_RANDOM_SEED, MAP_RANDOM_SEED].map(|marker| reader.packet_int(&marker));
    Some(header)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn int(marker: [u8; 4], value: u32) -> Vec<u8> {
        let mut out = marker.to_vec();
        out.extend(2u32.to_le_bytes());
        out.extend([0; 8]);
        out.extend(value.to_le_bytes());
        out
    }

    fn string(marker: [u8; 4], value: &str) -> Vec<u8> {
        let mut out = marker.to_vec();
        out.extend(5u32.to_le_bytes());
        let len = (value.len() + 1) as u32;
        out.extend(&len.to_le_bytes()[..2]);
        out.extend([0x00, 0x21, 0, 0, 0, 0]);
        out.extend(value.as_bytes());
        out.push(0);
        out
    }

    pub fn header_bytes(players: &[(u8, &str, &str, u32)]) -> Vec<u8> {
        header_at(42, players)
    }

    /// A header with the game and map seed set to `seed`.
    pub fn seeded(seed: u32, turn: u32, players: &[(u8, &str, &str, u32)]) -> Vec<u8> {
        let mut out = header_at(turn, players);
        out.extend(int(GAME_RANDOM_SEED, seed));
        out.extend(int(MAP_RANDOM_SEED, seed));
        out
    }

    pub fn header_at(turn: u32, players: &[(u8, &str, &str, u32)]) -> Vec<u8> {
        let mut out = b"CIV6".to_vec();
        out.extend([0; 12]);
        out.extend(string(GAME_SPEED, "GAMESPEED_ONLINE"));
        out.extend(int(GAME_TURN, turn));
        for (slot, leader, civ, ai_human) in players {
            out.extend(int(SLOT_HEADERS[*slot as usize], 1));
            out.extend(string(ACTOR_TYPE, "CIVILIZATION_LEVEL_FULL_CIV"));
            out.extend(string(ACTOR_NAME, civ));
            out.extend(string(LEADER_NAME, leader));
            if *ai_human == 3 {
                let account = format!("A@b@{}", 76561197960265729 + u64::from(*slot));
                out.extend(string(PLAYER_ACCOUNT, &account));
            }
            out.extend(int(ACTOR_AI_HUMAN, *ai_human));
            out.extend(int(ACTOR_DESCRIPTION, 0));
        }
        out.extend(END_UNCOMPRESSED);
        out.extend([0; 16]);
        out
    }

    #[test]
    fn reads_turn_speed_and_each_slot() {
        let bytes = header_bytes(&[
            (0, "LEADER_ELEANOR_ENGLAND", "CIVILIZATION_ENGLAND", 3),
            (2, "LEADER_QIN", "CIVILIZATION_CHINA", 1),
        ]);
        let header = parse(&bytes).unwrap();
        assert_eq!(header.seeds, [None, None]);
        assert_eq!(header.turn, Some(42));
        assert_eq!(header.speed.as_deref(), Some("GAMESPEED_ONLINE"));
        assert_eq!(
            header.players,
            vec![
                SavePlayer {
                    slot: 0,
                    name: Some("A@b".into()),
                    leader: Some("LEADER_ELEANOR_ENGLAND".into()),
                    civilization: "CIVILIZATION_ENGLAND".into(),
                    human: Some(true),
                    steam_id: Some(76561197960265729),
                },
                SavePlayer {
                    slot: 2,
                    name: None,
                    leader: Some("LEADER_QIN".into()),
                    civilization: "CIVILIZATION_CHINA".into(),
                    human: Some(false),
                    steam_id: None,
                },
            ]
        );
    }

    #[test]
    fn other_files_are_refused_and_a_cut_header_lists_no_players() {
        assert!(parse(b"PK\x03\x04").is_none());
        let bytes = header_bytes(&[
            (0, "LEADER_A", "CIVILIZATION_A", 3),
            (1, "LEADER_B", "CIVILIZATION_B", 3),
        ]);
        for len in 0..bytes.len() - 20 {
            let players = parse(&bytes[..len]).map(|header| header.players);
            assert!(players.is_none_or(|players| players.is_empty()), "{len}");
        }
        assert_eq!(parse(&bytes).unwrap().players.len(), 2);
    }

    #[test]
    #[ignore = "reads a real save named in CIVUP_TEST_SAVE"]
    fn reads_a_real_save() {
        let path = std::env::var("CIVUP_TEST_SAVE").unwrap();
        let header = parse(&std::fs::read(path).unwrap()).unwrap();
        eprintln!("{header:?}");
        assert!(!header.players.is_empty());
    }
}
