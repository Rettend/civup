use super::model::{Failure, Result};

pub fn opaque_id() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|e| Failure::diagnostic("storage_failed", e))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// An in-memory capability for exactly one native selection, not a status revision.
pub struct Intent<T> {
    value: Option<(T, String)>,
}
impl<T> Default for Intent<T> {
    fn default() -> Self {
        Self { value: None }
    }
}
impl<T: PartialEq> Intent<T> {
    pub fn update(&mut self, scope: Option<T>) -> Result<()> {
        if self.value.as_ref().map(|(old, _)| old) == scope.as_ref() {
            return Ok(());
        }
        self.value = scope
            .map(|scope| opaque_id().map(|id| (scope, id)))
            .transpose()?;
        Ok(())
    }
    pub fn token(&self) -> Option<&str> {
        self.value.as_ref().map(|(_, id)| id.as_str())
    }
    pub fn validate(&self, token: &str, scope: &T) -> Result<()> {
        if self
            .value
            .as_ref()
            .is_some_and(|(current, id)| current == scope && id == token)
        {
            Ok(())
        } else {
            Err(Failure::new("association_changed"))
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct BridgeSelection {
    pub instance: String,
    pub stream: String,
    pub context: u32,
}
#[derive(Clone, PartialEq, Eq)]
pub struct GameScope {
    pub account_generation: u64,
    pub session: String,
    pub attempt: String,
    pub attempt_revision: u64,
    pub settings_revision: u64,
    pub bridge: BridgeSelection,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ApprovalScope {
    pub generation: u64,
    pub session: String,
    pub view: String,
    pub association_version: u64,
    pub bridge: Option<BridgeSelection>,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_capability_does_not_revive_after_a_selected_bridge_changes_and_returns() {
        let scope = ApprovalScope {
            generation: 1,
            session: "a".into(),
            view: "view-a".into(),
            association_version: 1,
            bridge: Some(BridgeSelection {
                instance: "game-a".into(),
                stream: "stream-a".into(),
                context: 1,
            }),
        };
        let mut intent = Intent::default();
        intent.update(Some(scope.clone())).unwrap();
        let token = intent.token().unwrap().to_owned();
        let mut other = scope.clone();
        other.bridge.as_mut().unwrap().context = 2;
        intent.update(Some(other)).unwrap();
        intent.update(Some(scope.clone())).unwrap();
        assert!(intent.validate(&token, &scope).is_err());
    }
    #[test]
    fn stable_selection_tokens_cannot_follow_replaced_account_match_attempt_or_bridge() {
        let scope = GameScope {
            account_generation: 1,
            session: "a".into(),
            attempt: "a1".into(),
            attempt_revision: 3,
            settings_revision: 4,
            bridge: BridgeSelection {
                instance: "game-a".into(),
                stream: "stream-a".into(),
                context: 2,
            },
        };
        let mut intent = Intent::default();
        intent.update(Some(scope.clone())).unwrap();
        let token = intent.token().unwrap().to_owned();
        intent.update(Some(scope.clone())).unwrap();
        assert_eq!(intent.token(), Some(token.as_str()));
        for variant in 0..7 {
            let mut replaced = scope.clone();
            match variant {
                0 => replaced.account_generation += 1,
                1 => replaced.session = "b".into(),
                2 => replaced.attempt = "a2".into(),
                3 => replaced.attempt_revision += 1,
                4 => replaced.settings_revision += 1,
                5 => replaced.bridge.instance = "game-b".into(),
                _ => replaced.bridge.context += 1,
            };
            assert!(intent.validate(&token, &replaced).is_err());
            intent.update(Some(replaced.clone())).unwrap();
            assert!(intent.validate(&token, &replaced).is_err());
            intent.update(Some(scope.clone())).unwrap();
        }
        assert!(intent.validate(&token, &scope).is_err()); // selecting A again never revives A's old capability
    }
}
