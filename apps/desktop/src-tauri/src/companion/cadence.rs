//! With Civ closed nothing writes saves or logs, so the recorder looks far less often.

use super::civ_logs::POLL;
use std::time::{Duration, Instant};

const SETTLE: Duration = Duration::from_secs(30);
const COPYING: Duration = Duration::from_millis(16);
const SCAN: Duration = Duration::from_secs(1);
const IDLE_SCAN: Duration = Duration::from_secs(60);
const LOOK: Duration = Duration::from_secs(3);
/// How often Civ is looked for and its other files are checked while it is closed.
const IDLE: Duration = Duration::from_secs(15);

/// Which of DirectX 11 and 12 run, and the process of one of them. None when it cannot be told.
pub(super) type Games = Option<((bool, bool), Option<u32>)>;

pub(super) struct Cadence {
    games: Games,
    pub(super) settle_until: Instant,
    connection_at: Instant,
    pub(super) idle_scan: Duration,
}

impl Cadence {
    pub fn new(now: Instant) -> Self {
        Self {
            games: None,
            settle_until: now + SETTLE,
            connection_at: now,
            idle_scan: IDLE_SCAN,
        }
    }
    pub fn games(&self) -> Option<(bool, bool)> {
        self.games.map(|(games, _)| games)
    }
    pub fn process(&self) -> Option<u32> {
        self.games.and_then(|(_, process)| process)
    }
    pub fn running(&self) -> Option<bool> {
        self.games().map(|(dx11, dx12)| dx11 || dx12)
    }
    /// Takes what the process list shows and returns when to look again.
    pub fn looked(&mut self, games: Games, now: Instant) -> Duration {
        let ran = self.running() == Some(true);
        self.games = games;
        // The last save and logs of a game are still being written as Civ closes.
        if ran && self.running() != Some(true) {
            self.settle(now);
        }
        if self.running() == Some(false) {
            IDLE
        } else {
            LOOK
        }
    }
    /// Looks at everything for a while, as after a start or a change of folders.
    pub fn settle(&mut self, now: Instant) {
        self.settle_until = now + SETTLE;
    }
    pub fn idle(&self, now: Instant) -> bool {
        self.running() == Some(false) && now >= self.settle_until
    }
    pub fn scan_wait(&self, more: bool, now: Instant) -> Duration {
        if more {
            COPYING
        } else if self.idle(now) {
            self.idle_scan
        } else {
            SCAN
        }
    }
    /// The wait between rounds of Civ's options, logs and live numbers.
    pub fn jobs_wait(&self, now: Instant) -> Duration {
        if self.idle(now) {
            IDLE
        } else {
            POLL
        }
    }
    /// The least wait between timed rounds of the Civ connection. A command still refreshes it at once.
    pub fn game_floor(&self, now: Instant) -> Duration {
        if self.idle(now) {
            IDLE
        } else {
            Duration::ZERO
        }
    }
    /// Whether the Civ connection should look at its folders now.
    pub fn connection_due(&mut self, now: Instant) -> bool {
        if self.idle(now) && now < self.connection_at {
            return false;
        }
        self.connection_at = now + IDLE;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::actor::Actor;
    use super::*;

    const CLOSED: Games = Some(((false, false), None));
    const RUNNING: Games = Some(((true, false), Some(1)));

    #[test]
    fn civ_starting_is_noticed_in_time() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut cadence = Cadence::new(start);
        assert_eq!(cadence.looked(CLOSED, start), IDLE);
        assert_eq!(cadence.scan_wait(false, at(1)), SCAN);
        assert_eq!(cadence.scan_wait(false, at(60)), IDLE_SCAN);
        assert_eq!(cadence.jobs_wait(at(60)), IDLE);
        assert!(cadence.connection_due(at(60)));
        assert!(!cadence.connection_due(at(61)));
        // Long before a started Civ can have a game to save.
        assert!(IDLE <= Duration::from_secs(15));

        // Civ starts just after a look, so the next one finds it.
        assert_eq!(cadence.looked(RUNNING, at(70)), LOOK);
        assert_eq!(cadence.scan_wait(false, at(70)), SCAN);
        assert_eq!(cadence.jobs_wait(at(70)), POLL);
        assert_eq!(cadence.game_floor(at(70)), Duration::ZERO);
        assert!(cadence.connection_due(at(70)) && cadence.connection_due(at(71)));

        // Closing Civ keeps everything quick until its last writes are in.
        assert_eq!(cadence.looked(CLOSED, at(500)), IDLE);
        assert_eq!(cadence.scan_wait(false, at(529)), SCAN);
        assert_eq!(cadence.scan_wait(false, at(530)), IDLE_SCAN);

        // A list that cannot be read changes nothing about how quick it is.
        cadence.looked(None, at(600));
        assert_eq!(cadence.scan_wait(false, at(700)), SCAN);
    }

    fn recorder(temp: &std::path::Path) -> Actor {
        Actor::start(temp.join("archive"), temp.join("preferences.json"), None).unwrap()
    }

    fn save(temp: &std::path::Path, name: &str) {
        std::fs::write(temp.join("source").join(name), name).unwrap();
    }

    async fn archived(actor: &Actor, saves: usize) {
        for _ in 0..200 {
            let found = actor
                .call(|r| Ok(r.store()?.status()?.artifacts))
                .await
                .unwrap();
            if found == saves {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the save was not found");
    }

    async fn with_folder(temp: &std::path::Path) -> Actor {
        let source = temp.join("source");
        std::fs::create_dir(&source).unwrap();
        let actor = recorder(temp);
        actor
            .call(move |r| r.preferences(true, true, 30, Some(source)))
            .await
            .unwrap();
        actor
    }

    #[tokio::test]
    async fn a_save_written_while_the_app_was_closed_is_found() {
        let temp = tempfile::tempdir().unwrap();
        with_folder(temp.path()).await.join();
        save(temp.path(), "closed.Civ6Save");
        let actor = recorder(temp.path());
        actor
            .call(|r| {
                r.cadence.looked(CLOSED, Instant::now());
                Ok(())
            })
            .await
            .unwrap();
        archived(&actor, 1).await;
    }

    #[tokio::test]
    async fn a_save_nobody_announced_is_found_with_civ_closed() {
        let temp = tempfile::tempdir().unwrap();
        let actor = with_folder(temp.path()).await;
        actor
            .call(|r| {
                r.cadence.looked(CLOSED, Instant::now());
                r.cadence.settle_until = Instant::now();
                r.cadence.idle_scan = Duration::from_secs(2);
                assert!(r.cadence.idle(Instant::now()));
                Ok(())
            })
            .await
            .unwrap();
        save(temp.path(), "unannounced.Civ6Save");
        archived(&actor, 1).await;
    }
}
