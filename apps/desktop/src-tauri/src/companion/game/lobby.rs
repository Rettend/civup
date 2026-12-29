use super::*;
use crate::companion::{intent::BridgeSelection, live_pace::Reported};
use bridge::{Slot, SlotPatch, Snapshot};
use seats::{Follow, Step};
use std::collections::BTreeMap;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recipe {
    pub account_id: String,
    pub player_id: String,
    pub session_id: String,
    pub expires_at: u64,
    import_id: String,
    pub(super) match_id: String,
    session_version: u64,
    pub(super) host: bool,
    pub(super) seats: Vec<Seat>,
    settings: Vec<Target>,
    /// Missing on servers that don't keep a seat order.
    #[serde(default, rename = "civLobby")]
    pub(super) civ: Option<Order>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Order {
    pub(super) version: u64,
    pub(super) applied: bool,
    /// The Civ lobby the host applied, as named by their app.
    #[serde(default)]
    pub(super) lobby: Option<String>,
    pub(super) host_id: String,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Seat {
    pub(super) player_id: String,
    pub(super) lobby_slot: u8,
    draft_seat: u8,
    pub(super) team: Option<i8>,
    pub(super) leader_type: Option<String>,
    leader_name: Option<String>,
    display_name: Option<String>,
    steam_hash: Option<String>,
    /// Where this player sits in Civ, when the players chose another order.
    civ_slot: Option<u8>,
    /// The person in Civ, named by their own app or by the host.
    person_hash: Option<String>,
    #[serde(default)]
    picked: bool,
    /// This player's app moves their seat.
    #[serde(default)]
    pub(super) app: bool,
}
impl Seat {
    pub(super) fn place(&self) -> u8 {
        self.civ_slot.unwrap_or(self.lobby_slot)
    }
}
#[derive(Clone, Deserialize)]
struct Target {
    field: String,
    parameter: Option<String>,
    value: Option<Scalar>,
    display: Value,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    #[serde(skip)]
    Preview,
    #[serde(skip)]
    /// Keeps the seats in order after the host applied the lobby.
    Follow,
    /// The host names a person Civ can't match.
    Pick {
        key: String,
        slot: u8,
        seat: Option<u8>,
    },
    Swap {
        a: u8,
        b: u8,
        version: u64,
    },
    Pair {
        key: String,
        #[serde(default)]
        automatic: bool,
    },
    Apply {
        key: String,
        revision: u32,
        #[serde(skip)]
        progress: Option<Progress>,
    },
    Unpair {
        key: String,
    },
    Retry {
        key: String,
    },
}

impl Command {
    fn applies_lobby(&self, recipe: &Recipe, s: &Snapshot) -> Result<bool> {
        if !matches!(self, Self::Apply { .. }) || !recipe.host || recipe.civ.is_none() {
            return Ok(false);
        }
        if !s.host {
            return Err(Failure::new("bridge_not_editable"));
        }
        Ok(true)
    }
}

/// What to do after a command: another step of it, or a change to save for everyone in the match.
#[derive(Default)]
pub struct Outcome {
    pub next: Option<Command>,
    pub save: Option<Value>,
}
impl Outcome {
    fn save(value: Value) -> Self {
        Self {
            next: None,
            save: Some(value),
        }
    }
}

const REFUSALS: u8 = 3;
const CONFIRM_MS: u64 = 30_000;

#[derive(Default)]
pub struct Progress {
    sequence: u32,
    sent_at: u64,
    answered_at: u64,
    retry_at: u64,
    refused: u8,
    sent: Vec<String>,
    skipped: Vec<String>,
}

impl Progress {
    /// False while Civ has not answered the last step yet.
    fn settled(&mut self, status: &BridgeStatus, unanswered: bool, now: u64) -> Result<bool> {
        if now < self.retry_at {
            return Ok(false);
        }
        if self.sequence == 0 && !unanswered {
            return Ok(true);
        }
        let whole = status.capabilities.whole_lobby;
        let answer = status
            .last_response
            .as_ref()
            .filter(|r| r.command_seq == self.sequence);
        let answer = answer.filter(|_| !unanswered && status.snapshot_at_ms >= self.sent_at);
        if answer.is_some() && self.answered_at < self.sent_at {
            self.answered_at = status.snapshot_at_ms;
        }
        // Without whole lobbies, a preset can still change other values right after the answer.
        let Some(answer) = answer.filter(|_| {
            whole
                || status.snapshot_at_ms > self.answered_at
                || status.snapshot_at_ms >= self.sent_at.saturating_add(1000)
        }) else {
            return if now.saturating_sub(self.sent_at) > CONFIRM_MS {
                Err(Failure::new("bridge_pending"))
            } else {
                Ok(false)
            };
        };
        if answer.context != status.context || answer.revision != status.revision {
            return Err(changed());
        }
        let mut refused = false;
        match (&answer.code, &answer.result) {
            (bridge::ResponseCode::Executed, Some(ResponseResult::Applied(result))) => {
                if result.differences.iter().any(|d| d.field == "lobby") {
                    refused = true;
                } else if result.code == bridge::ApplyCode::Rejected {
                    // One refused value rejects the whole step, so leave it out and send the rest.
                    refused = result.differences.is_empty();
                    self.skipped
                        .extend(result.differences.iter().map(|d| d.field.clone()));
                } else if whole {
                    // The game already tried these a few times.
                    self.skipped
                        .extend(result.differences.iter().map(|d| d.field.clone()));
                }
            }
            (
                bridge::ResponseCode::NotEditable
                | bridge::ResponseCode::StaleRevision
                | bridge::ResponseCode::Expired,
                _,
            ) => refused = true,
            _ => return Err(changed()),
        }
        if refused {
            self.refused += 1;
            if self.refused >= REFUSALS {
                return Err(Failure::new("bridge_not_editable"));
            }
            self.retry_at = now.saturating_add(1000);
        }
        self.sequence = 0;
        Ok(!refused)
    }

    /// A preset can reset values written before it, so each one gets a second try.
    fn allows(&self, field: &str) -> bool {
        !self.skipped.iter().any(|f| f == field)
            && self.sent.iter().filter(|f| *f == field).count() < 2 + usize::from(self.refused)
    }
}

/// Which lobbies were linked or unlinked since the app started.
#[derive(Default)]
pub(super) struct Links {
    tried: Option<(String, String, u32)>,
    pub(super) unlinked: std::collections::BTreeSet<String>,
}

pub(super) struct Setup {
    selection: BridgeSelection,
    recipe: Recipe,
}

fn changed() -> Failure {
    Failure::new("lobby_changed")
}

impl Step {
    fn request(&self, status: &BridgeStatus, s: &Snapshot) -> Result<BridgeRequest> {
        let revision = status.revision.checked_add(1).ok_or_else(changed)?;
        Ok(match self {
            Self::Move {
                from,
                to,
                network_id,
            } => BridgeRequest::MoveSeat(bridge::MoveRequest {
                expected_context: status.context,
                expected_revision: status.revision,
                revision,
                slot: *from,
                network_id: network_id.clone(),
                to: *to,
            }),
            Self::Slots(slots) => {
                let request = ApplyRequest {
                    expected_context: status.context,
                    expected_revision: status.revision,
                    revision,
                    settings: vec![],
                    slots: slots.clone(),
                };
                if s.host {
                    BridgeRequest::Apply(request)
                } else {
                    BridgeRequest::OwnSlot(request)
                }
            }
        })
    }
}

fn occupied(slot: &Slot) -> bool {
    slot.slot <= 61
        && !slot
            .leader
            .as_deref()
            .is_some_and(|s| s.contains("SPECTATOR") || s.contains("OBSERVER"))
        && match (slot.human, slot.status) {
            (Some(true), Some(3)) => slot.connected == Some(true),
            (Some(false), Some(1)) => true,
            _ => false,
        }
}

fn roster_key(recipe: &Recipe, status: &BridgeStatus, s: &Snapshot) -> String {
    let mut ids = s
        .slots
        .iter()
        .filter(|p| occupied(p))
        .map(|p| (p.slot, &p.network_id, p.human))
        .collect::<Vec<_>>();
    ids.sort_by_key(|p| p.0);
    hash(
        json!([
            recipe.import_id,
            status.stream,
            status.context,
            s.local_player,
            s.host,
            s.transport,
            ids
        ])
        .to_string()
        .as_bytes(),
    )
}

fn person(recipe: &Recipe, id: &str) -> String {
    hash(format!("{}:{id}", recipe.session_id).as_bytes())
}

fn linked(recipe: &Recipe, s: &Snapshot, slot: &Slot) -> Option<u8> {
    if slot.human != Some(true) || !occupied(slot) {
        return None;
    }
    let id = slot.network_id.as_deref()?;
    let steam = s.transport == Some(1)
        && id.len() == 17
        && id.starts_with("7656119")
        && id.bytes().all(|c| c.is_ascii_digit());
    let digest = person(recipe, id);
    let mut matches = recipe.seats.iter().filter(|p| {
        p.person_hash
            .as_ref()
            .or(p.steam_hash.as_ref().filter(|_| steam))
            == Some(&digest)
    });
    let seat = matches.next()?.lobby_slot;
    matches.next().is_none().then_some(seat)
}

/// Who sits where, as seat to Civ slot.
pub(super) type Seating = BTreeMap<u8, u8>;

pub(super) fn seating(recipe: &Recipe, s: &Snapshot) -> Seating {
    let mut seats = BTreeMap::new();
    let found = s
        .slots
        .iter()
        .filter_map(|slot| Some((linked(recipe, s, slot)?, slot.slot)))
        .collect::<Vec<_>>();
    for (seat, slot) in &found {
        if found.iter().filter(|p| p.0 == *seat).count() == 1 {
            seats.insert(*seat, *slot);
        }
    }
    let linked_slots = found.iter().map(|p| p.1).collect::<Vec<_>>();
    let local = |p: &Slot| Some(i32::from(p.slot)) == s.local_player;
    if let (Some(own), Some(slot)) = (
        recipe
            .seats
            .iter()
            .find(|p| p.player_id == recipe.player_id),
        s.slots
            .iter()
            .find(|p| local(p) && occupied(p) && p.human == Some(true)),
    ) {
        if !linked_slots.contains(&slot.slot) {
            seats.entry(own.lobby_slot).or_insert(slot.slot);
        }
    }
    let mut free = s
        .slots
        .iter()
        .filter(|p| occupied(p) && !local(p) && !linked_slots.contains(&p.slot))
        .map(|p| (p.slot, p.human == Some(true)))
        .collect::<Vec<_>>();
    free.sort_by_key(|p| p.0);
    let mut open = recipe
        .seats
        .iter()
        .filter(|p| p.player_id != recipe.player_id && !seats.contains_key(&p.lobby_slot))
        .map(|p| {
            (
                p.place(),
                p.lobby_slot,
                p.person_hash.is_some() || (p.steam_hash.is_some() && s.transport == Some(1)),
            )
        })
        .collect::<Vec<_>>();
    open.sort_unstable();
    let only = |open: &[(u8, u8, bool)], free: &[(u8, bool)], unlinked: bool| {
        let mut people = free.iter().filter(|p| p.1);
        let mut waiting = open.iter().filter(|p| !unlinked || !p.2);
        match (people.next(), people.next(), waiting.next(), waiting.next()) {
            (Some(slot), None, Some(seat), None) => Some((seat.1, slot.0)),
            _ => None,
        }
    };
    let mut seated = Vec::new();
    // A player with a linked account who is missing can't be the unknown person.
    if let Some((seat, slot)) = only(&open, &free, true) {
        seated.push((seat, slot));
        open.retain(|p| p.1 != seat);
        free.retain(|p| p.0 != slot);
    }
    let people = free.iter().any(|p| p.1);
    let unlinked = open.iter().any(|p| !p.2);
    let mut computers = free
        .iter()
        .filter(|p| !p.1)
        .map(|p| p.0)
        .collect::<Vec<_>>();
    let mut vacant = open
        .iter()
        .filter(|p| p.2 || !(people && unlinked))
        .map(|p| (p.0, p.1))
        .collect::<Vec<_>>();
    // A computer already in a missing player's place keeps it.
    vacant.retain(|(place, seat)| {
        let here = computers.contains(place);
        if here {
            seated.push((*seat, *place));
            computers.retain(|slot| slot != place);
        }
        !here
    });
    seated.extend(vacant.into_iter().map(|p| p.1).zip(computers));
    open.retain(|p| seated.iter().all(|done| done.0 != p.1));
    if let Some(last) = only(&open, &free, false) {
        seated.push(last);
    }
    seats.extend(seated);
    seats
}

/// What is still wrong in one Civ seat. The seat keeps its leader and team when players move.
pub(super) fn patch(
    status: &BridgeStatus,
    s: &Snapshot,
    seat: &Seat,
    slot: &Slot,
) -> Option<SlotPatch> {
    let team = seat.team.unwrap_or(-1);
    let used = s
        .slots
        .iter()
        .map(|p| p.team.unwrap_or(-1))
        .collect::<Vec<_>>();
    let players = s.slots.iter().filter(|p| occupied(p)).count();
    let patch = SlotPatch {
        slot: slot.slot,
        network_id: slot.network_id.clone(),
        team: (slot.team != Some(i32::from(team)) && team_allowed(status, players, &used, team))
            .then_some(team),
        leader: seat
            .leader_type
            .clone()
            .filter(|leader| slot.leader.as_ref() != Some(leader)),
    };
    (status.capabilities.supports_slot_patches()
        && (patch.team.is_some() || patch.leader.is_some()))
    .then_some(patch)
}

/// Older versions of the game connection only accept teams in use and the first unused number.
fn team_allowed(status: &BridgeStatus, players: usize, teams: &[i32], team: i8) -> bool {
    let team = i32::from(team);
    team < 0
        || teams.contains(&team)
        || (status.capabilities.move_seat && usize::try_from(team).is_ok_and(|t| t < players))
        || (0..).find(|t| !teams.contains(t)) == Some(team)
}

#[derive(Default)]
pub(super) struct Plan {
    settings: Vec<Setting>,
    pub(super) slots: Vec<SlotPatch>,
    differences: Vec<Value>,
    pub(super) seats: Vec<Value>,
}
impl Plan {
    pub(super) fn request(self, status: &BridgeStatus) -> Result<BridgeRequest> {
        let snapshot = status.snapshot.as_ref().ok_or_else(changed)?;
        if self.settings.is_empty() && self.slots.is_empty() {
            return Err(Failure::new("bridge_no_settings"));
        }
        let request = ApplyRequest {
            expected_context: status.context,
            expected_revision: status.revision,
            revision: status.revision.checked_add(1).ok_or_else(changed)?,
            settings: self.settings,
            slots: self.slots,
        };
        Ok(if snapshot.host {
            BridgeRequest::Apply(request)
        } else {
            BridgeRequest::OwnSlot(request)
        })
    }
}
pub(super) fn plan(
    recipe: &Recipe,
    status: &BridgeStatus,
    s: &Snapshot,
    follow: &Follow,
    progress: &Progress,
) -> Plan {
    let mut plan = Plan::default();
    let host = recipe.host && s.host;
    let whole = status.capabilities.whole_lobby;
    let differs = |target: &Target| {
        let observed = s
            .settings
            .iter()
            .find(|f| Some(f.parameter.as_str()) == target.parameter.as_deref())
            .and_then(|f| f.value.as_ref());
        observed.is_none() || observed != target.value.as_ref()
    };
    let supported = |parameter: &str| {
        bridge::known_setting(parameter)
            && status
                .capabilities
                .apply_parameters
                .iter()
                .any(|p| p == parameter)
    };
    let writable = |parameter: &str, value: &Option<Scalar>| {
        value.as_ref().is_some_and(|value| {
            supported(parameter)
                && s.definitions.iter().any(|d| {
                    d.parameter == parameter && d.available && d.writable
                        && (d.truncated || d.values.is_empty() || d.values.contains(value))
                        && !matches!(value, Scalar::Int(n) if d.minimum.is_some_and(|min| *n < min) || d.maximum.is_some_and(|max| *n > max))
                })
        })
    };
    // A new preset or map can reset settings that already match.
    let reshapes = whole
        && recipe.settings.iter().any(|target| {
            let parameter = target.parameter.as_deref().unwrap_or("");
            bridge::reshapes_lobby(parameter)
                && differs(target)
                && progress.allows(parameter)
                && writable(parameter, &target.value)
        });
    let mut structural = false;
    for target in &recipe.settings {
        let changed = differs(target);
        if !changed && !reshapes {
            continue;
        }
        let parameter = target.parameter.as_deref().unwrap_or("");
        let writable = writable(parameter, &target.value);
        if changed {
            plan.differences.push(json!({
                "field":target.field, "display":target.display,
                "enabled":target.value == Some(Scalar::Bool(true)), "manual":!writable
            }));
        }
        let sendable = writable || (reshapes && target.value.is_some() && supported(parameter));
        if host
            && sendable
            && !structural
            && plan.settings.len() < status.capabilities.max_settings()
            && progress.allows(parameter)
        {
            structural = !whole && bridge::reshapes_lobby(parameter);
            plan.settings.push(Setting {
                parameter: parameter.into(),
                value: target.value.clone().unwrap(),
            });
        }
    }
    let at = seating(recipe, s);
    let round = follow.round(recipe, s);
    let named = |seat: u8| {
        recipe
            .seats
            .iter()
            .find(|p| p.lobby_slot == seat)
            .and_then(|p| p.display_name.clone())
    };
    let mut seats = recipe.seats.iter().collect::<Vec<_>>();
    seats.sort_by_key(|p| p.place());
    for seat in seats {
        let id = at.get(&seat.lobby_slot).copied();
        let slot = id.and_then(|id| s.slots.iter().find(|p| p.slot == id));
        let team = seat.team.unwrap_or(-1);
        let wrong_leader =
            slot.is_some_and(|p| seat.leader_type.is_some() && p.leader != seat.leader_type);
        let wrong_team = slot.is_some_and(|p| p.team != Some(i32::from(team)));
        let own = seat.player_id == recipe.player_id;
        let step = round.get(&seat.lobby_slot);
        let state = match slot {
            None => "missing",
            Some(_) if step.is_some_and(|p| p.active) => "moving",
            Some(_) if step.is_some() => "blocked",
            Some(p) if !own && p.human == Some(true) && (wrong_leader || wrong_team) => "waiting",
            Some(_) if seat.leader_type.is_none() => "unknown",
            Some(_) if wrong_leader => "leader",
            Some(_) if wrong_team => "team",
            Some(p) if p.slot != seat.place() => "position",
            Some(_) => "matched",
        };
        let waiting = step
            .filter(|p| !p.active)
            .and_then(|p| p.with)
            .and_then(named);
        plan.seats.push(
            json!({"lobbySlot":seat.lobby_slot,"place":seat.place(),"draftSeat":seat.draft_seat,"team":seat.team,
            "player":seat.display_name,"leader":seat.leader_name,"slot":id,"status":state,"own":own,"waitingFor":waiting,
            "actual":slot.filter(|_| wrong_leader && matches!(state, "leader" | "waiting")).and_then(|p| p.leader.as_deref())}),
        );
        let Some(p) = slot else { continue };
        let own = own && p.human == Some(true) && p.network_id.is_some();
        let ai = host && p.human == Some(false);
        if (!own && !ai)
            || p.ready != Some(false)
            || (!wrong_leader && !wrong_team)
            || !progress.allows(&format!("slot.{}", p.slot))
        {
            continue;
        }
        plan.slots.push(SlotPatch {
            slot: p.slot,
            network_id: p.network_id.clone(),
            team: wrong_team.then_some(team),
            leader: wrong_leader.then(|| seat.leader_type.clone()).flatten(),
        });
    }
    plan.slots.sort_by_key(|p| p.team);
    let mut teams = s
        .slots
        .iter()
        .map(|p| (p.slot, p.team.unwrap_or(-1)))
        .collect::<BTreeMap<_, _>>();
    plan.slots.retain_mut(|patch| {
        if let Some(team) = patch.team {
            let used = teams.values().copied().collect::<Vec<_>>();
            if team_allowed(
                status,
                s.slots.iter().filter(|p| occupied(p)).count(),
                &used,
                team,
            ) {
                teams.insert(patch.slot, i32::from(team));
            } else {
                patch.team = None;
            }
        }
        patch.team.is_some() || patch.leader.is_some()
    });
    if (!plan.settings.is_empty() && !whole)
        || !status.capabilities.supports_slot_patches()
        || (!s.host && !status.capabilities.own_slot)
    {
        plan.slots.clear()
    }
    plan
}

impl Game {
    /// This player's seat while a game is being played.
    pub(crate) fn local_slot(&self) -> Option<u8> {
        let status = self.status.as_ref().filter(|s| s.phase == Phase::Game)?;
        let local = status.snapshot.as_ref()?.local_player?;
        u8::try_from(local).ok()
    }

    /// Only a current report counts, so a silent connection says nothing.
    pub(crate) fn reported(&self) -> Option<Reported> {
        let status = self
            .status
            .as_ref()
            .filter(|s| now_ms().saturating_sub(s.observed_at_ms) <= 15_000)?;
        match status.phase {
            Phase::Game => Some(Reported::Game),
            Phase::Loading => Some(Reported::Loading),
            Phase::Lobby | Phase::Left => Some(Reported::Out),
            Phase::Unknown | Phase::Unavailable => None,
        }
    }

    pub(crate) fn clear_lobby(&mut self) {
        self.lobby = None;
    }

    /// Who is in the open Civ lobby, or nothing while no lobby is open.
    pub(crate) fn people_in_lobby(&self) -> Option<String> {
        let status = self.status.as_ref()?;
        let s = status.snapshot.as_ref()?;
        let open = status.phase == Phase::Lobby
            && status.capabilities.snapshot == "draft_v1"
            && s.in_session
            && !s.truncated
            && now_ms().saturating_sub(status.snapshot_at_ms) <= 15_000;
        let mut people = s
            .slots
            .iter()
            .filter_map(|p| p.network_id.as_deref())
            .collect::<Vec<_>>();
        people.sort_unstable();
        open.then(|| people.join(" "))
    }

    pub(crate) fn loaded_recipe(&self) -> Option<Recipe> {
        self.lobby.as_ref().map(|p| p.recipe.clone())
    }

    pub(crate) fn lobby_needs(
        &self,
        session: &str,
        context: Option<&CaptureContext>,
    ) -> super::super::lobby_watch::Needs {
        let view = self
            .status
            .as_ref()
            .and_then(|status| self.lobby_view(status, status.snapshot.as_ref()?, context))
            .filter(|view| view["sessionId"] == session);
        let Some(view) = view else {
            return Default::default();
        };
        super::super::lobby_watch::Needs {
            link: view["key"]
                .as_str()
                .filter(|_| view["link"] == true)
                .map(str::to_owned),
            follow: view["follow"] == true,
            hurry: view["bound"] == true && self.seats_moving(),
        }
    }

    fn seats_moving(&self) -> bool {
        let snapshot = self.status.as_ref().and_then(|p| p.snapshot.as_ref());
        match (&self.lobby, snapshot) {
            (Some(setup), Some(s)) => self.follow.busy(&setup.recipe, s),
            _ => false,
        }
    }

    /// True while the game still has to answer or players are changing seats.
    pub(crate) fn hurries(&self) -> bool {
        self.status
            .as_ref()
            .is_some_and(|s| s.phase == Phase::Lobby)
            && (self.seats_moving() || self.client.pending_command().is_ok_and(|p| p.is_some()))
    }

    /// Keeps the seat plan up to date with every reading of the lobby.
    pub(super) fn observe_seats(&mut self, status: &BridgeStatus) {
        let (Some(setup), Some(s)) = (&self.lobby, &status.snapshot) else {
            return;
        };
        if status.phase == Phase::Lobby && s.in_session && !s.truncated {
            self.follow.observe(&setup.recipe, status, s, now_ms());
        }
    }

    fn recording_for_lobby<'a>(
        &self,
        recipe: &Recipe,
        context: Option<&'a CaptureContext>,
    ) -> Option<&'a CaptureContext> {
        context.filter(|c| {
            self.is_bound(c)
                && c.match_id.as_deref() == Some(recipe.match_id.as_str())
                && c.validate(
                    &recipe.session_id,
                    &recipe.account_id,
                    &recipe.player_id,
                    now_ms(),
                )
                .is_ok()
        })
    }
    pub(super) fn lobby_view(
        &self,
        status: &BridgeStatus,
        s: &Snapshot,
        context: Option<&CaptureContext>,
    ) -> Option<Value> {
        let setup = self.lobby.as_ref()?;
        let recipe = &setup.recipe;
        if setup.selection != self.selection()?
            || s.truncated
            || status.phase != Phase::Lobby
            || !s.in_session
        {
            return None;
        }
        let key = roster_key(recipe, status, s);
        let plan = plan(recipe, status, s, &self.follow, &Progress::default());
        let bound = self.lobby_bound(recipe, status, context);
        let now = now_ms();
        let step = self.follow.step(recipe, status, s, now);
        let wrong =
            |p: &Value| matches!(p["status"].as_str(), Some("leader" | "team" | "position"));
        let work = match &recipe.civ {
            Some(_) if recipe.host && !s.host => false,
            Some(civ) if recipe.host => {
                !civ.applied
                    || !plan.settings.is_empty()
                    || (step.is_none()
                        && !self.follow.busy(recipe, s)
                        && plan.seats.iter().any(wrong))
            }
            Some(civ) if civ.applied => false,
            _ => !plan.settings.is_empty() || !plan.slots.is_empty(),
        };
        let editable = recipe.expires_at > now
            && now.saturating_sub(status.snapshot_at_ms) <= bridge::EDITABLE_MS
            && (if s.host {
                s.editable
            } else {
                status.capabilities.own_slot
            })
            && work;
        let at = seating(recipe, s);
        let absent = recipe.seats.iter().any(|p| !at.contains_key(&p.lobby_slot));
        let people = s
            .slots
            .iter()
            .filter(|_| recipe.host && recipe.civ.is_some())
            .filter(|p| occupied(p) && p.human == Some(true) && p.network_id.is_some())
            .filter_map(|p| {
                let seat = recipe
                    .seats
                    .iter()
                    .find(|seat| at.get(&seat.lobby_slot) == Some(&p.slot));
                seat.map_or(absent, |seat| seat.picked)
                    .then(|| json!({"slot":p.slot,"seat":seat.map(|p|p.lobby_slot)}))
            })
            .collect::<Vec<_>>();
        Some(
            json!({"sessionId":recipe.session_id,"key":key,"bound":bound,"editable":editable,
            "link":!bound && self.links_itself(recipe, status, s),
            "seats":plan.seats,"differences":plan.differences,"revision":status.revision,
            "host":recipe.host,"follow":bound && (step.is_some() || self.follow.waiting()),"people":people,
            "order":recipe.civ.as_ref().map(|p|p.version),"applied":recipe.civ.as_ref().is_some_and(|p|p.applied)}),
        )
    }

    fn lobby_bound(
        &self,
        recipe: &Recipe,
        status: &BridgeStatus,
        context: Option<&CaptureContext>,
    ) -> bool {
        self.recording_for_lobby(recipe, context).is_some()
            || status.pairing.as_ref().is_some_and(|p| {
                p.client == self.client_id
                    && p.session == recipe.session_id
                    && p.attempt == recipe.import_id
                    && p.context == status.context
            })
    }

    /// Linking only tells the bridge which match this lobby belongs to. It changes nothing in Civ.
    fn links_itself(&self, recipe: &Recipe, status: &BridgeStatus, s: &Snapshot) -> bool {
        // Players who joined link once the host applied the lobby, and only where that host sits.
        let hosts = |civ: &Order| {
            recipe
                .seats
                .iter()
                .find(|p| p.player_id == civ.host_id)
                .is_some_and(|p| {
                    s.slots
                        .iter()
                        .any(|slot| linked(recipe, s, slot) == Some(p.lobby_slot))
                })
        };
        // Away from the match page, a host's lobby counts only once someone else from the match is in it.
        let hosting = s.host
            && (self.shown.as_ref() == Some(&recipe.session_id)
                || s.slots.iter().any(|slot| {
                    Some(i32::from(slot.slot)) != s.local_player
                        && linked(recipe, s, slot).is_some()
                }));
        (hosting || (!s.host && recipe.civ.as_ref().is_some_and(|p| p.applied && hosts(p))))
            && recipe.expires_at > now_ms()
            && !self.links.unlinked.contains(&recipe.match_id)
            && self.links.tried.as_ref()
                != Some(&(
                    recipe.import_id.clone(),
                    status.stream.clone(),
                    status.context,
                ))
            && status.pending_command_seq.is_none()
            && self.client.pending_command().is_ok_and(|p| p.is_none())
            && status.pairing.as_ref().is_none_or(|p| {
                p.client == self.client_id
                    && (p.context != status.context || p.session == recipe.session_id)
            })
    }

    /// Names the open Civ lobby for as long as this app runs, so an earlier Apply never counts for another one.
    pub(super) fn lobby_id(&self, status: &BridgeStatus) -> String {
        hash(
            json!([self.instance_id, status.stream, status.context])
                .to_string()
                .as_bytes(),
        )
    }

    pub(crate) fn lobby_command(
        &mut self,
        selection: BridgeSelection,
        mut recipe: Recipe,
        cmd: Command,
        context: Option<&CaptureContext>,
    ) -> Result<Outcome> {
        self.validate_selection(&selection)?;
        let status = self.status.as_ref().ok_or_else(changed)?;
        let s = status
            .snapshot
            .as_ref()
            .filter(|s| {
                status.phase == Phase::Lobby
                    && s.in_session
                    && !s.truncated
                    && status.capabilities.snapshot == "draft_v1"
                    && now_ms().saturating_sub(status.snapshot_at_ms) <= 15_000
            })
            .ok_or_else(|| Failure::new("bridge_unavailable"))?;
        let lobby = self.lobby_id(status);
        let mut release = None;
        if let (true, Some(civ)) = (recipe.host, &mut recipe.civ) {
            if civ.applied && civ.lobby.as_ref() != Some(&lobby) {
                civ.applied = false;
                release = Some(json!({"change":"release","lobby":civ.lobby}));
            }
        }
        let key = roster_key(&recipe, status, s);
        // The host's settings don't depend on who sits where.
        let applies = cmd.applies_lobby(&recipe, s)?;
        let expected = match &cmd {
            Command::Preview | Command::Follow | Command::Swap { .. } => None,
            Command::Pair { key, .. }
            | Command::Pick { key, .. }
            | Command::Apply { key, .. }
            | Command::Unpair { key }
            | Command::Retry { key } => Some(key).filter(|_| !applies),
        };
        let stale = expected.is_some_and(|k| *k != key);
        if let Command::Pair { automatic, .. } = &cmd {
            if *automatic && !self.links_itself(&recipe, status, s) {
                return Ok(Outcome::default());
            }
            self.links.tried = Some((
                recipe.import_id.clone(),
                status.stream.clone(),
                status.context,
            ));
            self.links.unlinked.remove(&recipe.match_id);
        }
        let recording = self.recording_for_lobby(&recipe, context);
        if matches!(cmd, Command::Pair { .. }) && context.is_some_and(|c| self.is_bound(c)) {
            return Err(changed());
        }
        let auth = if let Some(c) = recording.filter(|_| {
            matches!(
                cmd,
                Command::Apply { .. } | Command::Retry { .. } | Command::Follow
            )
        }) {
            c.association()?
        } else {
            civup_native::ServerAssociation::from_authenticated_server(
                recipe.account_id.clone(),
                recipe.session_id.clone(),
                recipe.import_id.clone(),
                recipe.session_version,
                recipe.expires_at,
            )?
            .on(&crate::account::server_key())
        };
        let bound = self.lobby_bound(&recipe, status, context);
        self.follow.observe(&recipe, status, s, now_ms());
        self.lobby = Some(Setup {
            selection: selection.clone(),
            recipe,
        });
        if stale {
            return Err(changed());
        }
        let recipe = &self.lobby.as_ref().unwrap().recipe;
        let mut next = None;
        let request = match cmd {
            Command::Preview => {
                return Ok(release
                    .or_else(|| own_person(recipe, status, s))
                    .map(Outcome::save)
                    .unwrap_or_default())
            }
            Command::Pick { slot, seat, .. } => {
                return pick(recipe, s, slot, seat).map(Outcome::save)
            }
            Command::Swap { a, b, version } => {
                let player = |seat: u8| {
                    recipe
                        .seats
                        .iter()
                        .find(|p| p.lobby_slot == seat)
                        .map(|p| p.player_id.as_str())
                        .ok_or_else(changed)
                };
                return Ok(Outcome::save(
                    json!({"change":"swap","a":player(a)?,"b":player(b)?,"version":version}),
                ));
            }
            Command::Follow => {
                let now = now_ms();
                let step = self
                    .follow
                    .step(recipe, status, s, now)
                    .filter(|_| bound && self.client.pending_command().is_ok_and(|p| p.is_none()));
                let Some(step) = step else {
                    return Ok(Outcome::default());
                };
                let request = step.request(status, s)?;
                let ticket = self
                    .client
                    .submit_for_selection(&auth, &selection.stream, selection.context, request, now)
                    .map_err(|e| {
                        self.follow.failed();
                        failure(e)
                    })?;
                self.follow.sent(step, ticket.sequence(), now);
                return Ok(Outcome::default());
            }
            Command::Pair { .. } if status.pairing.is_some() => BridgeRequest::BindAttempt,
            Command::Pair { .. } => BridgeRequest::Pair,
            Command::Unpair { .. } => {
                self.links.unlinked.insert(recipe.match_id.clone());
                BridgeRequest::Unpair
            }
            Command::Retry { .. } => {
                return self
                    .client
                    .retry_pending(&auth, now_ms())
                    .map(|_| Outcome::default())
                    .map_err(failure)
            }
            Command::Apply {
                revision, progress, ..
            } => {
                // Linking and moving seats in the background change the revision too.
                if progress.is_none() && !applies && status.revision != revision {
                    return Err(changed());
                }
                let following = progress.is_some();
                let mut progress = progress.unwrap_or_else(|| Progress {
                    sent_at: now_ms(),
                    ..Default::default()
                });
                let unanswered = status.pending_command_seq.is_some()
                    || self.client.pending_command().map_err(failure)?.is_some();
                if !progress.settled(status, unanswered, now_ms())? {
                    return Ok(Outcome {
                        next: Some(Command::Apply {
                            revision,
                            key,
                            progress: Some(progress),
                        }),
                        save: None,
                    });
                }
                let mut stage = plan(recipe, status, s, &self.follow, &progress);
                if applies {
                    // Players change seats once everyone's app knows the host applied the lobby.
                    if !status.capabilities.whole_lobby || self.follow.would_move(recipe, s) {
                        stage.slots.clear();
                    }
                    if stage.settings.is_empty() && stage.slots.is_empty() {
                        return Ok(Outcome::save(json!({"change":"apply","lobby":lobby})));
                    }
                }
                if following && stage.settings.is_empty() && stage.slots.is_empty() {
                    return Ok(Outcome::default());
                }
                progress
                    .sent
                    .extend(stage.settings.iter().map(|p| p.parameter.clone()));
                progress
                    .sent
                    .extend(stage.slots.iter().map(|p| format!("slot.{}", p.slot)));
                next = Some(progress);
                stage.request(status)?
            }
        };
        let ticket = self
            .client
            .submit_for_selection(
                &auth,
                &selection.stream,
                selection.context,
                request,
                now_ms(),
            )
            .map_err(failure)?;
        Ok(Outcome {
            next: next.map(|mut progress| {
                progress.sequence = ticket.sequence();
                progress.sent_at = now_ms();
                Command::Apply {
                    revision: status.revision + 1,
                    key,
                    progress: Some(progress),
                }
            }),
            save: None,
        })
    }
}

/// Tells the match who this player is in Civ, so every app can place them without a linked account.
fn own_person(recipe: &Recipe, status: &BridgeStatus, s: &Snapshot) -> Option<Value> {
    recipe.civ.as_ref()?;
    let own = recipe
        .seats
        .iter()
        .find(|p| p.player_id == recipe.player_id)?;
    let slot = s
        .slots
        .iter()
        .find(|p| Some(i32::from(p.slot)) == s.local_player && occupied(p))?;
    let hash = person(recipe, slot.network_id.as_deref()?);
    let app = status.capabilities.move_seat;
    (slot.human == Some(true)
        && (own.person_hash.as_ref() != Some(&hash) || own.app != app || own.picked))
        .then(|| json!({"change":"person","playerId":own.player_id,"hash":hash,"app":app}))
}

fn pick(recipe: &Recipe, s: &Snapshot, slot: u8, seat: Option<u8>) -> Result<Value> {
    let at = seating(recipe, s);
    let id = s
        .slots
        .iter()
        .find(|p| p.slot == slot && occupied(p) && p.human == Some(true))
        .and_then(|p| p.network_id.as_deref())
        .ok_or_else(changed)?;
    let player = recipe
        .seats
        .iter()
        .find(|p| match seat {
            Some(seat) => p.lobby_slot == seat,
            None => p.picked && at.get(&p.lobby_slot) == Some(&slot),
        })
        .ok_or_else(changed)?;
    let hash = seat.map(|_| person(recipe, id));
    Ok(json!({"change":"person","playerId":player.player_id,"hash":hash}))
}

#[cfg(test)]
mod tests {
    use super::super::tests::status;
    use super::*;

    #[cfg(windows)]
    #[test]
    fn only_reuse_recording_for_the_same_match_and_player() {
        use super::super::tests::{context, lobby_recipe};
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("CivilizationVI.exe");
        std::fs::write(&executable, b"synthetic").unwrap();
        let mut game = Game::open(
            executable,
            "companion-synthetic",
            Some("account-a"),
            temp.path().join("state"),
        )
        .unwrap();
        let mut observed = status();
        observed.pairing=Some(serde_json::from_value(json!({"client":game.client_id,"session":"session-a","attempt":"attempt-a","context":observed.context})).unwrap());
        game.status = Some(observed);
        let mut capture = context();
        let recipe = lobby_recipe();
        assert!(game.recording_for_lobby(&recipe, Some(&capture)).is_some());
        capture.match_id = Some("match-b".into());
        assert!(game.recording_for_lobby(&recipe, Some(&capture)).is_none());
        capture = context();
        capture.player_id = "player-b".into();
        assert!(game.recording_for_lobby(&recipe, Some(&capture)).is_none());
    }
    fn answer(status: &mut BridgeStatus, sequence: u32, result: Value) {
        status.last_response = Some(
            serde_json::from_value(json!({
                "kind":"response","command_seq":sequence,"code":"executed","context":2,"phase":"lobby",
                "revision":status.revision,"result":result
            }))
            .unwrap(),
        );
    }

    #[test]
    fn the_next_step_waits_for_a_fresh_answer_to_the_last_one() {
        let mut status = status();
        answer(&mut status, 42, json!({"code":"applied","differences":[]}));
        let now = status.snapshot_at_ms;
        let sent = |sent_at| Progress {
            sequence: 42,
            sent_at,
            ..Default::default()
        };
        assert!(sent(now - 1500).settled(&status, false, now).unwrap());
        assert!(!sent(now - 500).settled(&status, false, now).unwrap());
        status.last_response.as_mut().unwrap().command_seq += 1;
        assert!(!sent(now - 1500).settled(&status, false, now).unwrap());
        assert_eq!(
            sent(now - CONFIRM_MS - 1)
                .settled(&status, false, now)
                .unwrap_err()
                .code,
            "bridge_pending"
        );
        answer(&mut status, 42, json!({"code":"applied","differences":[]}));
        // The first reading after the answer is enough, and whole lobbies already waited for it in the game.
        let mut progress = sent(now - 500);
        assert!(!progress.settled(&status, false, now).unwrap());
        status.snapshot_at_ms += 250;
        assert!(progress.settled(&status, false, now + 250).unwrap());
        status.capabilities.whole_lobby = true;
        assert!(sent(now - 500).settled(&status, false, now).unwrap());
        assert!(!sent(now + 500).settled(&status, false, now).unwrap());
        status.revision += 1;
        assert!(sent(now - 1500).settled(&status, false, now).is_err());
    }

    #[test]
    fn one_refused_seat_does_not_hold_back_the_others() {
        let mut status = status();
        answer(
            &mut status,
            42,
            json!({"code":"rejected","differences":[{"field":"slot.1","code":"identity_changed"}]}),
        );
        let mut progress = Progress {
            sequence: 42,
            sent_at: status.snapshot_at_ms - 1500,
            sent: vec!["slot.0".into(), "slot.1".into()],
            ..Default::default()
        };
        assert!(progress
            .settled(&status, false, status.snapshot_at_ms)
            .unwrap());
        assert!(progress.allows("slot.0"));
        assert!(!progress.allows("slot.1"));
        // The game may refuse a busy lobby a few times, but not forever.
        let mut now = status.snapshot_at_ms;
        for left in (0..REFUSALS).rev() {
            answer(
                &mut status,
                43,
                json!({"code":"rejected","differences":[{"field":"lobby","code":"changed"}]}),
            );
            progress.sequence = 43;
            assert_eq!(progress.settled(&status, false, now).is_ok(), left > 0);
            if left > 0 {
                assert!(!progress.settled(&status, false, now + 900).unwrap());
                now += 1000;
                assert!(progress.settled(&status, false, now).unwrap());
            }
        }
    }

    #[test]
    fn applying_a_shared_lobby_requires_both_hosts() {
        let mut recipe = super::super::tests::lobby_recipe();
        recipe.civ = Some(Order {
            version: 0,
            applied: false,
            lobby: None,
            host_id: recipe.player_id.clone(),
        });
        let mut s = super::super::tests::lobby_status(false).snapshot.unwrap();
        let cmd = Command::Apply {
            revision: 1,
            key: String::new(),
            progress: None,
        };
        assert_eq!(
            cmd.applies_lobby(&recipe, &s).unwrap_err().code,
            "bridge_not_editable"
        );
        s.host = true;
        assert!(cmd.applies_lobby(&recipe, &s).unwrap());
        recipe.host = false;
        assert!(!cmd.applies_lobby(&recipe, &s).unwrap());
    }

    #[test]
    fn a_whole_lobby_preset_restores_matching_settings_without_listing_them_as_changes() {
        let mut recipe = super::super::tests::lobby_recipe();
        recipe.settings = serde_json::from_value(json!([
            {"field":"preset","parameter":"MPH_PRESET","value":9,"display":"Preset"},
            {"field":"speed","parameter":"GameSpeeds","value":"GAMESPEED_ONLINE","display":"online"},
            {"field":"seaLevel","parameter":"SeaLevel","value":1,"display":"low"}
        ]))
        .unwrap();
        let mut status = solo_lobby();
        status.capabilities.whole_lobby = true;
        status
            .capabilities
            .apply_parameters
            .push("MPH_PRESET".into());
        let mut s = status.snapshot.clone().unwrap();
        s.definitions.push(serde_json::from_value(json!({"parameter":"MPH_PRESET","available":true,"writable":true,"values":[9],"truncated":false})).unwrap());
        let stage = plan(
            &recipe,
            &status,
            &s,
            &Follow::default(),
            &Progress::default(),
        );
        assert_eq!(stage.settings.len(), 2);
        assert_eq!(stage.settings[0].parameter, "MPH_PRESET");
        assert_eq!(stage.settings[1].parameter, "GameSpeeds");
        assert_eq!(stage.differences.len(), 2);
        assert_eq!(stage.differences[0]["field"], "preset");
        assert_eq!(stage.differences[1]["field"], "seaLevel");
        assert_eq!(stage.differences[1]["manual"], true);
    }

    #[test]
    fn compares_unknowns_and_stages_map_before_overrides_with_count_last() {
        let recipe:Recipe=serde_json::from_value(json!({
            "accountId":"account-a","sessionId":"session-a","playerId":"player-a","sessionVersion":1,
            "expiresAt":now_ms()+120000,"host":true,"ranked":false,"importId":"lobby-test","matchId":"match-a","seats":[],
            "settings":[
                {"field":"mapScript","parameter":"Map","value":"Seven_Seas.lua","display":"seven-seas"},
                {"field":"speed","parameter":"GameSpeeds","value":"GAMESPEED_ONLINE","display":"online"},
                {"field":"hutFrequencyMultiplier","parameter":"SailorGC_Frequency","value":125,"display":1.25},
                {"field":"barbarians","parameter":"NoBarbarians","value":true,"display":false},
                {"field":"cityStateCount","parameter":"CityStateCount","value":9,"display":9}
            ]
        })).unwrap();
        let mut status = status();
        status.capabilities.snapshot = "draft_v1".into();
        status.capabilities.apply_parameters.push("Map".into());
        let mut s = status.snapshot.clone().unwrap();
        s.definitions.push(serde_json::from_value(json!({"parameter":"Map","available":true,"writable":true,"values":["Pangaea.lua"],"truncated":true})).unwrap());
        let mut progress = Progress::default();
        let stage = plan(&recipe, &status, &s, &Follow::default(), &progress);
        assert_eq!(stage.differences.len(), 4);
        assert_eq!(stage.differences[1]["manual"], true);
        assert_eq!(stage.differences[1]["display"], 1.25);
        assert_eq!(stage.settings.len(), 1);
        assert_eq!(stage.settings[0].parameter, "Map");
        progress.sent.push("Map".into());
        assert_eq!(
            plan(&recipe, &status, &s, &Follow::default(), &progress)
                .settings
                .len(),
            1
        );
        progress.sent.push("Map".into());
        assert!(plan(&recipe, &status, &s, &Follow::default(), &progress)
            .settings
            .iter()
            .all(|p| p.parameter != "Map"));
        s.settings.push(bridge::ObservedSetting {
            parameter: "Map".into(),
            value: Some(Scalar::Text("Seven_Seas.lua".into())),
        });
        let next = plan(&recipe, &status, &s, &Follow::default(), &progress);
        assert_eq!(next.settings.len(), 2);
        assert_eq!(next.settings[0].parameter, "NoBarbarians");
        assert_eq!(next.settings[1].parameter, "CityStateCount");
    }

    /// A lobby where a preset resets values and the game accepts 32 settings at a time.
    #[test]
    fn one_apply_writes_everything_in_steps_then_the_seats() {
        let parameters = bridge::setting_names();
        let targets = parameters
            .iter()
            .map(|p| json!({"field":"speed","parameter":p,"value":7,"display":7}))
            .collect::<Vec<_>>();
        let mut recipe: Recipe = serde_json::from_value(json!({
            "accountId":"account-a","sessionId":"session-a","playerId":"player-a","sessionVersion":1,
            "expiresAt":now_ms()+120000,"host":true,"ranked":true,"importId":"lobby-test","matchId":"match-a",
            "settings":targets,
            "seats":[
                {"playerId":"player-a","leaderType":"LEADER_TRAJAN","lobbySlot":0,"draftSeat":0,"team":0},
                {"playerId":"player-b","leaderType":"LEADER_GILGAMESH","lobbySlot":1,"draftSeat":1,"team":1}]
        }))
        .unwrap();
        recipe.settings.sort_by_key(|t| {
            let first = ["Ruleset", "MPH_PRESET", "Map", "MapSize"];
            let parameter = t.parameter.as_deref().unwrap();
            first.iter().position(|p| *p == parameter).unwrap_or(9)
        });
        let mut status = solo_lobby();
        status.capabilities.apply_parameters = parameters.iter().map(|p| p.to_string()).collect();
        status.capabilities.move_seat = true;
        let mut s = status.snapshot.clone().unwrap();
        s.settings.clear();
        s.definitions = parameters
            .iter()
            .map(|p| {
                serde_json::from_value(json!({"parameter":p,"available":true,"writable":true,"values":[],"truncated":false})).unwrap()
            })
            .collect();
        let mut progress = Progress::default();
        let mut steps = vec![];
        loop {
            let stage = plan(&recipe, &status, &s, &Follow::default(), &progress);
            if stage.settings.is_empty() && stage.slots.is_empty() {
                assert!(stage.differences.is_empty());
                assert!(stage.seats.iter().all(|p| p["status"] == "matched"));
                break;
            }
            assert!(stage.settings.len() <= 32);
            assert!(stage.settings.is_empty() || stage.slots.is_empty());
            steps.push((stage.settings.len(), stage.slots.len()));
            let Ok(BridgeRequest::Apply(request)) = stage.request(&status) else {
                panic!()
            };
            for setting in request.settings {
                progress.sent.push(setting.parameter.clone());
                if setting.parameter == "MPH_PRESET" {
                    s.settings.retain(|p| p.parameter != "GameSpeeds");
                }
                s.settings.retain(|p| p.parameter != setting.parameter);
                s.settings.push(bridge::ObservedSetting {
                    parameter: setting.parameter,
                    value: Some(setting.value),
                });
            }
            for patch in request.slots {
                progress.sent.push(format!("slot.{}", patch.slot));
                let slot = s.slots.iter_mut().find(|p| p.slot == patch.slot).unwrap();
                slot.team = patch.team.map(i32::from).or(slot.team);
                slot.leader = patch.leader.or(slot.leader.take());
            }
        }
        assert_eq!(steps[..4], [(1, 0); 4]);
        assert_eq!(steps[4..], [(32, 0), (parameters.len() - 36, 0), (0, 2)]);
    }

    #[test]
    fn values_the_game_could_not_set_are_not_sent_again() {
        let mut status = solo_lobby();
        status.capabilities.whole_lobby = true;
        answer(
            &mut status,
            42,
            json!({"code":"partial","differences":[{"field":"MapSize","code":"mismatch"},{"field":"slot.3","code":"seat_missing"}]}),
        );
        let mut progress = Progress {
            sequence: 42,
            sent_at: status.snapshot_at_ms,
            ..Default::default()
        };
        let now = status.snapshot_at_ms;
        assert!(progress.settled(&status, false, now).unwrap());
        assert!(!progress.allows("MapSize") && !progress.allows("slot.3"));
        assert!(progress.allows("CityStateCount") && progress.allows("slot.1"));
    }

    /// The lobby from the first live test: the host without a leader and one AI.
    fn solo_lobby() -> BridgeStatus {
        let mut status = super::super::tests::lobby_status(true);
        let s = status.snapshot.as_mut().unwrap();
        s.local_player = Some(0);
        s.slots = serde_json::from_value(json!([
            {"slot":0,"network_id":"76561190000000001","human":true,"connected":true,"status":3,"ready":false,"team":-1,"leader":null},
            {"slot":1,"network_id":null,"human":false,"connected":false,"status":1,"ready":false,"team":-1,"leader":null}
        ]))
        .unwrap();
        status
    }

    #[test]
    fn a_host_without_a_linked_account_and_an_ai_get_their_leaders_and_teams() {
        let status = solo_lobby();
        let s = status.snapshot.as_ref().unwrap();
        for (own, ranked) in [
            (None, false),
            (None, true),
            (Some("76561190000000001"), true),
        ] {
            let recipe: Recipe = serde_json::from_value(json!({
                "accountId":"account-a","sessionId":"session-a","playerId":"player-a","sessionVersion":1,
                "expiresAt":now_ms()+120000,"host":true,"ranked":ranked,"importId":"lobby-test","matchId":"match-a","settings":[],
                "seats":[
                    {"playerId":"player-a","leaderType":"LEADER_TRAJAN","lobbySlot":0,"draftSeat":0,"team":0,
                     "steamHash":own.map(|id| hash(format!("session-a:{id}").as_bytes()))},
                    {"playerId":"player-b","leaderType":"LEADER_GILGAMESH","lobbySlot":1,"draftSeat":1,"team":1}]
            }))
            .unwrap();
            let stage = plan(
                &recipe,
                &status,
                s,
                &Default::default(),
                &Default::default(),
            );
            let BridgeRequest::Apply(request) = stage.request(&status).unwrap() else {
                panic!()
            };
            assert_eq!(
                request.slots,
                vec![
                    SlotPatch {
                        slot: 0,
                        network_id: Some("76561190000000001".into()),
                        team: Some(0),
                        leader: Some("LEADER_TRAJAN".into())
                    },
                    SlotPatch {
                        slot: 1,
                        network_id: None,
                        team: Some(1),
                        leader: Some("LEADER_GILGAMESH".into())
                    },
                ]
            );
        }
    }

    #[test]
    fn unknown_people_are_matched_only_when_there_is_one_answer() {
        let mut status = solo_lobby();
        let seat = |n: u8| json!({"playerId":format!("player-{n}"),"leaderType":"LEADER_TRAJAN","lobbySlot":n,"draftSeat":n,"team":null});
        let recipe = |n: u8| -> Recipe {
            serde_json::from_value(json!({
                "accountId":"account-a","sessionId":"session-a","playerId":"player-0","sessionVersion":1,
                "expiresAt":now_ms()+120000,"host":true,"ranked":true,"importId":"lobby-test","matchId":"match-a","settings":[],
                "seats":(0..n).map(seat).collect::<Vec<_>>()
            }))
            .unwrap()
        };
        let person = |n: u8| -> Slot {
            serde_json::from_value(json!({"slot":n,"network_id":format!("person-{n}"),"human":true,"connected":true,"status":3,"ready":false,"team":-1,"leader":"LEADER_RANDOM"})).unwrap()
        };
        let s = status.snapshot.as_mut().unwrap();
        s.slots[1] = person(1);
        let stage = plan(
            &recipe(2),
            &status.clone(),
            &status.snapshot.clone().unwrap(),
            &Default::default(),
            &Default::default(),
        );
        assert_eq!(stage.seats[1]["slot"], 1);
        assert_eq!(stage.seats[1]["status"], "waiting");
        assert_eq!(stage.slots.len(), 1);
        status.snapshot.as_mut().unwrap().slots.push(person(2));
        let s = status.snapshot.clone().unwrap();
        let mut recipe = recipe(3);
        for n in 1..3 {
            let stage = plan(
                &recipe,
                &status,
                &s,
                &Default::default(),
                &Default::default(),
            );
            assert_eq!(stage.seats[n]["status"], "missing");
        }
        assert!(pick(&recipe, &s, 0, None).is_err());
        assert!(pick(&recipe, &s, 3, Some(1)).is_err());
        // Naming one of them leaves one answer for the other.
        let change = pick(&recipe, &s, 2, Some(1)).unwrap();
        assert_eq!(change["playerId"], "player-1");
        recipe.seats[1].person_hash = change["hash"].as_str().map(str::to_owned);
        recipe.seats[1].picked = true;
        let stage = plan(
            &recipe,
            &status,
            &s,
            &Default::default(),
            &Default::default(),
        );
        assert_eq!(stage.seats[1]["slot"], 2);
        assert_eq!(stage.seats[2]["slot"], 1);
        let change = pick(&recipe, &s, 2, None).unwrap();
        assert_eq!(
            change,
            json!({"change":"person","playerId":"player-1","hash":null})
        );
    }

    #[test]
    fn a_player_tells_the_match_who_they_are_only_when_it_is_new() {
        let status = solo_lobby();
        let s = status.snapshot.as_ref().unwrap();
        let mut recipe = super::super::tests::lobby_recipe();
        recipe.seats[0].steam_hash = None;
        assert!(own_person(&recipe, &status, s).is_none());
        recipe.civ = Some(Order {
            version: 0,
            applied: false,
            lobby: None,
            host_id: "player-a".into(),
        });
        let change = own_person(&recipe, &status, s).unwrap();
        assert_eq!(change["playerId"], "player-a");
        assert!(!change.to_string().contains("7656119"));
        recipe.seats[0].person_hash = change["hash"].as_str().map(str::to_owned);
        assert!(own_person(&recipe, &status, s).is_none());
    }
}
