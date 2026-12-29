//! One player's maintenance and military strength from a Civ VI save, walking the layout of civup-analyzer's players.ts.

use flate2::{Decompress, FlushDecompress, Status};

const CHUNK: usize = 64 * 1024;
const MAX_INFLATED: usize = 64 * 1024 * 1024;
const END_COMPRESSED: [u8; 8] = [0x00, 0x00, 0xff, 0xff, 0x02, 0x00, 0x00, 0x00];
/// Places in the state that look like the player's block, before giving up.
const MAX_BLOCKS: usize = 64;
/// Anything above this is a misread layout, not a maintenance bill.
const MAX_MAINTENANCE: f64 = 10_000.0;

type Stats = (u32, u32);
type Types = std::collections::BTreeMap<u32, Stats>;

#[derive(Default)]
pub struct Values {
    pub maintenance: Option<f64>,
    base: Option<u32>,
    missing: Vec<Unit>,
    types: Types,
    borrowed: std::collections::BTreeMap<u32, Option<Stats>>,
}

#[derive(Default)]
pub struct Definitions {
    types: std::collections::BTreeMap<u32, Option<Stats>>,
    borrowed: std::collections::BTreeMap<u32, Option<Stats>>,
    wanted: std::collections::BTreeSet<u32>,
}

impl Definitions {
    fn merge(
        types: &mut std::collections::BTreeMap<u32, Option<Stats>>,
        kind: u32,
        stats: Option<Stats>,
    ) {
        types
            .entry(kind)
            .and_modify(|prior| {
                if *prior != stats {
                    *prior = None;
                }
            })
            .or_insert(stats);
    }

    pub fn include(&mut self, values: &Values) {
        for (&kind, &stats) in &values.types {
            Self::merge(&mut self.types, kind, Some(stats));
            self.wanted.remove(&kind);
        }
        for (&kind, &stats) in &values.borrowed {
            Self::merge(&mut self.borrowed, kind, stats);
            self.wanted.remove(&kind);
        }
        for u in &values.missing {
            if !self.types.contains_key(&u.kind) && !self.borrowed.contains_key(&u.kind) {
                self.wanted.insert(u.kind);
            }
        }
    }
}

impl Values {
    pub fn strength(&self, definitions: &Definitions) -> Option<u32> {
        self.missing.iter().try_fold(self.base?, |total, u| {
            let stats = definitions
                .types
                .get(&u.kind)
                .or_else(|| self.borrowed.get(&u.kind))
                .or_else(|| definitions.borrowed.get(&u.kind))
                .copied()
                .flatten()?;
            total.checked_add(u.strength(stats)?)
        })
    }

    #[cfg(test)]
    pub fn without_army(maintenance: Option<f64>) -> Self {
        Self {
            maintenance,
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Unit {
    kind: u32,
    damage: u32,
}

impl Unit {
    fn strength(&self, (hp, attack): Stats) -> Option<u32> {
        let left = hp.checked_sub(self.damage)?;
        if hp == 0 {
            return Some(0);
        }
        Some((u64::from(attack) * u64::from(left) / u64::from(hp)) as u32)
    }
}
fn unit_table<'a>(mut c: Cursor<'a>) -> Option<&'a [u8]> {
    c.skip(8)?;
    c.list(8)?;
    c.skip(4)?;
    c.map(4)?;
    c.list(12)?;
    c.skip(29)?;
    c.each(|c| {
        c.skip(16)?;
        c.lists([8, 4])
    })?;
    c.each(|c| {
        let key = c.u32()?;
        c.skip(8)?;
        c.expect(key)?;
        c.list(4)?;
        c.skip(4)
    })?;
    c.list(1)?;
    c.skip(8)?;
    c.lists([4; 3])?;
    for _ in 0..c.u24()? {
        c.skip(13)?;
        c.list(16)?;
        c.expect(5)?;
        c.skip(35)?;
        c.maps(6)?;
    }
    c.skip(12)?;
    for _ in 0..4 {
        c.flags()?;
    }
    c.maps(5)?;
    c.skip(8)?;
    let count = c.count(20_000)?;
    c.take(count * 319)
}

// Great People can be present in the roster without a record in the player's unit table.
const fn unit_hash(name: &str) -> u32 {
    let bytes = name.as_bytes();
    let mut crc = u32::MAX;
    let mut i = 0;
    while i < bytes.len() {
        crc ^= bytes[i] as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = (crc >> 1) ^ if crc & 1 != 0 { 0xedb88320 } else { 0 };
            bit += 1;
        }
        i += 1;
    }
    crc
}

const NONCOMBATANTS: &[u32] = &[
    unit_hash("UNIT_GREAT_GENERAL"),
    unit_hash("UNIT_GREAT_ADMIRAL"),
    unit_hash("UNIT_GREAT_ENGINEER"),
    unit_hash("UNIT_GREAT_MERCHANT"),
    unit_hash("UNIT_GREAT_PROPHET"),
    unit_hash("UNIT_GREAT_SCIENTIST"),
    unit_hash("UNIT_GREAT_WRITER"),
    unit_hash("UNIT_GREAT_ARTIST"),
    unit_hash("UNIT_GREAT_MUSICIAN"),
    unit_hash("UNIT_GREAT_DIPLOMAT"),
    unit_hash("UNIT_COMANDANTE_GENERAL"),
    unit_hash("UNIT_SETTLER"),
    unit_hash("UNIT_BUILDER"),
    unit_hash("UNIT_TRADER"),
    unit_hash("UNIT_SPY"),
    unit_hash("UNIT_ARCHAEOLOGIST"),
    unit_hash("UNIT_NATURALIST"),
    unit_hash("UNIT_ROCK_BAND"),
    unit_hash("UNIT_MISSIONARY"),
    unit_hash("UNIT_APOSTLE"),
    unit_hash("UNIT_INQUISITOR"),
    unit_hash("UNIT_GURU"),
    unit_hash("UNIT_MONK"),
    unit_hash("UNIT_PRIEST"),
    unit_hash("UNIT_SOOTHSAYER"),
    unit_hash("UNIT_BATTERING_RAM"),
    unit_hash("UNIT_SIEGE_TOWER"),
    unit_hash("UNIT_MILITARY_ENGINEER"),
    unit_hash("UNIT_MEDIC"),
    unit_hash("UNIT_OBSERVATION_BALLOON"),
    unit_hash("UNIT_DRONE"),
    unit_hash("UNIT_SUPPLY_CONVOY"),
];

fn army(units: &[Unit], table: &[u8]) -> Option<Values> {
    let mut values = Values::default();
    for record in table.chunks_exact(319) {
        let mut c = Cursor::new(record, 0);
        c.expect(4)?;
        let key = c.u32()?;
        let hp = c.u32()?;
        c.skip(15)?;
        let attack = c.u32()?;
        if values.types.insert(key, (hp, attack)).is_some() {
            return None;
        }
    }
    let mut total = 0u32;
    for u in units {
        if let Some(&stats) = values.types.get(&u.kind) {
            total = total.checked_add(u.strength(stats)?)?;
        } else if !NONCOMBATANTS.contains(&u.kind) {
            values.missing.push(*u);
        }
    }
    values.base = Some(total);
    Some(values)
}

// Captured and replacement units may have a definition only in another player's table.
fn collect_tables(bytes: &[u8], shared: &mut Definitions) {
    let marker = 4u32.to_le_bytes();
    let mut from = 4;
    for at in memchr::memmem::find_iter(bytes, &marker) {
        if at < from {
            continue;
        }
        if bytes.get(at + 319..at + 323) != Some(marker.as_slice()) {
            continue;
        }
        let mut c = Cursor::new(bytes, at - 4);
        let Some(count) = c.count(4096).filter(|n| *n >= 3) else {
            continue;
        };
        let Some(records) = c.take(count * 319) else {
            continue;
        };
        if records.chunks_exact(319).any(|r| r[..4] != marker) {
            continue;
        }
        if let Some(table) = army(&[], records) {
            shared.include(&table);
            from = c.at;
        }
    }
}

#[test]
fn the_owners_definition_replaces_a_borrowed_attack_in_either_order() {
    let mut missing = army(
        &[Unit {
            kind: 7,
            damage: 25,
        }],
        &[],
    )
    .unwrap();
    missing.borrowed.insert(7, Some((100, 40)));
    let owner = tests::warrior(true);
    assert_eq!(missing.strength(&Definitions::default()), Some(30));
    for order in [[&missing, &owner], [&owner, &missing]] {
        let mut definitions = Definitions::default();
        for row in order {
            definitions.include(row);
        }
        assert_eq!(missing.strength(&definitions), Some(18));
    }
}

#[test]
fn shared_definitions_must_be_complete_and_agree() {
    let mut bytes = 3u32.to_le_bytes().to_vec();
    for kind in 1..=3 {
        let mut item = [0u8; 319];
        item[0] = 4;
        item[4] = kind;
        item[8] = 100;
        item[27] = 50;
        bytes.extend(item);
    }
    let missing = army(
        &[Unit {
            kind: 1,
            damage: 25,
        }],
        &[],
    )
    .unwrap();
    let mut definitions = Definitions::default();
    definitions.include(&missing);
    collect_tables(&bytes[..bytes.len() - 1], &mut definitions);
    assert_eq!(missing.strength(&definitions), None);
    collect_tables(&bytes, &mut definitions);
    assert_eq!(missing.strength(&definitions), Some(37));
    bytes[31] = 55;
    collect_tables(&bytes, &mut definitions);
    assert_eq!(missing.strength(&definitions), None);
}

#[cfg(test)]
fn score(units: &[Unit], table: &[u8]) -> Option<u32> {
    army(units, table)?.strength(&Definitions::default())
}

#[test]
fn a_great_person_missing_from_the_table_does_not_hide_the_army() {
    let mut table = [0u8; 319];
    table[0] = 4;
    table[4] = 7;
    table[8] = 100;
    table[27] = 24;
    let mut units = [
        Unit {
            kind: 7,
            damage: 50,
        },
        Unit {
            kind: 767160121,
            damage: 0,
        },
    ];
    assert_eq!(score(&units, &table), Some(12));
    units[1].kind = unit_hash("UNIT_WARRIOR");
    assert_eq!(score(&units, &table), None);
    table[4..8].copy_from_slice(&units[1].kind.to_le_bytes());
    assert_eq!(score(&units[1..], &table), Some(24));
}

#[test]
fn strength_rounds_per_unit_and_rejects_incomplete_rosters() {
    let mut table = [0u8; 319];
    table[0] = 4;
    table[4] = 7;
    table[8] = 100;
    table[27] = 25;
    let units = [Unit { kind: 7, damage: 1 }, Unit { kind: 7, damage: 1 }];
    assert_eq!(score(&units, &table), Some(48));
    assert_eq!(score(&[], &table), Some(0));
    assert_eq!(score(&units, &[]), None);
    assert_eq!(
        score(
            &[Unit {
                kind: 7,
                damage: 101
            }],
            &table
        ),
        None
    );
    table[0] = 5;
    assert_eq!(score(&units, &table), None);
}
#[cfg(test)]
fn maintenance(save: &[u8], slot: u8) -> Option<f64> {
    values(save, slot, &Definitions::default())?.maintenance
}

/// `None` when the save is incomplete, broken or laid out differently.
pub fn values(save: &[u8], slot: u8, definitions: &Definitions) -> Option<Values> {
    inflate(state_blob(save)?, slot, definitions)
}

struct Parsed {
    values: Values,
    complete: bool,
}

fn parse(state: &[u8], slot: u8) -> Option<Parsed> {
    let slot = u32::from(slot);
    let header: Vec<u8> = [slot, 47, slot]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
    let mut from = 0;
    for _ in 0..MAX_BLOCKS {
        let at = find(state, &header, from)?;
        if let Some(value) = player(&mut Cursor::new(state, at + header.len())) {
            return Some(value);
        }
        from = at + 1;
    }
    None
}

fn find(bytes: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    memchr::memmem::find(bytes.get(from..)?, needle).map(|offset| from + offset)
}

/// The last compressed payload, which holds the game state, still in its chunks.
fn state_blob(save: &[u8]) -> Option<&[u8]> {
    if !save.starts_with(b"CIV6") {
        return None;
    }
    let c = &mut Cursor::new(save, 8);
    packets(c)?;
    c.skip(8)?;
    packets(c)?;
    for _ in 0..2 {
        c.skip(4)?;
        packets(c)?;
    }
    for _ in 0..c.u32()? {
        c.skip(4)?;
        packets(c)?;
    }
    packets(c)?;
    c.skip(4)?;
    let end = find(save, &END_COMPRESSED, c.at)?;
    save.get(c.at..end + 4)
}

pub fn mode(save: &[u8], slots: impl Iterator<Item = u8>) -> Option<&'static str> {
    let mut c = Cursor::new(save, 8);
    packets(&mut c)?;
    c.skip(8)?;
    packets(&mut c)?;
    c.skip(4)?;
    let mut teams = std::collections::BTreeMap::new();
    for _ in 0..c.count(256)? {
        let mut start = c;
        start.skip(4)?;
        if start.u32()? != 10 {
            entry(&mut c, true, 0)?;
            continue;
        }
        c = start;
        c.skip(8)?;
        let (mut slot, mut team) = (None, None);
        for _ in 0..c.count(4096)? {
            let mut field = c;
            let marker = field.u32()?;
            if matches!(field.u32()?, 1..=3) {
                field.skip(8)?;
                match marker {
                    0x1a96522f => slot = Some(field.u32()?),
                    0x0d8ab454 => team = Some(field.u32()?),
                    _ => {}
                }
            }
            entry(&mut c, true, 0)?;
        }
        if let Some((id, t)) = slot.zip(team) {
            teams.insert(id, t);
        }
    }
    let mut sizes = std::collections::BTreeMap::new();
    for slot in slots {
        *sizes.entry(*teams.get(&u32::from(slot))?).or_insert(0usize) += 1;
    }
    let size = *sizes.values().next()?;
    if sizes.len() < 2 || sizes.values().any(|&n| n != size) {
        return None;
    }
    Some(match size {
        1 if sizes.len() == 2 => "duel",
        1 => "ffa",
        2 => "duo",
        _ => "squad",
    })
}
fn packets(c: &mut Cursor) -> Option<()> {
    for _ in 0..c.u32()? {
        entry(c, true, 0)?;
    }
    Some(())
}

fn entry(c: &mut Cursor, marked: bool, depth: u8) -> Option<()> {
    if depth > 32 {
        return None;
    }
    if marked {
        c.skip(4)?;
    }
    let kind = c.u32()?;
    let length = c.u24()?;
    c.skip(5)?;
    match kind {
        1..=3 => c.skip(4),
        0x15 | 0x0d | 20 => c.skip(8),
        4 | 5 => c.skip(if length == 0 { 4 } else { length }),
        6 => c.skip(length * 2),
        24 => {
            c.skip(12)?;
            c.skip(length.checked_sub(12)?)
        }
        10 | 11 => {
            for _ in 0..c.u32()? {
                entry(c, kind == 10, depth + 1)?;
            }
            Some(())
        }
        _ => None,
    }
}

/// Each 64 KB of compressed data is followed by four bytes that are not part of it.
fn inflate(blob: &[u8], slot: u8, definitions: &Definitions) -> Option<Values> {
    const WINDOW: usize = 10 << 20;
    const OVERLAP: usize = 4 << 20;
    let mut inflater = Decompress::new(true);
    let mut out = Vec::with_capacity(WINDOW);
    let mut owner = None;
    let mut partial = None;
    let mut shared = Definitions::default();
    let mut start = None;
    let mut discarded = 0;
    let mut input = &[][..];
    let mut chunks = blob.chunks(CHUNK + 4);
    let mut done = false;
    loop {
        if input.is_empty() {
            if let Some(chunk) = chunks.next() {
                input = &chunk[..chunk.len().min(CHUNK)];
            } else {
                done = true;
            }
        }
        if !done {
            let (read, written) = (inflater.total_in(), out.len());
            let status = match inflater.decompress_vec(input, &mut out, FlushDecompress::Sync) {
                Ok(status) => status,
                Err(_) => return owner,
            };
            let used = (inflater.total_in() - read) as usize;
            input = &input[used..];
            done = status == Status::StreamEnd;
            if used == 0 && out.len() == written && !done {
                return owner;
            }
        }
        if !done && out.len() < WINDOW {
            continue;
        }
        if start.is_none() {
            start = find(&out, b"TerritoryBuilder", 0);
        }
        if let Some(offset) = start {
            if owner.is_none() {
                if let Some(parsed) = parse(&out[offset..], slot) {
                    if !parsed.complete {
                        partial = Some(parsed.values);
                    } else {
                        let values = parsed.values;
                        if values.missing.is_empty()
                            && definitions
                                .wanted
                                .iter()
                                .all(|k| values.types.contains_key(k))
                        {
                            return Some(values);
                        }
                        owner = Some(values);
                    }
                }
            }
            collect_tables(&out[offset..], &mut shared);
        }
        if done {
            break;
        }
        // Keep enough overlap for player blocks and type tables that cross the window.
        let drop = out.len() - OVERLAP;
        discarded += drop;
        if discarded + WINDOW > MAX_INFLATED {
            return owner;
        }
        out.copy_within(drop.., 0);
        out.truncate(OVERLAP);
        start = start.map(|offset| offset.saturating_sub(drop));
    }
    let mut values = owner.or(partial)?;
    for kind in values
        .missing
        .iter()
        .map(|u| u.kind)
        .chain(definitions.wanted.iter().copied())
    {
        if !values.types.contains_key(&kind) {
            if let Some(stats) = shared.types.get(&kind) {
                values.borrowed.insert(kind, *stats);
            }
        }
    }
    Some(values)
}

/// Reads forward only. Every step is checked against the end, so a bad count ends the walk.
#[derive(Clone, Copy)]
struct Cursor<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    fn new(bytes: &'a [u8], at: usize) -> Self {
        Self { bytes, at }
    }
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(count)?;
        let taken = self.bytes.get(self.at..end)?;
        self.at = end;
        Some(taken)
    }
    fn skip(&mut self, count: usize) -> Option<()> {
        self.take(count).map(|_| ())
    }
    fn uint(&mut self, size: usize) -> Option<u32> {
        let mut value = [0; 4];
        value[..size].copy_from_slice(self.take(size)?);
        Some(u32::from_le_bytes(value))
    }
    fn u32(&mut self) -> Option<u32> {
        self.uint(4)
    }
    fn u24(&mut self) -> Option<usize> {
        self.uint(3).map(|value| value as usize)
    }
    fn expect(&mut self, value: u32) -> Option<()> {
        let found = self.u32()? == value;
        #[cfg(test)]
        if !found {
            tests::MISSED.set(Some((self.at - 4, value)));
        }
        found.then_some(())
    }
    /// A count no larger than `max`.
    fn count(&mut self, max: usize) -> Option<usize> {
        Some(self.u32()? as usize).filter(|count| *count <= max)
    }
    /// A count, then that many items of `size` bytes.
    fn list(&mut self, size: usize) -> Option<()> {
        let count = self.u32()? as usize;
        self.skip(count.checked_mul(size)?)
    }
    fn lists<const N: usize>(&mut self, sizes: [usize; N]) -> Option<()> {
        sizes.into_iter().try_for_each(|size| self.list(size))
    }
    /// A count, then each item, which has to read at least one byte.
    fn each(&mut self, mut item: impl FnMut(&mut Self) -> Option<()>) -> Option<()> {
        for _ in 0..self.u32()? {
            item(self)?;
        }
        Some(())
    }
    /// Keys with values of `size` bytes.
    fn map(&mut self, size: usize) -> Option<()> {
        self.list(4 + size)
    }
    fn maps(&mut self, count: usize) -> Option<()> {
        (0..count).try_for_each(|_| self.map(4))
    }
    /// Maps that always hold six entries.
    fn yields(&mut self, count: usize) -> Option<()> {
        for _ in 0..count {
            self.expect(6)?;
            self.skip(6 * 8)?;
        }
        Some(())
    }
    /// Values that are followed by one more byte unless they are zero.
    fn flags(&mut self) -> Option<()> {
        self.each(|c| {
            if c.u32()? != 0 {
                c.skip(1)?;
            }
            Some(())
        })
    }
    fn text(&mut self) -> Option<()> {
        self.list(1)
    }
}

/// From after the player's header to its maintenance, in 256ths.
fn player(c: &mut Cursor) -> Option<Parsed> {
    c.skip(8 + 56 + 10 + 4 + 7 * 4)?;
    c.each(|c| {
        c.skip(3 * 4 + 4 + 4 + 8 + 12)?;
        let count = c.u32()? as usize;
        c.skip(8)?;
        c.skip(count.checked_mul(20)?)?;
        c.list(4)
    })?;
    c.skip(4)?;
    c.list(4)?;
    c.skip(12)?;
    c.map(4)?;
    c.skip(4)?;
    c.map(4)?;
    c.expect(0x0c)?;
    c.skip(4 + 20)?;
    c.maps(3)?;
    c.list(4)?;
    c.map(4)?;
    c.skip(33)?;
    c.expect(0x10)?;
    c.skip(4)?;
    let mut cities = Vec::new();
    for _ in 0..c.count(256)? {
        cities.push(city(c)?);
    }
    empire(c)?;
    units_and_yields(c, &cities)
}

/// Returns the city's id.
fn city(c: &mut Cursor) -> Option<u32> {
    let id = c.u32()?;
    c.expect(0x33)?;
    c.skip(4 + 8 + 12 + 4 + 4 + 4 + 2 + 4 + 8 + 4 + 64 * 4 + 1 + 18)?;
    c.yields(13)?;
    c.lists([20, 16, 8, 12])?;
    c.skip(8)?;
    c.each(|c| {
        c.expect(0x33)?;
        c.skip(4 + 8 + 4 + 6 + 4 + 8)?;
        c.text()
    })?;
    c.list(16)?;
    c.skip(17)?;
    c.yields(1)?;
    c.skip(13)?;
    c.text()?;
    c.skip(12)?;
    c.list(4)?;
    c.skip(8)?;
    c.lists([4, 4])?;
    c.flags()?;
    c.flags()?;
    c.skip(9 + 36)?;
    c.lists([22, 20])?;
    c.skip(4 + 25)?;
    c.maps(4)?;
    c.skip(4)?;
    c.maps(2)?;
    c.skip(5)?;
    c.list(4)?;
    c.skip(33)?;
    c.list(8)?;
    c.skip(4 + 4)?;
    c.list(17)?;
    c.skip(8 + 18 + 4 + 16)?;
    c.maps(2)?;
    c.skip(12)?;
    c.maps(2)?;
    c.skip(4)?;
    c.each(|c| {
        c.expect(0x2c0f_4a46)?;
        c.skip(8)?;
        let kind = c.u32()?;
        c.skip(4)?;
        if kind > 4 {
            return None;
        }
        c.skip(4)?;
        if kind == 0 {
            c.skip(4)?;
        }
        c.skip(12)
    })?;
    c.skip(40)?;
    c.maps(3)?;
    c.map(2)?;
    c.maps(3)?;
    c.map(2)?;
    c.maps(4)?;
    c.flags()?;
    c.skip(8)?;
    c.list(12)?;
    c.maps(2)?;
    c.skip(9)?;
    c.list(12)?;
    c.skip(4)?;
    c.map(2)?;
    c.flags()?;
    c.map(2)?;
    c.map(2)?;
    city_tail(c)?;
    Some(id)
}

fn city_tail(c: &mut Cursor) -> Option<()> {
    c.lists([12, 12, 12, 8])?;
    c.each(|c| {
        c.skip(4)?;
        c.list(12)
    })?;
    c.lists([12, 16, 4])?;
    c.skip(4 + 37)?;
    c.expect(64)?;
    c.skip(64 + 4)?;
    c.yields(14)?;
    c.skip(4 + 1 + 4 + 3)?;
    c.list(13)?;
    c.skip(12 + 49 + 12 + 4)?;
    c.lists([24, 20, 16, 32])?;
    c.skip(4)?;
    let count = c.u24()?;
    c.skip(1)?;
    for _ in 0..count {
        c.skip(8)?;
        let name = c.uint(2)? as usize;
        c.skip(name + 12)?;
        let nested = c.u24()?;
        c.skip(1)?;
        for _ in 0..nested {
            c.list(22)?;
        }
    }
    c.skip(8)?;
    c.list(4)?;
    c.list(4)?;
    c.map(4)
}

/// What a player has besides cities, up to the units.
fn empire(c: &mut Cursor) -> Option<()> {
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 5 + 4)?;
    c.list(4)?;
    c.skip(4 + 8)?;
    c.list(4)?;
    c.skip(4)?;
    c.list(4)?;
    c.skip(4)?;
    c.list(8)?;
    c.expect(0x32)?;
    c.skip(3137)?;
    c.maps(2)?;
    c.skip(53)?;
    c.lists([264, 72])?;
    c.expect(64)?;
    for _ in 0..64 {
        c.each(|c| {
            c.skip(4 + 4 + 33)?;
            c.text()?;
            c.skip(4)
        })?;
    }
    c.skip(12 + 64 * 16 + 64 * 4 + 64 * 4 + 768)?;
    c.list(8)?;
    for _ in 0..64 {
        c.expect(0x32)?;
        c.skip(9)?;
    }
    c.lists([21, 16, 4, 16, 12])?;
    c.skip(86)?;
    for _ in 0..2 {
        c.expect(64)?;
        c.skip(64 * 4)?;
    }
    c.list(16)?;
    c.each(|c| {
        c.skip(8)?;
        c.list(8)
    })?;
    c.list(14)?;
    c.each(|c| {
        c.skip(8)?;
        c.list(20)
    })?;
    c.each(|c| {
        c.skip(8)?;
        c.each(|c| {
            c.skip(4)?;
            c.list(4)
        })
    })?;
    c.each(|c| {
        c.skip(8)?;
        c.list(20)
    })?;
    c.flags()?;
    c.list(4)?;
    c.map(4)?;
    c.skip(16)?;
    for _ in 0..c.count(4096)? {
        district(c)?;
    }
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 8)?;
    c.maps(5)?;
    c.lists([22, 12, 16, 12])?;
    c.skip(4 + 4)?;
    let count = c.u32()?;
    c.expect(count)?;
    c.skip((count as usize).checked_mul(2)?)?;
    c.skip(4 + 4 + 8 + 4 + 4 + 1)?;
    c.flags()?;
    c.maps(2)?;
    for _ in 0..5 {
        c.flags()?;
    }
    let count = c.u32()? as usize;
    c.skip(4)?;
    c.skip(count.checked_mul(8)?)?;
    c.list(8)?;
    c.skip(4 + 8)?;
    civics(c)
}

fn civics(c: &mut Cursor) -> Option<()> {
    c.map(1)?;
    c.map(1)?;
    c.map(4)?;
    c.list(4)?;
    c.skip(25)?;
    c.lists([4, 1, 4])?;
    c.skip(12 + 12 + 4 + 4 + 8)?;
    c.expect(64)?;
    c.skip(64 * 4 + 8)?;
    c.each(|c| {
        c.skip(8)?;
        c.list(8)
    })?;
    c.lists([17, 12])?;
    c.skip(1)?;
    c.each(|c| {
        c.expect(0x2d)?;
        c.skip(8)
    })?;
    c.skip(4)?;
    c.each(|c| {
        c.expect(0x2d)?;
        c.skip(9)
    })?;
    c.skip(16 + 4)?;
    c.list(8)?;
    c.skip(4 + 8 + 8)?;
    c.lists([13, 16])?;
    c.expect(0x11)?;
    c.skip(4)?;
    c.each(|c| {
        c.skip(24)?;
        c.list(4)
    })?;
    c.each(|c| {
        c.skip(40)?;
        c.list(4)?;
        c.skip(4)
    })?;
    c.list(16)?;
    c.skip(12)?;
    c.lists([44, 16, 12])?;
    c.expect(0x14)?;
    c.skip(1 + 4 + 3 + 4 + 4 + 8)?;
    c.lists([24, 13])?;
    c.skip(4 + 44 + 2 + 4 + 20)?;
    c.map(4)?;
    c.skip(16)?;
    c.list(4)?;
    c.skip(4)?;
    c.flags()?;
    c.skip(13)?;
    let resources = c.count(128)?;
    for _ in 0..resources {
        c.skip(4)?;
        c.expect(3)?;
        c.skip(12)?;
    }
    c.expect(resources as u32)?;
    c.skip(resources * 8)?;
    c.list(8)?;
    c.maps(4)?;
    c.list(8)?;
    c.maps(2)?;
    c.list(8)?;
    c.maps(2)?;
    c.skip(32 + 65 + 3 + 3)?;
    c.each(|c| {
        c.skip(13)?;
        c.text()?;
        c.skip(22)
    })?;
    c.skip(20)?;
    c.map(4)?;
    c.map(4)?;
    c.list(4)?;
    c.map(4)?;
    c.skip(1888)?;
    // Techs, then gold.
    c.list(4)?;
    c.skip(12)?;
    c.map(1)?;
    c.map(1)?;
    c.map(4)?;
    c.skip(8 + 4 + 4 + 1 + 4 + 4 + 4 + 20 + 4 + 3)
}

fn district(c: &mut Cursor) -> Option<()> {
    c.skip(4)?;
    c.expect(0x0f)?;
    c.skip(4 + 8 + 4 + 4 * 7 + 1)?;
    c.yields(3)?;
    c.skip(12)?;
    c.yields(2)?;
    c.skip(4)?;
    c.list(16)?;
    c.map(4)?;
    c.skip(17 + 1)
}

fn unit(c: &mut Cursor) -> Option<()> {
    c.skip(8 * 4 + 8 + 17 + 4 + 8 + 4 + 58 + 4 + 11 + 199 + 16 + 4 + 1)?;
    c.list(8)?;
    c.map(4)?;
    for _ in 0..3 {
        c.flags()?;
    }
    c.maps(2)?;
    c.lists([5, 5])?;
    c.skip(6 + 4 + 4 + 12)?;
    c.flags()?;
    c.text()?;
    c.skip(77)?;
    c.list(12)?;
    c.skip(54)?;
    c.yields(1)?;
    c.list(4)?;
    c.maps(4)?;
    c.skip(66)?;
    c.lists([13, 12])?;
    c.skip(70)?;
    c.each(|c| {
        let operation = c.u32()?;
        c.skip(operation_size(operation) - 4)
    })?;
    c.flags()?;
    c.skip(16)?;
    let count = c.u24()?;
    c.skip(1)?;
    for _ in 0..count {
        c.each(|c| {
            c.skip(4)?;
            let length = c.uint(2)? as usize;
            c.skip(length + 16)
        })?;
    }
    Some(())
}

fn operation_size(operation: u32) -> usize {
    match operation {
        0x580f_2f68 | 0xb2cc_a377 | 0x9c0b_44c6 | 0x09d0_292a | 0x886f_fcd1 | 0x7fa2_05d1
        | 0xcfb9_b561 | 0xc8ce_5dfb | 0x1f63_3b1e | 0x852c_e4df => 44,
        0x8374_d954 => 56,
        0x98ec_a9ea => 48,
        0x1d60_e778 | 0x4885_d724 | 0x08ca_367f | 0x06e6_8aef => 40,
        _ => 32,
    }
}

/// From the units to the maintenance. The city yields come back in the order of `cities`.
fn units_and_yields(c: &mut Cursor, cities: &[u32]) -> Option<Parsed> {
    c.map(4)?;
    c.list(8)?;
    c.skip(16)?;
    let mut units = Vec::new();
    for _ in 0..c.count(20_000)? {
        let mut start = *c;
        start.skip(12)?;
        let kind = start.u32()?;
        start.skip(53)?;
        units.push(Unit {
            kind,
            damage: start.u32()?,
        });
        unit(c)?;
    }
    c.skip(4)?;
    c.list(4)?;
    c.skip(8)?;
    c.maps(4)?;
    c.flags()?;
    c.skip(3)?;
    c.each(|c| {
        c.skip(4)?;
        c.list(8)
    })?;
    c.lists([4, 4])?;
    c.skip(4)?;
    if { *c }.u32()? == 0 {
        c.skip(4)?;
    }
    c.map(4)?;
    c.skip(12)?;
    c.lists([12, 12, 12, 4])?;
    c.skip(32 + 44)?;
    c.maps(2)?;
    c.list(4)?;
    c.skip(4 * 4 + 52 + 2 * (4 + 64))?;
    c.yields(13)?;
    c.skip(4)?;
    c.yields(72)?;
    for _ in 0..3 {
        c.each(|c| {
            c.skip(4)?;
            c.yields(1)
        })?;
    }
    c.map(4)?;
    for _ in 0..4 {
        c.each(|c| {
            c.skip(4)?;
            c.yields(1)
        })?;
    }
    c.skip(12 + 8)?;
    c.maps(3)?;
    c.skip(10)?;
    c.maps(3)?;
    c.skip(4)?;
    c.lists([10, 4])?;
    c.skip(41)?;
    c.lists([4, 4, 1])?;
    c.map(4)?;
    c.skip(16)?;
    c.maps(2)?;
    c.lists([4, 4, 4, 4])?;
    c.skip(20)?;
    c.lists([4, 4])?;
    c.skip(12)?;
    c.map(4)?;
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 16)?;
    for index in 0..c.count(128)? {
        governor(c, index as u32)?;
    }
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 4 + 1 + 8 + 64 + 4 + 4)?;
    for _ in 0..2 {
        c.expect(64)?;
        c.skip(64 * 4)?;
    }
    c.skip(8)?;
    for _ in 0..3 {
        c.flags()?;
    }
    c.skip(24)?;
    c.list(20)?;
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 2)?;
    c.each(|c| {
        let kind = c.u32()?;
        c.expect(3)?;
        c.skip(match kind {
            0 => 61,
            1 => 48,
            2..=4 => 44,
            _ => return None,
        })
    })?;
    c.expect(2)?;
    let tiles = c.u32()?;
    c.skip((tiles as usize).checked_mul(2)?)?;
    c.expect(tiles)?;
    c.skip((tiles as usize).checked_mul(2)?)?;
    c.skip(24 + 4)?;
    for &id in cities.get(..c.count(cities.len())?)? {
        city_yield(c, id)?;
    }
    let maintenance =
        Some(f64::from(maintenance_field(c)?) / 256.0).filter(|total| *total <= MAX_MAINTENANCE);
    let table = unit_table(*c);
    let mut values = table
        .and_then(|table| army(&units, table))
        .unwrap_or_default();
    values.maintenance = maintenance;
    Some(Parsed {
        complete: table.is_some(),
        values,
    })
}

fn governor(c: &mut Cursor, index: u32) -> Option<()> {
    c.expect(index)?;
    c.skip(4 + 4 + 4)?;
    c.text()?;
    c.skip(2)?;
    (c.uint(2)? == 2).then_some(())?;
    c.skip(2 + 2 + 62 + 4 + 4)?;
    c.list(12)?;
    c.map(1)?;
    c.skip(4 + 1)
}

fn city_yield(c: &mut Cursor, id: u32) -> Option<()> {
    c.expect(id)?;
    c.expect(0x11)?;
    c.skip(5 * 4)?;
    // Both of these maps have a count of six, with values of four bytes.
    c.yields(2)?;
    c.map(4)?;
    c.skip(8 + 9)?;
    c.lists([16, 4])?;
    c.skip(12)?;
    c.list(12)?;
    c.skip(1 + 16)?;
    c.list(4)?;
    let count = c.u32()? as usize;
    c.skip(4)?;
    c.skip(count.checked_mul(8)?)?;
    c.each(|c| {
        c.expect(0x04)?;
        c.skip(4)?;
        c.expect(0x64)?;
        c.skip(35)?;
        c.expect(64)?;
        c.skip(64 * 4 + 12)
    })?;
    c.skip(20)?;
    c.lists([17, 8])?;
    c.skip(12 + 16)?;
    c.each(|c| {
        c.expect(0x01)?;
        c.skip(4 + 61)
    })?;
    c.each(|c| c.maps(3))?;
    c.maps(3)?;
    c.skip(8)?;
    c.map(4)
}

fn maintenance_field(c: &mut Cursor) -> Option<u32> {
    c.skip(4)?;
    c.list(4)?;
    c.skip(8 + 4 + 4)?;
    c.list(12)?;
    c.skip(8)?;
    c.expect(3)?;
    c.list(8)?;
    c.skip(1)?;
    c.maps(3)?;
    // Civics' turns.
    c.each(|c| {
        let key = c.u32()?;
        c.expect(2)?;
        c.skip(4)?;
        c.expect(key)?;
        c.skip(4 + 4 + 8 + 4)
    })?;
    c.lists([34, 32])?;
    c.map(4)?;
    // Improvements.
    for _ in 0..c.count(20_000)? {
        c.skip(7 * 4 + 1)?;
    }
    c.skip(8)?;
    c.list(8)?;
    c.skip(4)?;
    c.list(4)?;
    c.skip(1 + 4 + 1844)?;
    c.expect(64)?;
    for player in 0..64 {
        c.skip(8)?;
        c.expect(player)?;
        c.text()?;
        c.skip(7 + 4)?;
        c.lists([4, 4, 4])?;
        c.each(|c| {
            c.skip(20)?;
            c.text()?;
            c.skip(41)?;
            c.lists([4, 4, 4])
        })?;
        c.each(|c| {
            c.skip(4)?;
            c.text()?;
            c.skip(8)
        })?;
    }
    c.skip(5)?;
    c.each(|c| {
        c.expect(5)?;
        if { *c }.u32()? == u32::MAX {
            c.skip(21)
        } else {
            c.skip(8)?;
            c.maps(2)?;
            c.skip(13)
        }
    })?;
    c.skip(593)?;
    c.list(12)?;
    c.skip(4)?;
    c.each(|c| c.map(4))?;
    c.each(|c| c.map(4))?;
    c.each(|c| c.flags())?;
    c.list(24)?;
    c.skip(8 + 1 + 4 + 4 + 1 + 19)?;
    c.u32()
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};
    use std::cell::Cell;

    thread_local! {
        /// Where the walk last wanted a marker, and which.
        pub(super) static MISSED: Cell<Option<(usize, u32)>> = const { Cell::new(None) };
    }

    pub(in super::super) fn warrior(known: bool) -> Values {
        let mut table = [0u8; 319];
        table[0] = 4;
        table[4] = 7;
        table[8] = 100;
        table[27] = 24;
        army(
            &[Unit {
                kind: 7,
                damage: 25,
            }],
            if known { &table } else { &[] },
        )
        .unwrap()
    }

    /// A state with one player who has nothing but an upkeep, laid out by walking it.
    fn state(slot: u8, upkeep: u32, padding: usize) -> Vec<u8> {
        let mut seed = 1u32;
        let mut state: Vec<u8> = (0..padding)
            .map(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (seed >> 16) as u8
            })
            .collect();
        state.extend(b"TerritoryBuilder");
        state.extend(
            [u32::from(slot), 47, u32::from(slot)]
                .into_iter()
                .flat_map(u32::to_le_bytes),
        );
        let body = state.len();
        state.resize(body + 64 * 1024, 0);
        loop {
            MISSED.set(None);
            let mut cursor = Cursor::new(&state, body);
            if player(&mut cursor).is_some() {
                let at = cursor.at - 4;
                state[at..at + 4].copy_from_slice(&(upkeep * 256).to_le_bytes());
                return state;
            }
            let (at, marker) = MISSED.get().expect("the walk stopped on something else");
            state[at..at + 4].copy_from_slice(&marker.to_le_bytes());
        }
    }

    /// A save whose header holds `entries` and whose state has the player's upkeep.
    pub(in super::super) fn save(entries: &[Vec<u8>], slot: u8, upkeep: u32) -> Vec<u8> {
        wrap(entries, &state(slot, upkeep, 0))
    }

    fn wrap(entries: &[Vec<u8>], state: &[u8]) -> Vec<u8> {
        let mut compressed = Vec::with_capacity(state.len() + 1024);
        Compress::new(Compression::default(), true)
            .compress_vec(state, &mut compressed, FlushCompress::Sync)
            .unwrap();
        assert!(compressed.ends_with(&END_COMPRESSED[..4]));
        let mut out = b"CIV6\0\0\0\0".to_vec();
        out.extend((entries.len() as u32).to_le_bytes());
        out.extend(entries.concat());
        out.extend([0x00, 0x00, 0x01, 0x00]);
        // Three more empty arrays, no nested ones, one last empty array.
        out.extend([0; 4 + 4 + 4 + 4 + 4 + 4 + 4 + 4 + 4]);
        for (index, chunk) in compressed.chunks(CHUNK).enumerate() {
            if index > 0 {
                out.extend((CHUNK as u32).to_le_bytes());
            }
            out.extend(chunk);
        }
        out.extend(&END_COMPRESSED[4..]);
        out
    }

    #[test]
    fn comparison_uses_only_the_teams_of_playable_slots() {
        let mut bytes = vec![0; 28];
        bytes.extend(9u32.to_le_bytes());
        for slot in 0..8u32 {
            bytes.extend([slot, 10, 0, 0, 2].into_iter().flat_map(u32::to_le_bytes));
            bytes.extend(super::super::save_header::tests::int(
                0x1a96522fu32.to_le_bytes(),
                slot,
            ));
            bytes.extend(super::super::save_header::tests::int(
                0x0d8ab454u32.to_le_bytes(),
                slot % 2,
            ));
        }
        bytes.extend(super::super::save_header::tests::int([0; 4], 1));
        assert_eq!(mode(&bytes, 0..2), Some("duel"));
        assert_eq!(mode(&bytes, 0..3), None);
        assert_eq!(mode(&bytes, 0..4), Some("duo"));
        assert_eq!(mode(&bytes, 0..8), Some("squad"));
        assert_eq!(mode(&bytes, 0..9), None);
    }
    #[test]
    fn reads_the_upkeep_of_the_asked_player_only() {
        for padding in [0, 3 * CHUNK] {
            let save = wrap(&[], &state(3, 190, padding));
            assert_eq!(maintenance(&save, 3), Some(190.0));
            assert_eq!(maintenance(&save, 2), None);
        }
    }

    #[test]
    fn unrelated_slot_patterns_before_a_window_boundary_do_not_hide_the_owner() {
        let mut bytes = b"TerritoryBuilder".to_vec();
        for _ in 0..12 {
            bytes.extend(
                [7u32, 47, 7, 0xffffffff]
                    .into_iter()
                    .flat_map(u32::to_le_bytes),
            );
        }
        bytes.resize((10 << 20) - 64, 0);
        bytes.extend(&state(7, 471, 0)[16..]);
        assert_eq!(maintenance(&wrap(&[], &bytes), 7), Some(471.0));
    }

    #[test]
    fn an_implausible_upkeep_is_unknown() {
        for (upkeep, read) in [(10_000, Some(10_000.0)), (10_001, None)] {
            assert_eq!(maintenance(&wrap(&[], &state(0, upkeep, 0)), 0), read);
        }
    }

    #[test]
    fn an_incomplete_or_broken_save_gives_nothing() {
        let save = wrap(&[], &state(0, 12, 2 * CHUNK));
        assert_eq!(maintenance(&save, 0), Some(12.0));
        for length in (0..save.len())
            .step_by(977)
            .chain(save.len() - 16..save.len() - 4)
        {
            assert_eq!(maintenance(&save[..length], 0), None, "{length}");
        }
        for at in (0..save.len()).step_by(499) {
            let mut broken = save.clone();
            broken[at] ^= 0xff;
            maintenance(&broken, 0);
        }
        let mut unknown = state(0, 12, 0);
        let at = find(&unknown, &0x32u32.to_le_bytes(), 0).unwrap();
        unknown[at] = 0x33;
        assert_eq!(maintenance(&wrap(&[], &unknown), 0), None);
        let endless = wrap(
            &[],
            &[
                b"TerritoryBuilder".as_slice(),
                &[0; 4],
                &47u32.to_le_bytes(),
                &[0; 4],
                &[0xff; 4096],
            ]
            .concat(),
        );
        assert_eq!(maintenance(&endless, 0), None);
    }
}
