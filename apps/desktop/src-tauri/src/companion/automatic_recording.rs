use super::{
    components::Busy,
    http::Lease,
    model,
    save_header::{self, SaveHeader},
    upload, Companion,
};
use model::{now_ms, CaptureContext, CaptureSlot, Failure, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io::Read, sync::atomic::Ordering};
use tauri::Manager;

pub(super) const HEADER_BYTES: u64 = 512 * 1024;
const MAX_EXCLUDED_SAVES: usize = 64;
const ASK_AGAIN_MS: u64 = 5 * 60_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    sha256: String,
    session_id: String,
    session_version: u64,
    account_id: String,
    slots: Vec<ObservedSlot>,
}

#[derive(Deserialize, serde::Serialize)]
struct ObservedSlot {
    slot: u8,
    leader: String,
}

fn eligible_to_link(recorder: &super::actor::Recorder, epoch: u64) -> Result<bool> {
    if recorder.epoch.load(Ordering::Acquire) != epoch {
        return Err(Failure::new("association_changed"));
    }
    Ok(recorder.preferences.record
        && !recorder.preferences.save_folders.is_empty()
        && recorder.store.is_some())
}

#[tauri::command]
pub async fn companion_auto_recording(
    app: tauri::AppHandle,
    excluded: Vec<String>,
    observation: Option<Observation>,
) -> Result<Value> {
    let state = app.state::<Companion>();
    let Ok(_busy) = Busy::admitted(&state.association_busy, &state.lifecycle) else {
        return Ok(Value::Null);
    };
    if state.upload_busy.load(Ordering::Acquire) {
        return Ok(Value::Null);
    }
    let actor = state.actor.clone();
    let epoch = actor.epoch.load(Ordering::Acquire);
    if !actor.call(move |r| eligible_to_link(r, epoch)).await? {
        return Ok(Value::Null);
    }
    let lease = Lease::capture(&app)?;
    let (owner, player) = upload::identity(&lease).await?;
    let answer = lease
        .send(
            reqwest::Method::GET,
            "/api/games/current-capture-context",
            None,
            None,
        )
        .await?;
    let (account, heard) = (owner.clone(), answer.clone());
    actor
        .call(move |r| {
            r.heard(&account, &heard);
            Ok(())
        })
        .await?;
    let Some(context) = lease.recording_context(answer, &owner, &player)? else {
        return Ok(Value::Null);
    };
    let revision = lease.revision;
    if context.status == "associated" {
        let (mut linked, moved) = link(&actor, context.clone(), None, revision, epoch).await?;
        let Some(moved) = moved else {
            return Ok(linked);
        };
        // The players of a reported match can no longer be matched.
        if context.phase.as_deref() != Some("active") {
            return Ok(linked);
        }
        let mut refused = (context.attempt_id.clone(), moved.saved_at);
        let asked = refused.clone();
        if !actor
            .call(move |r| Ok(r.refusal.holds(&asked, now_ms())))
            .await?
        {
            let answer = propose(
                &lease,
                &context,
                &owner,
                &player,
                moved.saved_at,
                &moved.slots,
            )
            .await?;
            if let Some(answer) = answer {
                let attempt = answer.attempt_id.clone();
                let (answered, still) = link(&actor, answer, None, revision, epoch).await?;
                let Some(still) = still else {
                    return Ok(answered);
                };
                refused = (attempt, still.saved_at);
            }
            actor
                .call(move |r| {
                    r.refusal.set(refused, now_ms());
                    Ok(())
                })
                .await?;
        }
        // The server keeps a link that does not fit the game, so the host has to match the players.
        linked["unmatched"] = json!(context.session_id);
        return Ok(linked);
    }
    let Some(window) = context.save_window.clone() else {
        return Ok(Value::Null);
    };
    let submitting = observation.is_some();
    let (selected_hash, exclusions) = match &observation {
        Some(item)
            if item.session_id == context.session_id
                && item.session_version == context.session_version
                && item.account_id == owner
                && item.slots.len() <= 12
                && item.slots.iter().all(|slot| slot.leader.len() <= 128) =>
        {
            (Some(item.sha256.clone()), Vec::new())
        }
        Some(_) => return Ok(Value::Null),
        None => (
            None,
            excluded.into_iter().take(MAX_EXCLUDED_SAVES).collect(),
        ),
    };
    let candidate = actor
        .call(move |r| {
            if !eligible_to_link(r, epoch)? {
                return Ok(None);
            }
            let now = now_ms();
            let store = r.store()?;
            let Some((hash, saved_at)) = store
                .recent_unlinked_saves(window.after, window.end(now))?
                .into_iter()
                .find(|(hash, _)| {
                    if let Some(selected) = &selected_hash {
                        hash == selected
                    } else {
                        !exclusions.contains(hash)
                    }
                })
            else {
                return Ok(None);
            };
            let header = if submitting {
                None
            } else {
                Some(head(store, &hash)?)
            };
            Ok(Some((hash, saved_at, header)))
        })
        .await?;
    let Some((sha256, saved_at, header)) = candidate else {
        return Ok(Value::Null);
    };
    lease.current()?;
    if actor.epoch.load(Ordering::Acquire) != epoch {
        return Ok(Value::Null);
    }
    if let Some(item) = observation {
        let Some(associated) =
            propose(&lease, &context, &owner, &player, saved_at, &item.slots).await?
        else {
            return Ok(Value::Null);
        };
        return Ok(link(&actor, associated, Some(item.sha256), revision, epoch)
            .await?
            .0);
    }
    let session = context.session_id;
    use base64::Engine;
    Ok(json!({
        "sha256": sha256,
        "sessionId": session,
        "sessionVersion": context.session_version,
        "accountId": owner,
        "header": header.map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)),
    }))
}

/// The leaders the host's app sees in the seats the host is about to confirm.
#[tauri::command]
pub async fn companion_seat_leaders(
    app: tauri::AppHandle,
    after: u64,
    slots: Vec<u8>,
) -> Result<Option<Vec<String>>> {
    let actor = app.state::<Companion>().actor.clone();
    actor.call(move |r| r.seat_leaders(after, &slots)).await
}

/// The link and first save the server last refused to change, and when to ask again.
#[derive(Default)]
pub(super) struct Refusal(Option<((Option<String>, u64), u64)>);

impl Refusal {
    fn holds(&self, asked: &(Option<String>, u64), now: u64) -> bool {
        matches!(&self.0, Some((refused, until)) if refused == asked && now < *until)
    }
    fn set(&mut self, refused: (Option<String>, u64), now: u64) {
        self.0 = Some((refused, now + ASK_AGAIN_MS));
    }
}

/// Asks the server to link the match's players to these seats. It answers with the link that holds.
async fn propose(
    lease: &Lease,
    context: &CaptureContext,
    owner: &str,
    player: &str,
    saved_at: u64,
    slots: &[ObservedSlot],
) -> Result<Option<CaptureContext>> {
    let session = &context.session_id;
    let value = lease
        .send(
            reqwest::Method::POST,
            &format!("/api/games/{session}/automatic-attempt"),
            Some(json!({
                "expectedVersion": context.session_version,
                "savedAt": saved_at,
                "slots": slots,
            })),
            None,
        )
        .await?;
    if value["status"] != "associated" {
        return Ok(None);
    }
    let associated: CaptureContext = serde_json::from_value(value)
        .map_err(|error| Failure::diagnostic("association_required", error))?;
    associated.validate(session, owner, player, now_ms())?;
    lease.current()?;
    Ok(Some(associated))
}

/// The start of a save, where its players and seeds are.
pub(super) fn head(store: &civup_native::CaptureStore, hash: &str) -> Result<Vec<u8>> {
    read_head(store.open_export(hash)?.file()?)
}

/// As much of a save as its header needs.
pub(super) fn read_head(file: &std::fs::File) -> Result<Vec<u8>> {
    let mut header = Vec::new();
    file.take(HEADER_BYTES)
        .read_to_end(&mut header)
        .map_err(|error| Failure::diagnostic("recording_failed", error))?;
    Ok(header)
}

/// A save that may belong to a match, with its place in the upload queue if it is in it.
struct Candidate {
    hash: String,
    saved_at: u64,
    queued: Option<u64>,
    header: Option<SaveHeader>,
}

fn leader_at(header: &SaveHeader, slot: u8) -> Option<&str> {
    header
        .players
        .iter()
        .find(|player| player.slot == slot)?
        .leader
        .as_deref()
}

/// The linked seats are all taken, and by people.
fn drafted(header: &SaveHeader, draft: &[CaptureSlot]) -> bool {
    draft.iter().all(|slot| {
        header
            .players
            .iter()
            .any(|player| player.slot == slot.slot && player.human != Some(false))
    })
}

/// A practice game has one person in it.
fn played_together(header: &SaveHeader) -> bool {
    let people = header
        .players
        .iter()
        .filter(|player| player.human != Some(false));
    people.count() >= 2
}

/// The Steam accounts that played, and how many people the save names none for.
fn people(header: &SaveHeader) -> Option<(Vec<u64>, usize)> {
    let humans = || {
        header
            .players
            .iter()
            .filter(|player| player.human != Some(false))
    };
    let mut known: Vec<_> = humans().filter_map(|player| player.steam_id).collect();
    known.sort_unstable();
    let unknown = humans().count() - known.len();
    (!known.is_empty() && known.len() + unknown >= 2).then_some((known, unknown))
}

/// The leader in each of these seats, when exactly they are seated.
fn seated_leaders(header: &SaveHeader, slots: &[u8]) -> Option<Vec<String>> {
    if header.players.len() != slots.len() {
        return None;
    }
    slots
        .iter()
        .map(|&slot| {
            header
                .players
                .iter()
                .find(|player| player.slot == slot)?
                .leader
                .clone()
        })
        .collect()
}

fn roster(header: &SaveHeader) -> Vec<(&str, Option<&str>)> {
    let mut players: Vec<_> = header
        .players
        .iter()
        .map(|player| (player.civilization.as_str(), player.leader.as_deref()))
        .collect();
    players.sort_unstable();
    players
}

/// The new seats of the match's leaders, and when the first save with them was written.
pub(super) struct Moved {
    slots: Vec<ObservedSlot>,
    saved_at: u64,
}

/// The saves to queue for the link and the queued ones to take out of it.
struct Sorted {
    queue: Vec<String>,
    unlink: Vec<String>,
    /// Saves of other games, whether or not they are queued.
    other: Vec<String>,
    /// Set when the match's newest game seats its leaders differently from the link.
    moved: Option<Moved>,
}

/// The match is the newest game with its leaders, so a restart, remap or rehost replaces the one
/// before it. A save that cannot be parsed is left as it is.
fn match_game(saves: &[Candidate], draft: &[CaptureSlot], opener: Option<&str>) -> Sorted {
    let link: Option<Vec<_>> = draft
        .iter()
        .map(|slot| Some((slot.slot, slot.leader.as_deref()?)))
        .collect();
    match link {
        Some(link) => match_leaders(saves, &link, opener),
        None => match_first_save(saves, draft, opener),
    }
}

/// Compares every save with the leader the link puts in each seat.
fn match_leaders(saves: &[Candidate], link: &[(u8, &str)], opener: Option<&str>) -> Sorted {
    let mut leaders: Vec<_> = link.iter().map(|&(_, leader)| leader).collect();
    leaders.sort_unstable();
    let sized = |header: &SaveHeader| header.players.len() == link.len();
    let fits = |header: &SaveHeader| {
        sized(header)
            && link
                .iter()
                .all(|&(slot, leader)| leader_at(header, slot) == Some(leader))
    };
    let has_leaders = |header: &SaveHeader| {
        let mut found: Vec<_> = header
            .players
            .iter()
            .filter_map(|player| player.leader.as_deref())
            .collect();
        found.sort_unstable();
        found == leaders
    };
    let groups: Vec<_> = saves
        .iter()
        .filter_map(|save| save.header.as_ref())
        .filter(|header| fits(header))
        .filter_map(people)
        .collect();
    let half_picked = |header: &SaveHeader| {
        let picked = link.iter().filter(|&&(_, leader)| {
            header
                .players
                .iter()
                .any(|player| player.leader.as_deref() == Some(leader))
        });
        picked.count() * 2 >= link.len()
    };
    // A game of the match has its leaders, or its people and at least half of its leaders.
    let of_match = |header: &SaveHeader| {
        sized(header)
            && (has_leaders(header)
                || half_picked(header)
                    && people(header).is_some_and(|found| groups.contains(&found)))
    };
    let newest = |wanted: &dyn Fn(&SaveHeader) -> bool| {
        let games = || {
            saves
                .iter()
                .filter_map(|save| Some((save, save.header.as_ref()?)))
                .filter(|(_, header)| wanted(header))
        };
        games()
            .filter(|(save, header)| played_together(header) || Some(save.hash.as_str()) == opener)
            .max_by_key(|(save, _)| save.saved_at)
            .or_else(|| {
                games()
                    .filter(|(save, _)| save.queued.is_some())
                    .min_by_key(|(save, _)| save.queued)
            })
            .map(|(_, header)| header)
    };
    let same_game = |a: &SaveHeader, b: &SaveHeader| {
        a.seeds == b.seeds && roster(a) == roster(b) && fits(a) == fits(b)
    };
    let current = newest(&fits);
    let moved = newest(&of_match)
        .filter(|header| !fits(header))
        .and_then(|game| {
            let mut slots: Vec<_> = game
                .players
                .iter()
                .filter_map(|player| {
                    Some(ObservedSlot {
                        slot: player.slot,
                        leader: player.leader.clone()?,
                    })
                })
                .collect();
            slots.sort_by_key(|slot| slot.slot);
            let saved_at = saves
                .iter()
                .filter(|save| save.header.as_ref().is_some_and(|h| same_game(game, h)))
                .map(|save| save.saved_at)
                .min()?;
            Some(Moved { slots, saved_at })
        });
    if moved.is_some() {
        return held(saves, moved);
    }
    keep(saves, opener, current.is_some(), |save| {
        let header = save.header.as_ref()?;
        Some(current.is_some_and(|game| same_game(game, header)))
    })
}

/// Nothing may go out while the newest game of the match does not fit the link.
fn held(saves: &[Candidate], moved: Option<Moved>) -> Sorted {
    let queued = saves.iter().filter(|save| save.queued.is_some());
    Sorted {
        queue: Vec::new(),
        unlink: queued.map(|save| save.hash.clone()).collect(),
        other: Vec::new(),
        moved,
    }
}

/// Queues the saves of the current game and takes out the others. A save that cannot be read
/// is left as it is.
fn keep(
    saves: &[Candidate],
    opener: Option<&str>,
    found: bool,
    belongs: impl Fn(&Candidate) -> Option<bool>,
) -> Sorted {
    let mut queue: Vec<_> = saves
        .iter()
        .filter(|save| belongs(save) != Some(false))
        .collect();
    queue.sort_by_key(|save| (Some(save.hash.as_str()) != opener, save.saved_at));
    let other: Vec<_> = saves
        .iter()
        .filter(|save| found && belongs(save) == Some(false))
        .collect();
    let queued = other.iter().filter(|save| save.queued.is_some());
    Sorted {
        queue: queue.into_iter().map(|save| save.hash.clone()).collect(),
        unlink: queued.map(|save| save.hash.clone()).collect(),
        other: other.iter().map(|save| save.hash.clone()).collect(),
        moved: None,
    }
}

/// For a server that sends no leaders: the linked game is the one the recording started with.
fn match_first_save(saves: &[Candidate], draft: &[CaptureSlot], opener: Option<&str>) -> Sorted {
    let parsed = || {
        saves
            .iter()
            .filter_map(|save| Some((save, save.header.as_ref()?)))
    };
    let seated = || {
        parsed().filter(|(_, header)| {
            draft
                .iter()
                .all(|slot| leader_at(header, slot.slot).is_some())
        })
    };
    let queued = || seated().filter(|(save, _)| save.queued.is_some());
    // The linked game is the one already queued, then the one that opened the recording. A game
    // where the computer took a linked seat is only taken when no other shows the match.
    let linked = queued()
        .filter(|(_, header)| drafted(header, draft))
        .min_by_key(|(save, _)| save.queued)
        .or_else(|| seated().find(|(save, _)| Some(save.hash.as_str()) == opener))
        .or_else(|| {
            seated()
                .filter(|(_, header)| drafted(header, draft) && played_together(header))
                .min_by_key(|(save, _)| save.saved_at)
        })
        .or_else(|| queued().min_by_key(|(save, _)| save.queued));
    let current = linked.and_then(|(known, linked)| {
        parsed()
            .filter(|(save, header)| {
                roster(header) == roster(linked)
                    && (save.hash == known.hash || played_together(header))
            })
            .max_by_key(|(save, _)| save.saved_at)
            .map(|(_, current)| (linked, current))
    });
    let belongs = |save: &Candidate| {
        let header = save.header.as_ref()?;
        Some(current.is_some_and(|(_, current)| {
            header.seeds == current.seeds && roster(header) == roster(current)
        }))
    };
    if let Some((linked, current)) = current {
        if draft
            .iter()
            .any(|slot| leader_at(linked, slot.slot) != leader_at(current, slot.slot))
        {
            let mut slots: Vec<_> = draft
                .iter()
                .filter_map(|slot| {
                    let leader = leader_at(linked, slot.slot)?;
                    let player = current
                        .players
                        .iter()
                        .find(|player| player.leader.as_deref() == Some(leader))?;
                    Some(ObservedSlot {
                        slot: player.slot,
                        leader: leader.into(),
                    })
                })
                .collect();
            slots.sort_by_key(|slot| slot.slot);
            let first = saves
                .iter()
                .filter(|save| belongs(save) == Some(true))
                .map(|save| save.saved_at)
                .min();
            return held(saves, first.map(|saved_at| Moved { slots, saved_at }));
        }
    }
    keep(saves, opener, current.is_some(), belongs)
}

impl super::actor::Recorder {
    /// Queues the match's saves. With `unlink`, saves of other games are taken out again.
    fn sort_saves_from(
        &mut self,
        context: &CaptureContext,
        opener: Option<&str>,
        unlink: bool,
    ) -> Result<Option<Moved>> {
        let Some(window) = &context.save_window else {
            return Ok(None);
        };
        let auth = context.association()?;
        let now = now_ms();
        let rows = self.store()?.attempt_saves(&auth, window.end(now))?;
        let mut saves = Vec::with_capacity(rows.len());
        for (hash, saved_at, queued) in rows {
            let header = match self.headers.get(&hash) {
                Some(header) => header.clone(),
                None => {
                    // A save that cannot be opened now is looked at again next time.
                    let Ok(bytes) = head(self.store()?, &hash) else {
                        continue;
                    };
                    let header = save_header::parse(&bytes);
                    self.headers.insert(hash.clone(), header.clone());
                    header
                }
            };
            saves.push(Candidate {
                hash,
                saved_at,
                queued,
                header,
            });
        }
        let sorted = match_game(&saves, &context.slots, opener);
        let unlink = if unlink || sorted.moved.is_some() {
            sorted.unlink
        } else {
            Vec::new()
        };
        self.store()?
            .sort_uploads(&auth, now, &sorted.queue, &unlink)?;
        // Kept whether or not the saves are uploaded, and after they are gone from the queue.
        let match_id = context.match_id.as_deref().unwrap_or(&context.session_id);
        self.store()?
            .link(match_id, &sorted.queue, &sorted.other, now)?;
        self.held = sorted.moved.as_ref().and(context.attempt_id.clone());
        Ok(sorted.moved)
    }

    /// The leaders of the newest game saved since `after`.
    fn seat_leaders(&mut self, after: u64, slots: &[u8]) -> Result<Option<Vec<String>>> {
        let store = self.store()?;
        for hash in store.saves_since(after)? {
            let Some(header) = head(store, &hash)
                .ok()
                .and_then(|bytes| save_header::parse(&bytes))
            else {
                continue;
            };
            if played_together(&header) {
                return Ok(seated_leaders(&header, slots));
            }
        }
        Ok(None)
    }

    pub(super) fn sort_saves(&mut self, context: &CaptureContext) -> Result<()> {
        self.sort_saves_from(context, None, true).map(|_| ())
    }

    /// Sorts, then deletes what was prepared before the seats moved. Not for preparing an upload.
    pub(super) fn follow_saves(
        &mut self,
        context: &CaptureContext,
        opener: Option<&str>,
        unlink: bool,
    ) -> Result<Option<Moved>> {
        let moved = self.sort_saves_from(context, opener, unlink)?;
        if moved.is_some() {
            if let Err(error) = self.drop_held(context) {
                eprintln!("[companion:receipt] {error:?}");
            }
        }
        Ok(moved)
    }
}

async fn link(
    actor: &super::actor::Actor,
    context: CaptureContext,
    opener: Option<String>,
    revision: u64,
    epoch: u64,
) -> Result<(Value, Option<Moved>)> {
    if context.save_window.is_none() {
        return Ok((Value::Null, None));
    }
    actor
        .call(move |r| {
            if !eligible_to_link(r, epoch)? {
                return Ok((Value::Null, None));
            }
            r.associate(context.clone(), revision, epoch)?;
            let moved = r.follow_saves(&context, opener.as_deref(), false)?;
            Ok((json!({ "linked": true }), moved))
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A save of one game, with the person or computer in each seat.
    fn seats(
        hash: &str,
        saved_at: u64,
        queued: Option<u64>,
        seed: u32,
        players: &[(u8, &str, bool)],
    ) -> Candidate {
        let players = players
            .iter()
            .map(|&(slot, leader, human)| save_header::SavePlayer {
                slot,
                name: None,
                leader: Some(leader.into()),
                civilization: leader.into(),
                human: Some(human),
                steam_id: None,
            });
        Candidate {
            hash: hash.into(),
            saved_at,
            queued,
            header: Some(SaveHeader {
                seeds: [Some(seed), Some(seed)],
                players: players.collect(),
                ..Default::default()
            }),
        }
    }

    fn save(hash: &str, saved_at: u64, queued: Option<u64>, seed: u32) -> Candidate {
        seats(
            hash,
            saved_at,
            queued,
            seed,
            &[(0, "a", true), (1, "b", true)],
        )
    }

    fn practice(hash: &str, saved_at: u64, queued: Option<u64>) -> Candidate {
        let players = [(0, "a", true), (1, "b", false)];
        seats(hash, saved_at, queued, 2, &players)
    }

    fn draft() -> [CaptureSlot; 2] {
        [0, 1].map(|slot| CaptureSlot {
            slot,
            player_id: format!("player-{slot}"),
            team: None,
            leader: None,
        })
    }

    fn linked(seats: &[(u8, &str)]) -> Vec<CaptureSlot> {
        seats
            .iter()
            .map(|&(slot, leader)| CaptureSlot {
                slot,
                player_id: format!("player-{slot}"),
                team: None,
                leader: Some(leader.into()),
            })
            .collect()
    }

    #[test]
    fn every_save_is_compared_with_the_leaders_of_the_link() {
        let link = linked(&[(0, "a"), (1, "b")]);
        let swapped = [(0, "b", true), (1, "a", true)];

        // A player who only has the second game, where the leaders swapped seats.
        let saves = [
            seats("second", 40, None, 3, &swapped),
            seats("second-later", 50, None, 3, &swapped),
        ];
        let sorted = match_game(&saves, &link, None);
        assert!(sorted.queue.is_empty() && sorted.unlink.is_empty());
        let moved = sorted.moved.unwrap();
        assert_eq!(moved.saved_at, 40);
        assert_eq!(
            serde_json::to_value(&moved.slots).unwrap(),
            json!([{ "slot": 0, "leader": "b" }, { "slot": 1, "leader": "a" }])
        );
        // Once another player's app linked those seats, the same saves are queued.
        let relinked = linked(&[(0, "b"), (1, "a")]);
        let sorted = match_game(&saves, &relinked, None);
        assert_eq!(sorted.queue, ["second", "second-later"]);
        assert!(sorted.moved.is_none());

        // While the server keeps the old link nothing is queued.
        let saves = [
            save("first", 10, Some(1), 1),
            seats("second", 40, None, 3, &swapped),
        ];
        let sorted = match_game(&saves, &link, None);
        assert!(sorted.queue.is_empty());
        assert_eq!(sorted.unlink, ["first"]);
        assert!(sorted.moved.is_some());

        // Games of other leaders are never taken for the match.
        let other = [(0, "x", true), (1, "y", true)];
        let sorted = match_game(&[seats("other", 40, None, 1, &other)], &link, Some("other"));
        assert!(sorted.queue.is_empty() && sorted.moved.is_none());
    }

    #[test]
    fn only_saves_of_the_current_game_of_the_match_are_kept() {
        let mut saves = vec![
            save("opening", 20, None, 1),
            practice("practice", 90, Some(9)),
            seats(
                "other-players",
                80,
                None,
                1,
                &[(0, "x", true), (1, "y", true)],
            ),
            save("earlier-turn", 10, None, 1),
        ];
        saves.push(Candidate {
            header: None,
            ..save("unreadable", 30, None, 0)
        });
        let sorted = match_game(&saves, &draft(), Some("opening"));
        assert_eq!(sorted.queue, ["opening", "earlier-turn", "unreadable"]);
        assert_eq!(sorted.unlink, ["practice"]);
        assert!(sorted.moved.is_none());

        // A remap has the same players and new seeds.
        let saves = [
            save("first-map", 10, Some(1), 1),
            save("remap", 40, None, 3),
        ];
        let sorted = match_game(&saves, &draft(), None);
        assert_eq!(sorted.queue, ["remap"]);
        assert_eq!(sorted.unlink, ["first-map"]);

        // Before the match has a save of its own, a practice game is not taken for it.
        let sorted = match_game(&[practice("practice", 90, None)], &draft(), None);
        assert!(sorted.queue.is_empty() && sorted.unlink.is_empty());

        // The computer already plays a seat in the only game, which opened the recording.
        let left = [(0, "a", true), (1, "b", false)];
        let saves = [
            seats("opening", 10, None, 1, &left),
            seats("later", 20, None, 1, &left),
        ];
        let sorted = match_game(&saves, &draft(), Some("opening"));
        assert_eq!(sorted.queue, ["opening", "later"]);
    }

    #[test]
    fn a_rehost_with_other_seats_waits_for_a_new_link() {
        let rehost = [(2, "b", true), (5, "a", true)];
        let saves = [
            save("first", 10, Some(1), 1),
            seats("rehost", 40, None, 3, &rehost),
            seats("rehost-later", 50, Some(2), 3, &rehost),
        ];
        let sorted = match_game(&saves, &draft(), None);
        assert!(sorted.queue.is_empty());
        assert_eq!(sorted.unlink, ["first", "rehost-later"]);
        let moved = sorted.moved.unwrap();
        assert_eq!(moved.saved_at, 40);
        assert_eq!(
            serde_json::to_value(&moved.slots).unwrap(),
            json!([{ "slot": 2, "leader": "b" }, { "slot": 5, "leader": "a" }])
        );
    }

    /// The same save, played by these Steam accounts.
    fn by(mut save: Candidate, accounts: [u64; 2]) -> Candidate {
        for (player, account) in save
            .header
            .as_mut()
            .unwrap()
            .players
            .iter_mut()
            .zip(accounts)
        {
            player.steam_id = Some(account);
        }
        save
    }

    #[test]
    fn every_seat_of_the_link_has_to_hold_its_leader() {
        let link = linked(&[(0, "a"), (1, "b")]);
        let other_pick = [(0, "a", true), (1, "z", true)];
        let first = || by(save("first", 10, Some(1), 1), [7, 8]);

        // A 1v1 against someone else with one same leader does not replace the match.
        let saves = [
            first(),
            by(seats("other", 40, None, 3, &other_pick), [7, 9]),
        ];
        let sorted = match_game(&saves, &link, None);
        assert_eq!(sorted.queue, ["first"]);
        assert!(sorted.unlink.is_empty());
        assert!(sorted.moved.is_none());

        // The same people with another pick have to be matched by the host.
        let saves = [
            first(),
            by(seats("again", 40, None, 3, &other_pick), [7, 8]),
        ];
        let sorted = match_game(&saves, &link, None);
        assert!(sorted.queue.is_empty());
        assert_eq!(sorted.unlink, ["first"]);
        assert!(sorted.moved.is_some());

        // A game with one more player is another game.
        let more = [(0, "a", true), (1, "b", true), (2, "c", true)];
        let sorted = match_game(&[seats("more", 40, None, 3, &more)], &link, None);
        assert!(sorted.queue.is_empty() && sorted.moved.is_none());
    }

    #[test]
    fn the_same_people_playing_other_leaders_do_not_hold_the_match() {
        let link = linked(&[(0, "a"), (1, "b")]);
        let others = [(0, "x", true), (1, "y", true)];
        let saves = [
            by(save("first", 10, Some(1), 1), [7, 8]),
            by(seats("casual", 40, None, 3, &others), [7, 8]),
        ];
        let sorted = match_game(&saves, &link, None);
        assert_eq!(sorted.queue, ["first"]);
        assert!(sorted.unlink.is_empty());
        assert!(sorted.moved.is_none());
    }

    #[test]
    fn a_player_without_a_steam_id_does_not_hide_a_changed_pick() {
        let link = linked(&[(0, "a"), (1, "b")]);
        let other_pick = [(0, "a", true), (1, "z", true)];
        let mut saves = [
            by(save("first", 10, Some(1), 1), [7, 8]),
            by(seats("again", 40, None, 3, &other_pick), [7, 8]),
        ];
        for save in &mut saves {
            save.header.as_mut().unwrap().players[1].steam_id = None;
        }
        let sorted = match_game(&saves, &link, None);
        assert_eq!(sorted.unlink, ["first"]);
        assert!(sorted.moved.is_some());
    }

    #[test]
    fn a_seat_the_computer_took_over_still_names_its_leader() {
        let header = practice("left", 10, None).header.unwrap();
        assert_eq!(
            seated_leaders(&header, &[1, 0]),
            Some(vec!["b".to_owned(), "a".to_owned()])
        );
    }

    #[test]
    fn a_refused_link_is_asked_for_again_when_it_changes_or_after_a_while() {
        let mut refusal = Refusal::default();
        let asked = (Some("attempt-a".to_owned()), 40);
        assert!(!refusal.holds(&asked, 1_000));
        refusal.set(asked.clone(), 1_000);
        assert!(refusal.holds(&asked, 1_000 + ASK_AGAIN_MS - 1));
        assert!(!refusal.holds(&asked, 1_000 + ASK_AGAIN_MS));
        assert!(!refusal.holds(&(Some("attempt-b".into()), 40), 2_000));
        assert!(!refusal.holds(&(asked.0.clone(), 41), 2_000));
    }

    /// Civ on this computer, writing saves that the recorder copies.
    struct Computer {
        temp: tempfile::TempDir,
        actor: super::super::actor::Actor,
        start: u64,
        saves: u64,
    }

    impl Computer {
        async fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let source = temp.path().join("source");
            std::fs::create_dir(&source).unwrap();
            let actor = super::super::actor::Actor::start(
                temp.path().join("archive"),
                temp.path().join("preferences.json"),
                None,
            )
            .unwrap();
            actor
                .call(move |r| r.preferences(true, true, 30, Some(source)))
                .await
                .unwrap();
            let computer = Self {
                temp,
                actor,
                start: now_ms() - 100_000,
                saves: 0,
            };
            computer.scan().await;
            computer
        }

        async fn scan(&self) {
            let time = now_ms() + self.saves * 100_000;
            self.actor
                .call(move |r| {
                    for i in 0..12 {
                        r.store()?
                            .scan_step(time + i * 2_000, civup_native::Budget::default())?;
                    }
                    Ok(())
                })
                .await
                .unwrap();
        }

        /// Writes a turn of a game and returns when it was written.
        async fn plays(&mut self, seed: u32, turn: u32, leaders: [&str; 2]) -> u64 {
            use save_header::tests::{header_bytes, int};
            self.saves += 1;
            let written = self.start + self.saves * 1_000;
            let mut bytes = header_bytes(&[
                (0, leaders[0], "CIVILIZATION_A", 3),
                (1, leaders[1], "CIVILIZATION_B", 3),
            ]);
            bytes.extend(int([0x8c, 0x54, 0xee, 0x04], seed));
            bytes.extend(turn.to_le_bytes());
            let path = self
                .temp
                .path()
                .join(format!("source/{turn}-{seed}.Civ6Save"));
            std::fs::write(&path, bytes).unwrap();
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(written))
                .unwrap();
            drop(file);
            self.scan().await;
            written
        }

        fn link_to(&self, attempt: &str, phase: &str, leaders: [&str; 2]) -> CaptureContext {
            serde_json::from_value(json!({
                "schemaVersion": 1, "status": "associated", "accountId": "account-a",
                "playerId": "player-0", "sessionId": "session-a", "matchId": "match-a",
                "attemptId": attempt, "revision": 1, "sessionVersion": 3, "settingsRevision": 2,
                "expiresAt": now_ms() + 120_000, "phase": phase,
                "publication": "public-after-match",
                "saveWindow": { "after": self.start, "before": null },
                "slots": [
                    { "slot": 0, "playerId": "player-0", "team": null, "leader": leaders[0] },
                    { "slot": 1, "playerId": "player-1", "team": null, "leader": leaders[1] },
                ],
            }))
            .unwrap()
        }

        /// Follows the link and returns when the saves queued for it were written.
        async fn queued(&self, context: CaptureContext) -> (Vec<u64>, bool) {
            let epoch = self.actor.epoch.load(Ordering::Acquire);
            let (_, moved) = link(&self.actor, context.clone(), None, 0, epoch)
                .await
                .unwrap();
            let queued = self
                .actor
                .call(move |r| {
                    let auth = context.association()?;
                    let saves = r.store()?.attempt_saves(&auth, now_ms())?;
                    let mut queued: Vec<_> = saves
                        .into_iter()
                        .filter(|save| save.2.is_some())
                        .map(|save| save.1)
                        .collect();
                    queued.sort();
                    Ok(queued)
                })
                .await
                .unwrap();
            (queued, moved.is_some())
        }
    }

    const A: &str = "LEADER_A";
    const B: &str = "LEADER_B";

    #[tokio::test]
    async fn a_confirmation_on_a_later_turn_keeps_the_first_turns() {
        let mut computer = Computer::new().await;
        let first = computer.plays(1, 1, [A, B]).await;
        let automatic = computer.link_to("automatic", "active", [A, B]);
        assert_eq!(computer.queued(automatic.clone()).await.0, [first]);
        // Turn 1 was already uploaded under the link before the confirmation.
        computer
            .actor
            .call(move |r| {
                let auth = automatic.association()?;
                for ticket in r.store()?.attempt_upload_snapshot(&auth, now_ms())? {
                    r.store()?.finish_upload(&ticket, &auth, now_ms(), true)?;
                }
                Ok(())
            })
            .await
            .unwrap();
        let later = computer.plays(1, 20, [A, B]).await;
        let confirmed = computer.link_to("confirmed", "active", [A, B]);
        assert_eq!(computer.queued(confirmed).await.0, [first, later]);

        // What the host's app reads for the confirmation.
        let start = computer.start;
        computer
            .actor
            .call(move |r| {
                assert_eq!(
                    r.seat_leaders(start, &[1, 0])?,
                    Some(vec![B.to_owned(), A.to_owned()])
                );
                assert_eq!(r.seat_leaders(start, &[0, 2])?, None);
                assert_eq!(r.seat_leaders(now_ms(), &[0, 1])?, None);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_save_queued_as_it_was_written_is_linked_and_found_for_a_request() {
        let mut computer = Computer::new().await;
        let later = computer.plays(1, 20, [A, B]).await;
        let context = computer.link_to("attempt", "active", [A, B]);
        // Queued before the match was compared with its saves.
        let queued = context.clone();
        let hash = computer
            .actor
            .call(move |r| {
                let auth = queued.association()?;
                let saves = r.store()?.attempt_saves(&auth, now_ms())?;
                let hash = saves[0].0.clone();
                r.store()?
                    .sort_uploads(&auth, now_ms(), std::slice::from_ref(&hash), &[])?;
                Ok(hash)
            })
            .await
            .unwrap();
        assert_eq!(computer.queued(context).await.0, [later]);
        computer
            .actor
            .call(move |r| {
                let matches = r.store()?.matches_for(std::slice::from_ref(&hash), None)?;
                assert_eq!(matches, ["match-a"]);

                r.index_step();
                let wanted = [json!({"attemptId":"attempt","turn":42})];
                assert_eq!(r.uploaded_saves(&wanted)?, [hash]);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_rehost_after_a_confirmation_waits_for_the_next_one() {
        let mut computer = Computer::new().await;
        // The two players traded leaders, which the host confirmed.
        let first = computer.plays(1, 1, [B, A]).await;
        let confirmed = computer.link_to("confirmed", "active", [B, A]);
        assert_eq!(computer.queued(confirmed).await, (vec![first], false));

        // An upload was already being prepared for the first game.
        let uploads = computer.temp.path().join("recording-upload");
        let receipts = super::super::receipt_store::Receipts::open(&uploads).unwrap();
        receipts
            .canonical(&computer.link_to("confirmed", "active", [B, A]))
            .unwrap();

        let rehost = computer.plays(2, 1, [A, B]).await;
        // Nothing of either game goes out, also once the match is reported.
        let reported = computer.link_to("confirmed", "reported", [B, A]);
        assert_eq!(computer.queued(reported.clone()).await, (vec![], true));
        computer
            .actor
            .call(move |r| {
                assert!(!r.upload_ready(&reported));
                assert!(receipts.paths()?.is_empty());
                assert_eq!(r.bundle_inputs(&reported).err().unwrap().code, "no_uploads");
                assert_eq!(r.store()?.list("", 10)?.len(), 2);
                Ok(())
            })
            .await
            .unwrap();

        let again = computer.link_to("again", "active", [A, B]);
        assert_eq!(computer.queued(again).await, (vec![rehost], false));
    }
}
