use super::*;

const NOW: u64 = 1_900_000_000_000;

#[derive(Clone, Default)]
struct Chair {
    person: Option<usize>,
    computer: bool,
    leader: Option<String>,
    team: i32,
    moving_to: Option<u8>,
    ready: bool,
}

/// Civ's rule: an open or computer seat is free to take, a player's seat needs both to ask.
struct Civ {
    chairs: Vec<Chair>,
    unique_leaders: bool,
    moves: usize,
    writes: usize,
}

impl Civ {
    fn new(people: &[u8], size: u8) -> Self {
        let mut chairs = vec![Chair::default(); size.into()];
        for chair in &mut chairs {
            chair.team = -1;
            chair.leader = Some(RANDOM.into());
        }
        for (person, slot) in people.iter().enumerate() {
            chairs[usize::from(*slot)].person = Some(person);
        }
        Self {
            chairs,
            unique_leaders: false,
            moves: 0,
            writes: 0,
        }
    }
    fn slot_of(&self, person: usize) -> u8 {
        self.chairs
            .iter()
            .position(|p| p.person == Some(person))
            .unwrap() as u8
    }
    fn run(&mut self, step: &Step) -> Value {
        match step {
            Step::Move {
                from,
                to,
                network_id,
            } => {
                let (from, to) = (usize::from(*from), usize::from(*to));
                let person = self.chairs[from].person.map(id);
                if person.as_ref() != Some(network_id) {
                    return json!({"code":"rejected","differences":[{"field":"lobby","code":"identity_changed"}]});
                }
                self.moves += 1;
                self.chairs[from].moving_to = (from != to).then_some(to as u8);
                let free = self.chairs[to].person.is_none();
                if from != to && (free || self.chairs[to].moving_to == Some(from as u8)) {
                    let person = self.chairs[from].person.take();
                    self.chairs[from].person =
                        std::mem::replace(&mut self.chairs[to].person, person);
                    self.chairs[to].computer = false;
                    self.chairs[from].moving_to = None;
                    self.chairs[to].moving_to = None;
                }
            }
            Step::Slots(slots) => {
                for patch in slots {
                    let slot = usize::from(patch.slot);
                    if self.chairs[slot].person.map(id) != patch.network_id {
                        return json!({"code":"rejected","differences":[{"field":format!("slot.{slot}"),"code":"identity_changed"}]});
                    }
                    let taken = self.chairs.iter().enumerate().any(|(n, p)| {
                        n != slot && (p.person.is_some() || p.computer) && p.leader == patch.leader
                    });
                    if self.unique_leaders && patch.leader.is_some() && taken {
                        return json!({"code":"rejected","differences":[{"field":format!("slot.{slot}"),"code":"duplicate_leader"}]});
                    }
                }
                for patch in slots {
                    self.writes += 1;
                    let chair = &mut self.chairs[usize::from(patch.slot)];
                    chair.team = patch.team.map_or(chair.team, i32::from);
                    chair.leader = patch.leader.clone().or(chair.leader.take());
                }
            }
        }
        json!({"code":"applied","differences":[]})
    }
    fn status(&self, person: usize, now: u64) -> BridgeStatus {
        let mut status = super::super::tests::lobby_status(person == 0);
        status.capabilities.move_seat = true;
        status.snapshot_at_ms = now;
        let s = status.snapshot.as_mut().unwrap();
        s.local_player = Some(self.slot_of(person).into());
        s.slots = self
            .chairs
            .iter()
            .enumerate()
            .map(|(slot, p)| {
                let status = if p.person.is_some() {
                    3
                } else {
                    i32::from(p.computer)
                };
                serde_json::from_value(json!({
                    "slot":slot,"network_id":p.person.map(id),"human":p.person.is_some(),
                    "connected":p.person.is_some(),"status":status,"ready":p.ready,
                    "team":p.team,"leader":p.leader,"moving_to":p.moving_to
                }))
                .unwrap()
            })
            .collect();
        status
    }
}

fn id(person: usize) -> String {
    format!("{}", 76_561_190_000_000_001_u64 + person as u64)
}

fn leader(person: usize) -> String {
    format!("LEADER_SYNTHETIC_{person}")
}

fn recipe(person: usize, order: &[u8], apps: &[bool], version: u64) -> Recipe {
    let seats = order
        .iter()
        .enumerate()
        .map(|(n, place)| {
            json!({"playerId":format!("player-{n}"),"displayName":format!("Player {n}"),"lobbySlot":n,"draftSeat":n,
            "team":n * 2 / order.len(),"leaderType":leader(n),"civSlot":place,"app":apps[n],
            "steamHash":hash(format!("session-a:{}", id(n)).as_bytes())})
        })
        .collect::<Vec<_>>();
    serde_json::from_value(json!({
        "accountId":"account","sessionId":"session-a","playerId":format!("player-{person}"),"sessionVersion":1,
        "expiresAt":NOW * 2,"host":person == 0,"importId":"lobby-test","matchId":"match-a","settings":[],"seats":seats,
        "civLobby":{"version":version,"applied":true,"hostId":"player-0"}
    }))
    .unwrap()
}

struct Random(u64);
impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % n
    }
    fn places(&mut self, n: u8) -> Vec<u8> {
        let mut places = (0..n).collect::<Vec<_>>();
        for i in (1..places.len()).rev() {
            places.swap(i, self.below(i + 1));
        }
        places
    }
}

struct Match {
    civ: Civ,
    order: Vec<u8>,
    version: u64,
    /// Who has the app, and whether it still runs.
    apps: Vec<bool>,
    running: Vec<bool>,
    follow: Vec<Follow>,
    answers: Vec<Option<(u32, Value)>>,
    sequence: u32,
    now: u64,
}

impl Match {
    fn new(civ: Civ, apps: &[bool]) -> Self {
        let n = apps.len();
        Self {
            civ,
            order: (0..n as u8).collect(),
            version: 1,
            apps: apps.to_vec(),
            running: apps.to_vec(),
            follow: (0..n).map(|_| Follow::default()).collect(),
            answers: vec![None; n],
            sequence: 0,
            now: NOW,
        }
    }
    /// Every app reads the lobby at a slightly different moment and acts on what it saw.
    fn play(&mut self, ticks: usize, random: &mut Random) {
        for _ in 0..ticks {
            self.now += 2_000;
            let seen = (0..self.apps.len())
                .map(|person| self.running[person].then(|| self.civ.status(person, self.now)))
                .collect::<Vec<_>>();
            for person in random
                .places(self.apps.len() as u8)
                .into_iter()
                .map(usize::from)
            {
                let Some(mut status) = seen[person].clone() else {
                    continue;
                };
                if random.below(3) == 0 {
                    status = self.civ.status(person, self.now);
                }
                if let Some((sequence, result)) = &self.answers[person] {
                    status.last_response = Some(
                        serde_json::from_value(json!({"kind":"response","command_seq":sequence,"code":"executed",
                            "context":status.context,"phase":"lobby","revision":status.revision,"result":result}))
                        .unwrap(),
                    );
                }
                let recipe = recipe(person, &self.order, &self.apps, self.version);
                let s = status.snapshot.clone().unwrap();
                let follow = &mut self.follow[person];
                follow.observe(&recipe, &status, &s, self.now);
                if let Some(step) = follow.step(&recipe, &status, &s, self.now) {
                    self.sequence += 1;
                    self.answers[person] = Some((self.sequence, self.civ.run(&step)));
                    follow.sent(step, self.sequence, self.now);
                }
            }
        }
    }
    fn placed(&self, person: usize) -> bool {
        self.civ.slot_of(person) == self.order[person]
    }
    fn dressed(&self, person: usize) -> bool {
        let chair = &self.civ.chairs[usize::from(self.civ.slot_of(person))];
        chair.leader == Some(leader(person)) && chair.team == (person * 2 / self.apps.len()) as i32
    }
    fn settled(&mut self, random: &mut Random) {
        let before = (self.civ.moves, self.civ.writes);
        self.play(30, random);
        assert_eq!(
            (self.civ.moves, self.civ.writes),
            before,
            "nothing keeps changing"
        );
    }
}

#[test]
fn eight_players_in_any_order_reach_their_seats_leaders_and_teams() {
    let mut slowest = 0;
    for seed in 0..24 {
        let mut random = Random(seed);
        let mut game = Match::new(Civ::new(&random.places(8), 8), &[true; 8]);
        game.civ.unique_leaders = seed % 2 == 0;
        let mut ticks = 0;
        while !(0..8).all(|p| game.placed(p) && game.dressed(p)) {
            game.play(1, &mut random);
            ticks += 1;
            assert!(ticks < 120, "seed {seed}");
        }
        slowest = slowest.max(ticks);
        game.settled(&mut random);

        // A later swap in the app moves two players and leaves the rest alone.
        let (a, b) = (random.below(8), random.below(7));
        let b = if b == a { 7 } else { b };
        game.order.swap(a, b);
        game.version += 1;
        let moves = game.civ.moves;
        game.play(60, &mut random);
        assert!(
            (0..8).all(|p| game.placed(p) && game.dressed(p)),
            "seed {seed}"
        );
        assert!(game.civ.moves - moves <= 4, "seed {seed}");
    }
    assert!(slowest <= 60, "{slowest} readings");
}

#[test]
fn players_without_the_app_never_hold_up_the_others() {
    for seed in 0..24 {
        let mut random = Random(seed);
        let apps = (0..8)
            .map(|p| p == 0 || random.below(3) > 0)
            .collect::<Vec<_>>();
        let mut game = Match::new(Civ::new(&random.places(8), 8), &apps);
        // One of the apps stops answering, which nobody is told.
        if seed % 3 == 0 {
            game.running[7] = false;
        }
        game.play(150, &mut random);
        for person in (0..8).filter(|p| game.running[*p]) {
            assert!(game.dressed(person), "seed {seed}");
            let holder = game.civ.chairs[usize::from(game.order[person])]
                .person
                .unwrap();
            assert!(game.placed(person) || !game.running[holder], "seed {seed}");
        }
        game.settled(&mut random);
    }
}

#[test]
fn a_player_without_the_app_can_still_swap_in_civ() {
    let mut random = Random(4);
    let mut game = Match::new(Civ::new(&[1, 0], 2), &[true, false]);
    game.play(10, &mut random);
    assert_eq!(game.civ.chairs[1].moving_to, Some(0));
    let status = game.civ.status(0, game.now);
    let round = game.follow[0].round(
        &recipe(0, &game.order, &game.apps, 1),
        status.snapshot.as_ref().unwrap(),
    );
    assert_eq!(
        round[&0],
        Move {
            to: 0,
            with: Some(1),
            active: false
        }
    );
    assert_eq!(round.len(), 1);
    game.civ.run(&Step::Move {
        from: 0,
        to: 1,
        network_id: id(1),
    });
    game.play(20, &mut random);
    assert!(game.placed(0) && game.placed(1) && game.dressed(0));
}

#[test]
fn nobody_moves_while_someone_is_ready_or_before_the_host_applies() {
    let mut random = Random(9);
    let mut game = Match::new(Civ::new(&[2, 0, 1], 3), &[true; 3]);
    game.civ.chairs[1].ready = true;
    game.play(60, &mut random);
    assert_eq!(game.civ.moves, 0);
    game.civ.chairs[1].ready = false;
    game.play(40, &mut random);
    assert!((0..3).all(|p| game.placed(p) && game.dressed(p)));

    let mut waiting = recipe(0, &[0, 1], &[true; 2], 1);
    waiting.civ.as_mut().unwrap().applied = false;
    let status = Civ::new(&[1, 0], 2).status(0, NOW);
    let s = status.snapshot.as_ref().unwrap();
    assert!(Follow::default().round(&waiting, s).is_empty());
    assert_eq!(Follow::default().step(&waiting, &status, s, NOW), None);
}

#[test]
fn computers_take_the_places_that_are_left() {
    let mut random = Random(2);
    let mut civ = Civ::new(&[1, 2], 4);
    civ.chairs[0].computer = true;
    civ.chairs[3].computer = true;
    let mut game = Match::new(civ, &[true, true, false, false]);
    game.play(60, &mut random);
    assert!(game.placed(0) && game.placed(1) && game.dressed(0) && game.dressed(1));
    assert_eq!(game.civ.chairs[3].leader, Some(leader(3)));
    assert_eq!(game.civ.chairs[3].team, 1);
    game.settled(&mut random);
}

#[test]
fn the_host_writes_every_leader_and_team_together_once_nobody_has_to_move() {
    let mut civ = Civ::new(&[1, 0], 4);
    civ.chairs[2].computer = true;
    civ.chairs[3].computer = true;
    let recipe = |applied| {
        let mut recipe = recipe(0, &[0, 1, 2, 3], &[true, true, false, false], 1);
        recipe.civ.as_mut().unwrap().applied = applied;
        recipe
    };
    let step = |civ: &Civ| {
        let status = civ.status(0, NOW);
        let s = status.snapshot.as_ref().unwrap();
        (
            Follow::default().would_move(&recipe(false), s),
            Follow::default().step(&recipe(true), &status, s, NOW),
        )
    };
    let (moves, first) = step(&civ);
    assert!(moves && matches!(first, Some(Step::Move { .. })));
    civ.chairs.swap(0, 1);
    let (moves, writes) = step(&civ);
    let Some(Step::Slots(slots)) = writes else {
        panic!()
    };
    assert!(!moves);
    assert_eq!(slots.iter().map(|p| p.slot).collect::<Vec<_>>(), [0, 2, 3]);
}

#[test]
fn changes_made_in_civ_after_the_lobby_was_set_up_stay() {
    let mut random = Random(5);
    let mut civ = Civ::new(&[1, 0], 4);
    civ.chairs[2].computer = true;
    civ.chairs[3].computer = true;
    let mut game = Match::new(civ, &[true, true, false, false]);
    game.play(40, &mut random);
    assert!((0..2).all(|p| game.placed(p) && game.dressed(p)));
    for chair in [0, 1, 3] {
        game.civ.chairs[chair].leader = Some("LEADER_CHOSEN_IN_CIV".into());
        game.civ.chairs[chair].team = 5;
    }
    game.settled(&mut random);
    game.civ.chairs.swap(0, 1);
    game.settled(&mut random);

    // The next Apply sets everything up again.
    game.version += 1;
    game.play(40, &mut random);
    assert!((0..2).all(|p| game.placed(p) && game.dressed(p)));
    assert_eq!(game.civ.chairs[3].leader, Some(leader(3)));
}

#[test]
fn a_refused_seat_is_left_alone_after_a_few_tries() {
    let game = Match::new(Civ::new(&[1, 0], 2), &[true, true]);
    let recipe = recipe(0, &game.order, &game.apps, 1);
    let mut follow = Follow::default();
    let mut asked = 0;
    for n in 0..200 {
        let now = NOW + n * 2_000;
        let mut status = game.civ.status(0, now);
        status.last_response = follow.sent.as_ref().map(|sent| {
            serde_json::from_value(json!({"kind":"response","command_seq":sent.sequence,"code":"executed","context":status.context,
                "phase":"lobby","revision":status.revision,
                "result":{"code":"rejected","differences":[{"field":"lobby","code":"swap_unavailable"}]}}))
            .unwrap()
        });
        let s = status.snapshot.clone().unwrap();
        follow.observe(&recipe, &status, &s, now);
        if let Some(step) = follow.step(&recipe, &status, &s, now) {
            asked += usize::from(matches!(step, Step::Move { .. }));
            follow.sent(step, n as u32 + 1, now);
        }
    }
    assert_eq!(asked, usize::from(TRIES));
    let status = game.civ.status(0, NOW + 400_000);
    assert!(follow
        .round(&recipe, status.snapshot.as_ref().unwrap())
        .is_empty());
}
