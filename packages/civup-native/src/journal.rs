//! Untrusted protocol-1 input. No combat totals or cross-observer reconciliation.
use crate::store::digest;
use crate::{source, Budget, Error, Issue, Result, StepReport};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::io::{Read, Seek, SeekFrom};

const MAX_LINE: usize = 4096;
const MAX_RECORDS: usize = 50_000;

fn integer(v: &Value) -> bool {
    v.is_null() || v.as_i64().is_some_and(|n| i32::try_from(n).is_ok())
}
fn bounded_text(v: &Value) -> bool {
    v.is_null()
        || v.as_str()
            .is_some_and(|s| s.len() <= 128 && !s.chars().any(char::is_control))
}
fn count(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| n <= i64::MAX as u64)
}
fn identifier(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
fn select(
    source: &Value,
    keys: &[&str],
    validate: fn(&Value) -> bool,
    target: &mut Map<String, Value>,
) -> Result<()> {
    for &key in keys {
        let value = source.get(key).ok_or(Error::InvalidJournal)?;
        if !validate(value) {
            return Err(Error::InvalidJournal);
        }
        target.insert(key.into(), value.clone());
    }
    Ok(())
}
fn participant(v: &Value) -> Result<Value> {
    let mut out = Map::new();
    select(
        v,
        &["player", "team", "component_type", "id"],
        integer,
        &mut out,
    )?;
    select(v, &["lifetime", "applied_hp"], Value::is_null, &mut out)?;
    if !matches!(
        v["kind"].as_str(),
        Some("unit" | "city" | "district" | "unknown")
    ) {
        return Err(Error::InvalidJournal);
    }
    out.insert("kind".into(), v["kind"].clone());
    let mut raw = Map::new();
    select(
        &v["raw"],
        &[
            "damage_to",
            "final_damage_to",
            "max_hit_points",
            "defense_damage_to",
            "final_defense_damage_to",
            "max_defense_hit_points",
        ],
        integer,
        &mut raw,
    )?;
    out.insert("raw".into(), Value::Object(raw));
    Ok(Value::Object(out))
}

/// Copy only the documented numeric/short-string fields, never arbitrary tables,
/// credentials or future claims of applied damage. Unknown fields are discarded.
pub(crate) fn sanitize(line: &[u8]) -> Result<Value> {
    if line.len() > MAX_LINE {
        return Err(Error::InvalidJournal);
    }
    let v: Value = serde_json::from_slice(line).map_err(|_| Error::InvalidJournal)?;
    if v["protocol"] != 1 || !identifier(&v["stream"]) {
        return Err(Error::InvalidJournal);
    }
    let kind = v["kind"].as_str().ok_or(Error::InvalidJournal)?;
    let mut out = Map::new();
    for k in ["protocol", "stream", "kind"] {
        out.insert(k.into(), v[k].clone());
    }
    match kind {
        "combat" | "epoch" | "checkpoint" | "coverage" => {
            select(
                &v,
                &["seq", "epoch"],
                |v| count(v) && v.as_u64() != Some(0),
                &mut out,
            )?;
            select(&v, &["turn"], integer, &mut out)?;
            if kind != "epoch" {
                select(
                    &v,
                    &["ordinal"],
                    |v| count(v) && v.as_u64() != Some(0),
                    &mut out,
                )?;
            }
            match kind {
                "epoch" => {
                    select(&v, &["local_player"], integer, &mut out)?;
                    select(
                        &v,
                        &["session", "attempt", "parent_checkpoint", "accepted_prefix"],
                        Value::is_null,
                        &mut out,
                    )?;
                }
                "combat" => {
                    select(&v, &["combat_type"], integer, &mut out)?;
                    select(&v, &["engine_event_id"], Value::is_null, &mut out)?;
                    select(
                        &v,
                        &["interceptor", "anti_air"],
                        Value::is_boolean,
                        &mut out,
                    )?;
                    out.insert("attacker".into(), participant(&v["attacker"])?);
                    out.insert("defender".into(), participant(&v["defender"])?);
                }
                "coverage" => select(
                    &v,
                    &["code"],
                    |v| v.as_u64().is_some_and(|n| (1..=5).contains(&n)),
                    &mut out,
                )?,
                _ => {}
            }
        }
        "capabilities" => {
            select(
                &v,
                &[
                    "dll_version",
                    "release",
                    "source_revision",
                    "executable",
                    "backend",
                    "transport",
                    "combat",
                    "applied_hp",
                    "multiplayer_coverage",
                    "reload_lineage",
                    "entity_lifetimes",
                    "cross_recorder_dedup",
                    "air_nuclear_religious",
                ],
                bounded_text,
                &mut out,
            )?;
            select(
                &v,
                &["game_build", "mod_versions"],
                Value::is_null,
                &mut out,
            )?;
        }
        "status" => {
            select(
                &v,
                &[
                    "issued",
                    "queue_dropped",
                    "rejected",
                    "write_errors",
                    "last_written",
                ],
                count,
                &mut out,
            )?;
            if !matches!(
                v["state"].as_str(),
                Some("starting" | "disabled" | "active" | "failed" | "limit")
            ) {
                return Err(Error::InvalidJournal);
            }
            out.insert("state".into(), v["state"].clone());
        }
        _ => return Err(Error::InvalidJournal),
    }
    Ok(Value::Object(out))
}

pub(crate) fn consume(
    db: &mut Connection,
    source: &source::Source,
    budget: Budget,
    report: &mut StepReport,
) -> Result<()> {
    let result = consume_inner(db, source, budget, report);
    if matches!(&result, Err(Error::Io(_) | Error::SourceRejected)) {
        // The failed transaction has rolled back. Preserve an error against the
        // source when the database is still writable, but do not mask the cause.
        let path = source.path.to_string_lossy();
        let state = db
            .query_row(
                "SELECT generation,stream FROM cursors WHERE path=?",
                [path.as_ref()],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional();
        if let Ok(state) = state {
            let generation_and_stream = match state {
                Some(state) => Ok(state),
                None => db.query_row(
                    "SELECT COALESCE(MAX(generation)+1,0) FROM quality WHERE source=?",
                    [digest(path.as_bytes())],
                    |r| Ok((r.get::<_, i64>(0)?, None)),
                ),
            };
            let Ok((generation, stream)) = generation_and_stream else {
                return result;
            };
            let _ = quality(
                db,
                &path,
                generation,
                stream.as_deref(),
                &Quality {
                    read_errors: 1,
                    ..Default::default()
                },
            );
        }
    }
    result
}

fn consume_inner(
    db: &mut Connection,
    source: &source::Source,
    budget: Budget,
    report: &mut StepReport,
) -> Result<()> {
    let issues_before = report.issues.len();
    let remaining = budget.bytes.saturating_sub(report.bytes_read);
    if remaining < MAX_LINE + 1 + 128 || report.lines_read >= budget.lines {
        report.more_work = true;
        return Ok(());
    }
    let path = source.path.to_str().ok_or(Error::InvalidConfiguration)?;
    let mut f = source.open()?;
    let identity = source::identity(&f)?;
    type Cursor = (u64, String, Option<String>, u64, u64, bool, String, u64);
    let old: Option<Cursor> = db
        .query_row(
            "SELECT offset,tail,stream,last_seq,generation,skipping,identity,seen_bytes FROM cursors WHERE path=?",
            [path],
            |r| {
                Ok((
                    r.get::<_, i64>(0)? as u64,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, i64>(3)? as u64,
                    r.get::<_, i64>(4)? as u64,
                    r.get(5)?,
                    r.get(6)?,
                    r.get::<_,i64>(7)? as u64,
                ))
            },
        )
        .optional()?;
    if old.is_none()
        && db.query_row("SELECT COUNT(*) FROM cursors", [], |r| r.get::<_, i64>(0))? >= 128
    {
        report.issues.push(Issue::QueueFull);
        return Ok(());
    }
    let had_cursor = old.is_some();
    let new_generation = if old.is_none() {
        db.query_row(
            "SELECT COALESCE(MAX(generation)+1,0) FROM quality WHERE source=?",
            [digest(path.as_bytes())],
            |r| r.get::<_, i64>(0),
        )? as u64
    } else {
        0
    };
    let (
        mut offset,
        tail,
        mut stream,
        mut last_seq,
        mut generation,
        mut skipping,
        old_identity,
        seen_bytes,
    ) = old.unwrap_or((
        0,
        String::new(),
        None,
        0,
        new_generation,
        false,
        identity.clone(),
        0,
    ));
    let old_stream = stream.clone();
    let old_generation = generation;
    let unread_before_reset = seen_bytes.saturating_sub(offset);
    let len = f.metadata()?.len();
    let check_len = offset.min(64) as usize;
    let mut check = [0u8; 64];
    let reset = if len < offset
        || len < seen_bytes
        || (!old_identity.is_empty() && old_identity != identity)
    {
        true
    } else if offset > 0 {
        f.seek(SeekFrom::Start(offset - check_len as u64))?;
        f.read_exact(&mut check[..check_len])?;
        report.bytes_read += check_len;
        digest(&check[..check_len]) != tail
    } else {
        false
    };
    if reset {
        offset = 0;
        stream = None;
        last_seq = 0;
        generation += 1;
        skipping = false;
        report.issues.push(Issue::JournalReset);
    }
    f.seek(SeekFrom::Start(offset))?;
    let read_limit = budget
        .bytes
        .saturating_sub(report.bytes_read + 64)
        .min(64 * 1024);
    let mut bytes = vec![0; read_limit];
    let n = f.read(&mut bytes)?;
    report.bytes_read += n;
    bytes.truncate(n);
    if n == 0 && !reset && had_cursor {
        return Ok(());
    }
    let tx = db.transaction()?;
    if reset {
        tx.execute("INSERT INTO metrics(key,value) VALUES('source_resets',1) ON CONFLICT(key) DO UPDATE SET value=value+1", [])?;
        quality(
            &tx,
            path,
            old_generation as i64,
            old_stream.as_deref(),
            &Quality {
                resets: 1,
                unread_lost: unread_before_reset.min(i64::MAX as u64) as i64,
                ..Default::default()
            },
        )?;
    }
    let mut record_count = tx.query_row(
        "SELECT value FROM metrics WHERE key='observation_count'",
        [],
        |r| r.get::<_, i64>(0),
    )?;
    let mut q = Quality::default();
    let mut consumed = 0;
    for part in bytes.split_inclusive(|b| *b == b'\n') {
        if report.lines_read >= budget.lines {
            break;
        }
        let complete = part.last() == Some(&b'\n');
        if skipping {
            consumed += part.len();
            if complete {
                skipping = false;
                report.lines_read += 1;
            }
            continue;
        }
        if part.len().saturating_sub(usize::from(complete)) > MAX_LINE {
            report.issues.push(Issue::JournalLineTooLong);
            q.oversize += 1;
            consumed += part.len();
            skipping = !complete;
            if complete {
                report.lines_read += 1;
            }
            continue;
        }
        if !complete {
            break;
        } // Leave the incomplete suffix uncommitted for the next pass.
        report.lines_read += 1;
        let value = match sanitize(&part[..part.len() - 1]) {
            Ok(value) => value,
            Err(_) => {
                report.issues.push(Issue::JournalInvalid);
                q.invalid += 1;
                consumed += part.len();
                continue;
            }
        };
        let current = value["stream"].as_str().ok_or(Error::InvalidJournal)?;
        if stream.as_deref().is_some_and(|s| s != current) {
            report.issues.push(Issue::JournalInvalid);
            q.invalid += 1;
            consumed += part.len();
            continue;
        }
        stream = Some(current.to_owned());
        let serialized = value.to_string();
        if let Some(seq) = value["seq"].as_u64() {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT json FROM observations WHERE stream=? AND seq=?",
                    params![current, seq as i64],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(old) = existing {
                if old != serialized {
                    report.issues.push(Issue::ConflictingObservation);
                    q.conflicts += 1;
                }
            } else {
                if record_count >= MAX_RECORDS as i64 {
                    report.issues.push(Issue::StorageFull);
                    break;
                }
                if seq > last_seq.saturating_add(1) {
                    report.issues.push(Issue::SequenceGap);
                    tx.execute(
                        "INSERT OR IGNORE INTO gaps(stream,first,last) VALUES(?,?,?)",
                        params![current, (last_seq + 1) as i64, (seq - 1) as i64],
                    )?;
                }
                tx.execute(
                    "INSERT INTO observations(stream,seq,json) VALUES(?,?,?)",
                    params![current, seq as i64, serialized],
                )?;
                report.journal_records_added += 1;
                record_count += 1;
            }
            last_seq = last_seq.max(seq);
        } else {
            tx.execute("INSERT INTO stream_metadata(stream,kind,json) VALUES(?,?,?) ON CONFLICT(stream,kind) DO UPDATE SET json=excluded.json", params![current, value["kind"].as_str(), serialized])?;
            if value["kind"] == "status"
                && (["queue_dropped", "rejected", "write_errors"]
                    .iter()
                    .any(|k| value[k].as_u64().unwrap_or(0) > 0)
                    || matches!(value["state"].as_str(), Some("failed" | "limit")))
            {
                report.issues.push(Issue::ProducerLoss);
                q.producer_loss += 1;
            }
        }
        consumed += part.len();
    }
    if consumed == 0 && had_cursor && !reset && report.issues.len() == issues_before {
        // A newly observed incomplete suffix is still known unread evidence. Keep
        // its size even though the newline boundary/cursor cannot advance yet.
        if len > seen_bytes {
            tx.execute(
                "UPDATE cursors SET seen_bytes=? WHERE path=?",
                params![len.min(i64::MAX as u64) as i64, path],
            )?;
            tx.commit()?;
        } else {
            tx.rollback()?;
        }
        return Ok(());
    }
    offset += consumed as u64;
    report.more_work |=
        consumed > 0 && len > offset && (n == read_limit || report.lines_read >= budget.lines);
    let tail_len = offset.min(64) as usize;
    f.seek(SeekFrom::Start(offset - tail_len as u64))?;
    f.read_exact(&mut check[..tail_len])?;
    report.bytes_read += tail_len;
    tx.execute("INSERT INTO cursors(path,offset,tail,stream,last_seq,generation,skipping,seen_bytes,identity) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET offset=excluded.offset,tail=excluded.tail,stream=excluded.stream,last_seq=excluded.last_seq,generation=excluded.generation,skipping=excluded.skipping,seen_bytes=excluded.seen_bytes,identity=excluded.identity", params![path, offset as i64, digest(&check[..tail_len]), stream, last_seq as i64, generation as i64, skipping,len as i64,identity])?;
    quality(&tx, path, generation as i64, stream.as_deref(), &q)?;
    tx.commit()?;
    Ok(())
}

#[derive(Default)]
pub(crate) struct Quality {
    invalid: i64,
    conflicts: i64,
    resets: i64,
    oversize: i64,
    producer_loss: i64,
    missing: i64,
    unread_lost: i64,
    read_errors: i64,
}
fn quality(
    db: &Connection,
    path: &str,
    generation: i64,
    stream: Option<&str>,
    q: &Quality,
) -> Result<()> {
    db.execute("INSERT INTO quality(source,generation,stream,invalid,conflicts,resets,oversize,producer_loss,missing,unread_lost,read_errors) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,generation) DO UPDATE SET stream=COALESCE(quality.stream,excluded.stream), invalid=invalid+excluded.invalid,conflicts=conflicts+excluded.conflicts,resets=resets+excluded.resets,oversize=oversize+excluded.oversize,producer_loss=producer_loss+excluded.producer_loss,missing=missing+excluded.missing,unread_lost=unread_lost+excluded.unread_lost,read_errors=read_errors+excluded.read_errors", params![digest(path.as_bytes()),generation,stream,q.invalid,q.conflicts,q.resets,q.oversize,q.producer_loss,q.missing,q.unread_lost,q.read_errors])?;
    Ok(())
}

pub(crate) fn retire_missing(
    db: &mut Connection,
    path: &str,
    report: &mut StepReport,
) -> Result<()> {
    let state: Option<(i64, Option<String>, i64, i64)> = db
        .query_row(
            "SELECT generation,stream,offset,seen_bytes FROM cursors WHERE path=?",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    if let Some((generation, stream, offset, seen)) = state {
        let tx = db.transaction()?;
        quality(
            &tx,
            path,
            generation,
            stream.as_deref(),
            &Quality {
                missing: 1,
                unread_lost: seen.saturating_sub(offset).max(0),
                ..Default::default()
            },
        )?;
        tx.execute("DELETE FROM cursors WHERE path=?", [path])?;
        tx.commit()?;
        report.issues.push(Issue::JournalSourceMissing);
    }
    Ok(())
}

pub(crate) fn manifest(db: &Connection, stream: &str) -> Result<Value> {
    let counters = db.query_row("SELECT COALESCE(SUM(invalid),0),COALESCE(SUM(conflicts),0),COALESCE(SUM(resets),0),COALESCE(SUM(oversize),0),COALESCE(SUM(producer_loss),0),COALESCE(SUM(missing),0),COALESCE(SUM(unread_lost),0),COALESCE(SUM(read_errors),0) FROM quality WHERE stream=?", [stream], |r| Ok(json!({"invalid_records":r.get::<_,i64>(0)?,"conflicting_observations":r.get::<_,i64>(1)?,"source_resets":r.get::<_,i64>(2)?,"oversized_lines":r.get::<_,i64>(3)?,"producer_loss_reports":r.get::<_,i64>(4)?,"missing_sources":r.get::<_,i64>(5)?,"unread_bytes_lost":r.get::<_,i64>(6)?,"source_read_errors":r.get::<_,i64>(7)?})))?;
    let unknown = db.query_row("SELECT EXISTS(SELECT 1 FROM quality WHERE stream IS NULL AND (invalid+conflicts+resets+oversize+producer_loss+missing+unread_lost+read_errors)>0)", [], |r| r.get::<_,bool>(0))?;
    let mut q =
        db.prepare("SELECT first,last FROM gaps WHERE stream=? ORDER BY first LIMIT 128")?;
    let gaps = q
        .query_map([stream], |r| {
            Ok(json!({"first":r.get::<_,i64>(0)?,"last":r.get::<_,i64>(1)?}))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let count = db.query_row("SELECT COUNT(*) FROM gaps WHERE stream=?", [stream], |r| {
        r.get::<_, i64>(0)
    })?;
    Ok(
        json!({"capture_format":1,"kind":"capture_quality","stream":stream,"quality":counters,"unattributed_source_loss":unknown,"observed_gaps":gaps,"gap_ranges_total":count,"gaps_truncated":count>128,"applied_damage":"unavailable","reload_lineage":"unassociated","coverage":"experimental_partial"}),
    )
}

pub(crate) fn summary(db: &Connection) -> Result<Value> {
    let streams_total =
        db.query_row("SELECT COUNT(DISTINCT stream) FROM observations", [], |r| {
            r.get::<_, i64>(0)
        })?;
    let mut q = db.prepare("SELECT stream,COUNT(*),MAX(seq) FROM observations GROUP BY stream ORDER BY stream LIMIT 128")?;
    let streams = q.query_map([], |r| Ok(json!({"stream":r.get::<_,String>(0)?,"records":r.get::<_,i64>(1)?,"last_sequence":r.get::<_,i64>(2)?})))?.collect::<std::result::Result<Vec<_>,_>>()?;
    let mut q = db.prepare("SELECT kind FROM notices ORDER BY id DESC LIMIT 64")?;
    let notices = q
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut q = db.prepare("SELECT stream,first,last FROM gaps ORDER BY stream,first LIMIT 64")?;
    let gaps = q.query_map([], |r| Ok(json!({"stream":r.get::<_,String>(0)?,"first":r.get::<_,i64>(1)?,"last":r.get::<_,i64>(2)?})))?.collect::<std::result::Result<Vec<_>,_>>()?;
    let gap_count = db.query_row("SELECT COUNT(*) FROM gaps", [], |r| r.get::<_, i64>(0))?;
    let resets = db.query_row(
        "SELECT COALESCE((SELECT value FROM metrics WHERE key='source_resets'),0)",
        [],
        |r| r.get::<_, i64>(0),
    )?;
    let mut q = db.prepare(
        "SELECT json FROM stream_metadata WHERE kind='status' ORDER BY stream LIMIT 128",
    )?;
    let producer_status = q
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|r| r.map(|s| serde_json::from_str::<Value>(&s).unwrap_or(Value::Null)))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(
        json!({"streams":streams,"streams_total":streams_total,"issues":notices,"observed_gaps":gaps,"gap_ranges_total":gap_count,"source_resets":resets,"producer_status":producer_status,"applied_damage":"unavailable","reload_lineage":"unassociated","cross_observer_dedup":"unsupported"}),
    )
}
