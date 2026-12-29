use super::lobby::{patch, seating, Recipe};
use super::*;
use bridge::{Slot, SlotPatch, Snapshot};
use std::collections::{BTreeMap, BTreeSet};

const ASK_AGAIN_MS: u64 = 8_000;
const STUCK_MS: u64 = 25_000;
const ANSWER_MS: u64 = 35_000;
const TRIES: u8 = 3;
const REFUSALS: u8 = 8;
const RANDOM: &str = "LEADER_RANDOM";

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Move {
    pub to: u8,
    /// The seat whose player has to swap too, when Civ can't move this one alone.
    pub with: Option<u8>,
    /// False while the other player has to act in Civ themselves.
    pub active: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Step {
    Move {
        from: u8,
        to: u8,
        network_id: String,
    },
    Slots(Vec<SlotPatch>),
}

struct Sent {
    sequence: u32,
    at: u64,
    step: Step,
}

/// Brings the Civ seats into the saved order after the host applied the lobby. Every player's app works out
/// the same plan, and only moves its own player. Seats that were right once are done, so later changes in Civ stay.
#[derive(Default)]
pub(super) struct Follow {
    key: Option<(String, u64, String, u32)>,
    sent: Option<Sent>,
    after: u64,
    asked: BTreeMap<(u8, u8), u8>,
    asked_at: u64,
    writes: BTreeMap<String, u8>,
    refused: u8,
    duplicate: bool,
    since: BTreeMap<u8, (u8, u8, u64)>,
    stuck: BTreeMap<u8, u8>,
    /// Seats that had the right leader and team, by where and who they were.
    dressed: BTreeMap<u8, (u8, Option<String>)>,
    done: BTreeMap<u8, Option<String>>,
}

fn held(slot: &Slot) -> bool {
    slot.human == Some(true) && slot.network_id.is_some()
}

fn write_key(patch: &SlotPatch) -> String {
    json!([patch.slot, patch.leader, patch.team]).to_string()
}

fn anyone_ready(s: &Snapshot) -> bool {
    s.slots.iter().any(|p| held(p) && p.ready == Some(true))
}

impl Follow {
    /// This step's moves by seat. Each swap puts at least one player in their place and moves nobody out of it.
    pub(super) fn round(&self, recipe: &Recipe, s: &Snapshot) -> BTreeMap<u8, Move> {
        let mut round = BTreeMap::new();
        if !recipe.civ.as_ref().is_some_and(|civ| civ.applied) || anyone_ready(s) {
            return round;
        }
        let at = seating(recipe, s);
        let seat_at = |slot: u8| at.iter().find(|p| *p.1 == slot).map(|p| *p.0);
        let human = |slot: u8| s.slots.iter().any(|p| p.slot == slot && held(p));
        let mut people = recipe
            .seats
            .iter()
            .filter_map(|p| {
                let slot = *at.get(&p.lobby_slot)?;
                let done = s
                    .slots
                    .iter()
                    .any(|seat| seat.slot == slot && self.done(p.lobby_slot, seat));
                let moves = p.app && !done && self.stuck.get(&p.lobby_slot) != Some(&slot);
                human(slot).then(|| (p.place(), p.lobby_slot, slot, moves))
            })
            .collect::<Vec<_>>();
        people.sort_unstable();
        let moves = |seat: u8| people.iter().any(|p| p.1 == seat && p.3);
        for &(place, seat, slot, can) in &people {
            if !can || place == slot || round.contains_key(&seat) {
                continue;
            }
            let other = seat_at(place);
            if !human(place) {
                round.insert(
                    seat,
                    Move {
                        to: place,
                        with: None,
                        active: true,
                    },
                );
            } else if let Some(other) = other.filter(|p| moves(*p) && !round.contains_key(p)) {
                round.insert(
                    seat,
                    Move {
                        to: place,
                        with: Some(other),
                        active: true,
                    },
                );
                round.insert(
                    other,
                    Move {
                        to: slot,
                        with: Some(seat),
                        active: true,
                    },
                );
            }
        }
        for &(place, seat, slot, can) in &people {
            let other = seat_at(place);
            if can && place != slot && !round.contains_key(&seat) && !other.is_some_and(moves) {
                round.insert(
                    seat,
                    Move {
                        to: place,
                        with: other,
                        active: false,
                    },
                );
            }
        }
        round
    }

    /// Whether anyone has to change seats once the host applies the lobby.
    pub(super) fn would_move(&self, recipe: &Recipe, s: &Snapshot) -> bool {
        let mut applied = recipe.clone();
        if let Some(civ) = &mut applied.civ {
            civ.applied = true;
        }
        Self::default()
            .round(&applied, s)
            .values()
            .any(|p| p.active)
    }

    fn done(&self, seat: u8, slot: &Slot) -> bool {
        self.done.get(&seat) == Some(&slot.network_id)
    }

    fn settled(&self, seat: u8, slot: &Slot) -> bool {
        self.done(seat, slot)
            || self
                .dressed
                .get(&seat)
                .is_some_and(|(at, who)| *at == slot.slot && *who == slot.network_id)
    }

    fn remember(&mut self, recipe: &Recipe, s: &Snapshot, at: &BTreeMap<u8, u8>) {
        self.done.retain(|seat, _| at.contains_key(seat));
        self.dressed.retain(|seat, _| at.contains_key(seat));
        if !recipe.civ.as_ref().is_some_and(|civ| civ.applied) {
            return;
        }
        for seat in &recipe.seats {
            let slot = at
                .get(&seat.lobby_slot)
                .and_then(|id| s.slots.iter().find(|p| p.slot == *id));
            let Some(slot) = slot.filter(|p| {
                (seat.leader_type.is_none() || p.leader == seat.leader_type)
                    && p.team == Some(i32::from(seat.team.unwrap_or(-1)))
            }) else {
                continue;
            };
            let who = slot.network_id.clone();
            self.dressed
                .insert(seat.lobby_slot, (slot.slot, who.clone()));
            if slot.slot == seat.place() && slot.moving_to.is_none_or(|to| to == slot.slot) {
                self.done.insert(seat.lobby_slot, who);
            }
        }
    }

    pub(super) fn waiting(&self) -> bool {
        self.sent.is_some()
    }

    pub(super) fn busy(&self, recipe: &Recipe, s: &Snapshot) -> bool {
        self.sent.is_some() || self.round(recipe, s).values().any(|p| p.active)
    }

    pub(super) fn observe(
        &mut self,
        recipe: &Recipe,
        status: &BridgeStatus,
        s: &Snapshot,
        now: u64,
    ) {
        let Some(civ) = &recipe.civ else { return };
        let key = Some((
            recipe.match_id.clone(),
            civ.version,
            status.stream.clone(),
            status.context,
        ));
        if self.key != key {
            *self = Self {
                key,
                ..Default::default()
            };
        }
        self.answer(status, now);
        let at = seating(recipe, s);
        self.remember(recipe, s, &at);
        self.stuck.retain(|seat, slot| at.get(seat) == Some(slot));
        let round = self.round(recipe, s);
        self.since
            .retain(|seat, _| round.get(seat).is_some_and(|p| p.active));
        let mut late = Vec::new();
        for (seat, step) in round.iter().filter(|p| p.1.active) {
            let slot = at[seat];
            let since = self.since.entry(*seat).or_insert((slot, step.to, now));
            if (since.0, since.1) != (slot, step.to) {
                *since = (slot, step.to, now);
            } else if now.saturating_sub(since.2) > STUCK_MS {
                let asking = s
                    .slots
                    .iter()
                    .any(|p| p.slot == slot && p.moving_to == Some(step.to));
                late.push((*seat, slot, asking, step.with));
            }
        }
        // Someone who keeps asking is only waiting for the other player.
        for (seat, slot, asking, with) in &late {
            let blames = with.is_some_and(|other| late.iter().any(|p| p.0 == other && !p.2));
            if !(*asking && blames) {
                self.stuck.insert(*seat, *slot);
            }
        }
    }

    fn answer(&mut self, status: &BridgeStatus, now: u64) {
        let Some(sent) = &self.sent else { return };
        let answer = status
            .last_response
            .as_ref()
            .filter(|r| r.command_seq == sent.sequence && status.pending_command_seq.is_none());
        let Some(answer) = answer else {
            if now.saturating_sub(sent.at) > ANSWER_MS {
                self.refused += 1;
                self.sent = None;
            }
            return;
        };
        let sent = self.sent.take().unwrap();
        self.after = sent.at.saturating_add(1000);
        let Some(ResponseResult::Applied(result)) = &answer.result else {
            self.refused += 1;
            self.refund(&sent.step);
            return;
        };
        if result.code != bridge::ApplyCode::Rejected {
            self.refused = 0;
            self.after = sent.at;
            return;
        }
        self.refused += 1;
        let mut named = BTreeSet::new();
        for difference in &result.differences {
            if difference.code.starts_with("duplicate_") {
                self.duplicate = true;
            } else if difference.field.starts_with("slot.") {
                named.insert(difference.field.clone());
            }
        }
        self.refund(&sent.step);
        if let Step::Slots(slots) = &sent.step {
            for patch in slots {
                if named.contains(&format!("slot.{}", patch.slot)) {
                    self.writes.insert(write_key(patch), TRIES);
                }
            }
        }
    }

    /// The game rejects a whole write together, so a refused one does not use up the tries of each seat.
    fn refund(&mut self, step: &Step) {
        if let Step::Slots(slots) = step {
            for patch in slots {
                if let Some(count) = self.writes.get_mut(&write_key(patch)) {
                    *count = count.saturating_sub(1);
                }
            }
        }
    }

    pub(super) fn step(
        &self,
        recipe: &Recipe,
        status: &BridgeStatus,
        s: &Snapshot,
        now: u64,
    ) -> Option<Step> {
        if self.sent.is_some()
            || self.refused >= REFUSALS
            || !recipe.civ.as_ref().is_some_and(|civ| civ.applied)
            || status.pending_command_seq.is_some()
            || status.snapshot_at_ms < self.after
            || now.saturating_sub(status.snapshot_at_ms) > bridge::EDITABLE_MS
        {
            return None;
        }
        let at = seating(recipe, s);
        let round = self.round(recipe, s);
        let own = recipe
            .seats
            .iter()
            .find(|p| p.player_id == recipe.player_id)?;
        let local = s
            .slots
            .iter()
            .find(|p| Some(i32::from(p.slot)) == s.local_player && held(p))
            .filter(|p| at.get(&own.lobby_slot) == Some(&p.slot) && p.ready == Some(false))
            .filter(|p| !self.done(own.lobby_slot, p));
        let mut writes = Vec::new();
        if let Some(local) = local {
            let plan = round.get(&own.lobby_slot);
            let asking = local.moving_to.filter(|to| *to != local.slot);
            let wanted = match plan {
                Some(plan) => Some(plan.to).filter(|to| asking != Some(*to)),
                None => asking.filter(|to| *to != own.place()).map(|_| local.slot),
            };
            let open = status.capabilities.move_seat && !anyone_ready(s);
            let asked = |to: u8| self.asked.get(&(local.slot, to)).copied().unwrap_or(0);
            if let Some(to) = wanted.filter(|to| open && asked(*to) < TRIES) {
                return (now.saturating_sub(self.asked_at) >= ASK_AGAIN_MS || asked(to) == 0).then(
                    || Step::Move {
                        from: local.slot,
                        to,
                        network_id: local.network_id.clone().unwrap(),
                    },
                );
            }
            let settled =
                plan.is_none_or(|p| !p.active || (wanted.is_some() && asked(p.to) >= TRIES));
            if settled
                && !self.settled(own.lobby_slot, local)
                && (s.host || status.capabilities.own_slot)
            {
                let write = patch(status, s, own, local).and_then(|p| self.around_duplicate(s, p));
                writes.extend(write.filter(|p| self.may_write(p)));
            }
        }
        if !s.host {
            return (!writes.is_empty()).then_some(Step::Slots(writes));
        }
        if round.values().any(|p| p.active) {
            return None;
        }
        let computers = recipe
            .seats
            .iter()
            .filter(|_| recipe.host)
            .filter_map(|seat| {
                let slot = at.get(&seat.lobby_slot)?;
                let slot = s
                    .slots
                    .iter()
                    .find(|p| p.slot == *slot && p.human == Some(false))
                    .filter(|p| !self.settled(seat.lobby_slot, p))?;
                patch(status, s, seat, slot)
                    .filter(|p| slot.ready == Some(false) && self.may_write(p))
            });
        writes.extend(computers);
        writes.truncate(16);
        (!writes.is_empty()).then_some(Step::Slots(writes))
    }

    fn may_write(&self, patch: &SlotPatch) -> bool {
        self.writes.get(&write_key(patch)).copied().unwrap_or(0) < TRIES
    }

    /// After a swap both players still hold each other's leader. When the game allows every leader only once,
    /// the player in the first seat lets go of theirs so that both can change.
    fn around_duplicate(&self, s: &Snapshot, mut patch: SlotPatch) -> Option<SlotPatch> {
        let holder = s
            .slots
            .iter()
            .filter(|_| self.duplicate && patch.leader.is_some())
            .find(|p| p.slot != patch.slot && p.leader == patch.leader);
        let Some(holder) = holder else {
            return Some(patch);
        };
        let current = s.slots.iter().find(|p| p.slot == patch.slot)?;
        if patch.slot > holder.slot || current.leader.as_deref() == Some(RANDOM) {
            return None;
        }
        patch.leader = Some(RANDOM.into());
        Some(patch)
    }

    pub(super) fn sent(&mut self, step: Step, sequence: u32, now: u64) {
        match &step {
            Step::Move { from, to, .. } => {
                *self.asked.entry((*from, *to)).or_default() += 1;
                self.asked_at = now;
            }
            Step::Slots(slots) => {
                for patch in slots {
                    *self.writes.entry(write_key(patch)).or_default() += 1;
                }
            }
        }
        self.sent = Some(Sent {
            sequence,
            at: now,
            step,
        });
    }

    pub(super) fn failed(&mut self) {
        self.refused += 1;
    }
}

#[cfg(test)]
#[path = "seats_tests.rs"]
mod tests;
