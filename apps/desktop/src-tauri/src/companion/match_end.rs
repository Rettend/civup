use super::model::CaptureContext;

const IDLE_MS: u64 = 20 * 60_000;
const EXIT_GRACE_MS: u64 = 15_000;

#[derive(Default)]
pub(super) struct Watch {
    context: Option<CaptureContext>,
    pub last_save: Option<u64>,
    seen_running: bool,
    closed_since: Option<u64>,
    ended: bool,
}

impl Watch {
    pub fn tick(
        &mut self,
        context: Option<&CaptureContext>,
        running: Option<bool>,
        latest: Option<u64>,
        now: u64,
    ) {
        let Some(context) = context else {
            *self = Self::default();
            return;
        };
        if !self
            .context
            .as_ref()
            .is_some_and(|c| c.same_attempt(context))
        {
            *self = Self {
                context: Some(context.clone()),
                ..Default::default()
            };
        }
        if running == Some(true) {
            self.seen_running = true;
            self.closed_since = None;
        }
        if latest != self.last_save {
            self.last_save = latest;
            self.closed_since = None;
            self.ended = false;
        }
        let Some(saved) = latest else {
            return;
        };
        if running == Some(false) && self.seen_running {
            let since = *self.closed_since.get_or_insert(now);
            self.ended |= now.saturating_sub(since) >= EXIT_GRACE_MS;
        }
        self.ended |= now.saturating_sub(saved) >= IDLE_MS;
    }

    pub fn ready(&self, context: &CaptureContext) -> bool {
        self.ended
            && context.phase.as_deref() == Some("active")
            && self
                .context
                .as_ref()
                .is_some_and(|c| c.same_attempt(context))
    }
}

#[cfg(test)]
mod tests {
    use super::super::model::now_ms;
    use super::*;
    use civup_native::{Budget, CaptureStore, Config};
    use serde_json::json;
    fn context() -> CaptureContext {
        serde_json::from_value(json!({"schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
            "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,"sessionVersion":3,
            "settingsRevision":2,"expiresAt":now_ms()+120000,"phase":"active","publication":"public-after-match"})).unwrap()
    }

    #[test]
    fn closing_requires_a_save_and_waits_for_last_writes() {
        let c = context();
        let mut watch = Watch::default();
        watch.tick(Some(&c), Some(true), None, 1);
        watch.tick(Some(&c), Some(false), None, 20_000);
        assert!(!watch.ready(&c));
        watch.tick(Some(&c), Some(false), Some(21_000), 22_000);
        assert!(!watch.ready(&c));
        watch.tick(Some(&c), Some(false), Some(21_000), 37_000);
        assert!(watch.ready(&c));
        watch.tick(Some(&c), Some(true), Some(38_000), 39_000);
        assert!(!watch.ready(&c));
        watch.tick(Some(&c), Some(true), Some(38_000), 38_000 + IDLE_MS);
        assert!(watch.ready(&c));
        let mut other = c.clone();
        other.revision = Some(2);
        assert!(!watch.ready(&other));
        watch.tick(None, Some(false), None, 50_000);
        assert!(!watch.ready(&c));
    }

    #[test]
    fn practice_saves_stay_in_the_catalog_and_out_of_match_uploads() {
        let tmp = tempfile::tempdir().unwrap();
        let single = tmp.path().join("Single/auto");
        let multi = tmp.path().join("Multi/auto");
        for p in [&single, &multi] {
            std::fs::create_dir_all(p).unwrap();
        }
        let mut store = CaptureStore::open(
            tmp.path().join("archive"),
            Config {
                save_directories: vec![single.clone(), multi.clone()],
                auto_upload: true,
                stable_for_ms: 1,
                ..Default::default()
            },
        )
        .unwrap();
        let now = now_ms() + 1000;
        store.start();
        let auth = context().association().unwrap().starting_after(1);
        store.associate(Some(auth.clone()));
        store.scan_step(now, Budget::default()).unwrap();
        std::fs::write(single.join("AutoSave_0001.Civ6Save"), b"practice").unwrap();
        for n in 1..10 {
            store.scan_step(now + n, Budget::default()).unwrap();
        }
        assert_eq!(store.list("", 50).unwrap().len(), 1);
        assert!(store.recent_unlinked_saves(1, now).unwrap().is_empty());
        assert!(store.attempt_saves(&auth, now).unwrap().is_empty());
        assert_eq!(store.status().unwrap().pending_uploads, 0);
        assert_eq!(store.latest_match_save(&auth).unwrap(), None);
        store.associate(None);
        std::fs::write(multi.join("AutoSave_0002.Civ6Save"), b"friends").unwrap();
        for n in 10..20 {
            store.scan_step(now + n, Budget::default()).unwrap();
        }
        assert_eq!(store.list("", 50).unwrap().len(), 2);
        assert_eq!(store.status().unwrap().pending_uploads, 0);
    }
}
