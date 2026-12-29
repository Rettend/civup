use super::{Answer, IN_PROGRESS};
use crate::{
    account::{self, AccountState},
    companion::{http::Lease, model::valid_id, upload, Companion},
};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

static CACHE: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Default::default);
fn remember(key: &str, row: &Value) {
    if let Ok(mut cache) = CACHE.lock() {
        if cache.len() >= 512 {
            cache.clear();
        }
        cache.insert(key.to_owned(), row.clone());
    }
}
fn cached(key: &str) -> Option<Value> {
    CACHE.lock().ok()?.get(key).cloned()
}

#[derive(Default)]
pub(super) struct Links {
    rows: HashMap<String, Value>,
    pub unavailable: bool,
}
impl Links {
    pub fn find(&self, game: &civup_native::Game) -> Option<&Value> {
        game.match_ids
            .iter()
            .filter_map(|id| self.rows.get(id))
            .max_by_key(|row| row["completedAt"].as_u64())
    }
    pub(super) fn insert(&mut self, row: &Value) {
        if completed(row) {
            let id = row["id"].as_str().unwrap();
            let public = summary(row);
            remember(id, &public);
            self.rows.insert(id.to_owned(), public);
        }
    }
}

pub(super) async fn links(app: &AppHandle, games: &[civup_native::Game]) -> Links {
    let mut links = Links::default();
    let mut wanted = HashSet::new();
    for id in games.iter().flat_map(|g| &g.match_ids) {
        if let Some(row) = cached(id) {
            links.rows.insert(id.clone(), row);
        } else if valid_id(id) {
            wanted.insert(id);
        }
    }
    if wanted.len() <= 3 {
        for id in wanted {
            match finished(app, id).await {
                Ok(row) => {
                    links.rows.insert(id.clone(), row);
                }
                Err(IN_PROGRESS) => {}
                Err(_) => links.unavailable = true,
            }
        }
        return links;
    }
    let Ok(player) = player(app, &Value::Null).await else {
        links.unavailable = true;
        return links;
    };
    fill_pages(&mut links, &wanted, player, |filters| async move {
        get(app, "matches", &filters).await
    })
    .await;
    links
}

async fn fill_pages<F, Fut>(
    links: &mut Links,
    wanted: &HashSet<&String>,
    player: String,
    mut fetch: F,
) where
    F: FnMut(Filters) -> Fut,
    Fut: std::future::Future<Output = Answer>,
{
    let mut filters = vec![
        ("playerId", player),
        ("season", "all".into()),
        ("limit", "50".into()),
    ];
    for _ in 0..2 {
        let Ok(page) = fetch(filters.clone()).await else {
            links.unavailable = true;
            break;
        };
        let Some(items) = page["items"].as_array() else {
            links.unavailable = true;
            break;
        };
        for row in items {
            links.insert(row);
        }
        if wanted.iter().all(|id| links.rows.contains_key(*id)) {
            break;
        }
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        filters.push(("cursor", cursor.to_owned()));
    }
}

const MISSING_DETAIL: &str = "leader_detail_not_found";
const FAILED: &str = "statistics_unavailable";
type Filters = Vec<(&'static str, String)>;

async fn get(app: &AppHandle, path: &str, filters: &Filters) -> Answer {
    let response = app
        .state::<AccountState>()
        .client
        .get(format!(
            "{}/api/public/statistics/{path}",
            account::service_origin()
        ))
        .query(filters)
        .send()
        .await
        .map_err(|_| FAILED)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND && path.starts_with("leaders/") {
        return Err(MISSING_DETAIL);
    }
    if response.status() == reqwest::StatusCode::NOT_FOUND
        && path.starts_with("matches/")
        && path != "matches/summary"
    {
        return Err(IN_PROGRESS);
    }
    if response.status() == reqwest::StatusCode::BAD_REQUEST
        && filters.iter().any(|(key, _)| *key == "cursor")
    {
        return Err("invalid_cursor");
    }
    let response = response.error_for_status().map_err(|_| FAILED)?;
    let bytes = account::bounded_bytes(response, 2_000_000)
        .await
        .map_err(|_| FAILED)?;
    serde_json::from_slice(&bytes).map_err(|_| FAILED)
}
pub(super) fn completed(row: &Value) -> bool {
    (row.get("completedAt").is_some() || row["status"] == "completed")
        && row.get("status").is_none_or(|s| s == "completed")
        && row["id"].as_str().is_some_and(valid_id)
}
fn fields(row: &Value, keys: &str) -> Value {
    let mut result = json!({});
    for key in keys.split_ascii_whitespace() {
        result[key] = row[key].clone();
    }
    result
}
fn summary(row: &Value) -> Value {
    let mut out = fields(
        row,
        "id gameMode modeLabel playType seasonId createdAt completedAt tournament ruleset",
    );
    out["participants"] = Value::Array(
        row["participants"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| fields(p, "playerId displayName leaderId team placement rating"))
            .collect(),
    );
    out
}
pub(super) async fn finished(app: &AppHandle, id: &str) -> Answer {
    if !valid_id(id) {
        return Err(IN_PROGRESS);
    }
    if let Some(row) = cached(id) {
        return Ok(row);
    }
    let row = get(app, &format!("matches/{id}"), &vec![]).await?;
    if !completed(&row) {
        return Err(IN_PROGRESS);
    }
    let row = summary(&row);
    remember(id, &row);
    Ok(row)
}
async fn player(app: &AppHandle, input: &Value) -> Result<String, &'static str> {
    if let Some(id) = input["player"].as_str() {
        return Ok(id.to_owned());
    }
    let lease = Lease::capture(app).map_err(|_| "sign_in_required")?;
    let (_, id) = upload::identity(&lease)
        .await
        .map_err(|_| "sign_in_required")?;
    if id.len() > 20 || !id.bytes().all(|c| c.is_ascii_digit()) {
        return Err("sign_in_required");
    }
    Ok(id)
}
fn squad_totals(total: &Value) -> Value {
    let rows: Vec<_> = total["byMode"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| is_squad(&row["mode"]))
        .collect();
    let sum = |key: &str| rows.iter().filter_map(|row| row[key].as_u64()).sum::<u64>();
    let (games, wins, losses) = (sum("games"), sum("wins"), sum("losses"));
    let rate = (wins + losses > 0).then(|| 100.0 * wins as f64 / (wins + losses) as f64);
    json!({"games":games,"wins":wins,"losses":losses,"winRate":rate,"truncated":total["truncated"],"byMode":rows,"leaders":null,"firstAt":null,"lastAt":null})
}
fn is_squad(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| super::mode_name(s) == "squad")
}
async fn profile<Fut: std::future::Future<Output = Answer>>(
    path: &str,
    filters: &Filters,
    fetch: impl Fn(String, Filters) -> Fut,
) -> Answer {
    let pairs = format!("{path}/matchups");
    let (row, matchups) = tokio::join!(
        fetch(path.to_owned(), filters.clone()),
        fetch(pairs, filters.clone())
    );
    let mut profile = fields(
        &row?,
        "player season record ratings overall leaders ratingsReady rankingsReady",
    );
    profile["matchups"] = match matchups {
        Ok(data) if data.is_object() => fields(&data, "games minimumGames players pairs opponents"),
        _ => Value::Null,
    };
    Ok(profile)
}
const DETAIL_FIELDS: &str = "leaderId scope season games players minimumGames partners opponents";
const LEADER_PAGE: u64 = 50;

async fn leader_detail<Fut: std::future::Future<Output = Answer>>(
    leader: &str,
    filters: &Filters,
    fetch: impl Fn(String, Filters) -> Fut,
) -> Answer {
    match fetch(format!("leaders/{leader}"), filters.clone()).await {
        Ok(row) => return Ok(fields(&row, DETAIL_FIELDS)),
        Err(MISSING_DETAIL) => {}
        Err(error) => return Err(error),
    }
    let mut offset = 0;
    let mut query = filters.clone();
    query.push(("limit", LEADER_PAGE.to_string()));
    loop {
        query.push(("offset", offset.to_string()));
        let page = fetch("leaders".into(), query.clone()).await?;
        query.pop();
        if let Some(row) = page["items"]
            .as_array()
            .ok_or(FAILED)?
            .iter()
            .find(|row| row["leaderId"] == leader)
        {
            let mut answer = fields(row, DETAIL_FIELDS);
            for key in "leaderName picks bans wins poolGames pickRate firstPlaceRate banRate"
                .split_ascii_whitespace()
            {
                answer[key] = row[key].clone();
            }
            return Ok(answer);
        }
        offset = page["nextOffset"]
            .as_u64()
            .filter(|&next| next > offset && next <= 1000)
            .ok_or(FAILED)?;
    }
}
fn squad_profile(mut sizes: Vec<Value>) -> Answer {
    let mut profile = fields(
        sizes.first().ok_or(FAILED)?,
        "player season ratings overall ratingsReady rankingsReady",
    );
    let (mut games, mut wins) = (0u64, 0u64);
    let mut groups = json!({});
    for (index, row) in sizes.iter_mut().enumerate() {
        games += row["record"]["games"].as_u64().ok_or(FAILED)?;
        wins += row["record"]["wins"].as_u64().ok_or(FAILED)?;
        groups[(index + 3).to_string()] = fields(row, "record leaders matchups");
    }
    profile["record"] = json!({"games":games,"wins":wins,"firstPlaceRate":(games>0).then(||100.0*wins as f64/games as f64)});
    profile["byTeamSize"] = groups;
    Ok(profile)
}
fn match_page(page: &Value, total: &Value, squad: bool) -> Answer {
    let items = page["items"].as_array().ok_or(FAILED)?;
    let mut left = super::LeftOut::default();
    let mut shown = vec![];
    for row in items {
        if !completed(row) {
            if row["status"] == "active" {
                left.in_progress += 1;
            } else {
                left.unavailable += 1;
            }
            continue;
        }
        if !squad || is_squad(&row["gameMode"]) {
            let view = summary(row);
            remember(row["id"].as_str().unwrap(), &view);
            shown.push(view);
        }
    }
    if json!(&shown).to_string().len() > 120000 {
        for row in &mut shown {
            for p in row["participants"].as_array_mut().into_iter().flatten() {
                p.as_object_mut().unwrap().remove("rating");
            }
        }
    }
    let partial = left.in_progress + left.unavailable > 0;
    if shown.is_empty() && partial {
        return Err(if left.unavailable > 0 {
            FAILED
        } else {
            IN_PROGRESS
        });
    }
    let totals = if partial {
        Value::Null
    } else if squad {
        squad_totals(total)
    } else {
        fields(
            total,
            "games wins losses winRate byMode leaders firstAt lastAt truncated",
        )
    };
    Ok(json!({"items":shown,"leftOut":left,"totals":totals,"next":page["nextCursor"]}))
}
pub(super) async fn call(app: &AppHandle, name: &str, input: &Value) -> Answer {
    let squad = input["mode"] == "squad" && matches!(name, "matches" | "profile");
    let mut filters = Filters::new();
    for key in [
        "season", "mode", "playType", "from", "to", "leader", "with", "against",
    ] {
        if let Some(v) = input.get(key) {
            let key = match key {
                "mode" if squad => continue,
                "leader" if name == "leaders" => continue,
                "leader" => "leaderId",
                "mode" if name == "leaders" => "scope",
                k => k,
            };
            let text = match v {
                Value::Array(a) => a
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(","),
                Value::String(s) => s.clone(),
                _ => v.to_string(),
            };
            filters.push((key, text));
        }
    }
    let fetch = |path: String, filters: Filters| async move { get(app, &path, &filters).await };
    match name {
        "profile" => {
            let id = player(app, input).await?;
            let path = format!("players/{id}");
            if !squad {
                return profile(&path, &filters, fetch).await;
            }
            let mut rows = vec![];
            for size in 3..=6 {
                filters.push(("mode", format!("{size}v{size}")));
                rows.push(profile(&path, &filters, fetch).await?);
                filters.pop();
            }
            squad_profile(rows)
        }
        "matches" => {
            let id = player(app, input).await?;
            for key in ["with", "against"] {
                if input[key]
                    .as_array()
                    .is_some_and(|players| players.contains(&json!(id)))
                {
                    return Ok(super::schema::bad(
                        key,
                        json!("public player IDs other than the selected player"),
                    ));
                }
            }
            filters.push(("playerId", id));
            let totals = filters.clone();
            if let Some(cursor) = input["cursor"].as_str() {
                filters.push(("cursor", cursor.to_owned()));
            }
            filters.push((
                "limit",
                input["limit"].as_u64().unwrap_or(20).min(50).to_string(),
            ));
            let (page, total) = tokio::try_join!(
                get(app, "matches", &filters),
                get(app, "matches/summary", &totals)
            )?;
            let mut answer = match_page(&page, &total, squad)?;
            // The public API accepts individual team sizes. Skip pages of only smaller matches.
            if squad {
                for _ in 0..3 {
                    if !answer["items"].as_array().is_some_and(Vec::is_empty) {
                        break;
                    }
                    let Some(cursor) = answer["next"].as_str() else {
                        break;
                    };
                    filters.retain(|(key, _)| *key != "cursor");
                    filters.push(("cursor", cursor.to_owned()));
                    answer = match_page(&get(app, "matches", &filters).await?, &total, true)?;
                }
            }
            Ok(answer)
        }
        "match" => {
            let id = input["id"].as_str().ok_or("invalid_request")?;
            let mut row = finished(app, id).await?;
            let canonical = row["id"].clone();
            let asked = id.to_owned();
            let game = app
                .state::<Companion>()
                .actor
                .call(move |r| {
                    Ok(r.store()?
                        .games(usize::MAX, None)?
                        .0
                        .into_iter()
                        .find(|g| g.match_ids.iter().any(|m| m == &asked || canonical == *m)))
                })
                .await
                .map_err(|_| IN_PROGRESS)?;
            row["game"] = match game {
                Some(g) if super::finished_game(app, &g).await.is_ok() => json!(g.id.to_string()),
                _ => Value::Null,
            };
            Ok(row)
        }
        "leaders" => {
            if let Some(leader) = input["leader"].as_str() {
                leader_detail(leader, &filters, fetch).await
            } else {
                filters.push(("offset", input["cursor"].as_u64().unwrap_or(0).to_string()));
                filters.push((
                    "limit",
                    input["limit"]
                        .as_u64()
                        .unwrap_or(20)
                        .min(LEADER_PAGE)
                        .to_string(),
                ));
                let row = get(app, "leaders", &filters).await?;
                Ok(
                    json!({"items":row["items"],"next":row["nextOffset"],"period":row["period"],"ready":row["ready"]}),
                )
            }
        }
        _ => Err("invalid_request"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn optional_matchups_do_not_hide_a_profile_or_mask_its_failure() {
        let fetch = |path: String, _: Filters| async move {
            match path.as_str() {
                "players/1" => Ok(json!({"record":{"games":5,"wins":3}})),
                "players/2/matchups" => Ok(json!({"games":3})),
                _ => Err(FAILED),
            }
        };
        let row = profile("players/1", &vec![], fetch).await.unwrap();
        assert_eq!(row["record"]["wins"], 3);
        assert_eq!(row.get("matchups"), Some(&Value::Null));
        assert_eq!(profile("players/2", &vec![], fetch).await, Err(FAILED));
    }
    #[tokio::test]
    async fn squad_keeps_each_sizes_record_when_matchups_are_missing() {
        let mut rows = vec![];
        for size in 3..=6 {
            rows.push(
                profile(
                    "players/1",
                    &vec![("mode", format!("{size}v{size}"))],
                    |path, filters| async move {
                        if !path.ends_with("/matchups") {
                            return Ok(json!({"record":{"wins":1,"games":2}}));
                        }
                        if filters[0].1 == "4v4" {
                            return Ok(json!({"games":2}));
                        }
                        Err(FAILED)
                    },
                )
                .await
                .unwrap(),
            );
        }
        let row = squad_profile(rows).unwrap();
        assert_eq!(row["record"]["games"], 8);
        assert_eq!(row["byTeamSize"]["4"]["matchups"]["games"], 2);
        for size in ["3", "5", "6"] {
            assert_eq!(row["byTeamSize"][size].get("matchups"), Some(&Value::Null));
        }
    }
    #[tokio::test]
    async fn missing_leader_detail_follows_offsets_with_the_original_filters() {
        let filters = vec![
            ("scope", "duo".to_owned()),
            ("season", "current".to_owned()),
        ];
        let expected = &filters;
        let fetch = |path: String, query: Filters| async move {
            assert!(query.starts_with(expected));
            if path.starts_with("leaders/") {
                return Err(MISSING_DETAIL);
            }
            assert_eq!(path, "leaders");
            assert!(query.contains(&("limit", "50".to_owned())));
            match query.last().unwrap().1.as_str() {
                "0" => Ok(json!({"items":[{"leaderId":"first"}],"nextOffset":1})),
                "1" => Ok(
                    json!({"items":[{"leaderId":"second","picks":8,"wins":5,"firstPlaceRate":62.5}],"nextOffset":null}),
                ),
                _ => panic!("unexpected offset"),
            }
        };
        let row = leader_detail("second", &filters, fetch).await.unwrap();
        assert_eq!(row["leaderId"], "second");
        assert_eq!(row["picks"], 8);
        assert_eq!(row["wins"], 5);
        assert_eq!(row["firstPlaceRate"], 62.5);
        for key in [
            "season",
            "players",
            "partners",
            "opponents",
            "minimumGames",
            "games",
        ] {
            assert_eq!(row.get(key), Some(&Value::Null));
        }
        assert_eq!(leader_detail("absent", &filters, fetch).await, Err(FAILED));
    }
    #[tokio::test]
    async fn leader_details_only_fall_back_on_not_found() {
        for result in [Ok(json!({"games":3,"players":[]})), Err(FAILED)] {
            let answer = leader_detail("test", &vec![], |path, _| {
                assert_eq!(path, "leaders/test");
                std::future::ready(result.clone())
            })
            .await;
            match result {
                Ok(_) => assert_eq!(answer.unwrap()["games"], 3),
                Err(e) => assert_eq!(answer, Err(e)),
            }
        }
    }

    #[tokio::test]
    async fn fifty_links_use_one_page_and_repeat_lookups_use_the_cache() {
        let ids: Vec<_> = (0..50).map(|i| format!("linked-{i}")).collect();
        let wanted = ids.iter().collect();
        let mut links = Links::default();
        let mut calls = 0;
        fill_pages(&mut links, &wanted, "1".into(), |filters| {
            calls += 1;
            assert!(filters.contains(&("limit", "50".into())));
            let items: Vec<_> = ids
                .iter()
                .map(|id| json!({"id":id,"completedAt":null}))
                .collect();
            std::future::ready(Ok(json!({"items":items,"nextCursor":"more"})))
        })
        .await;
        assert_eq!(calls, 1);
        assert!(ids.iter().all(|id| cached(id).is_some()));
    }
    #[test]
    fn fifty_finished_matches_fit_and_blocked_rows_are_counted() {
        let mut items: Vec<_> = (0..50)
            .map(|i| json!({"id":format!("test-{i}"),"completedAt":null,"gameMode":"4v4"}))
            .collect();
        let page = match_page(&json!({"items":items}), &Value::Null, false).unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 50);
        items[0] = json!({"status":"active","id":"hidden"});
        items[1] = json!({"id":"unknown"});
        let page = match_page(&json!({"items":items}), &Value::Null, false).unwrap();
        assert_eq!(
            page["leftOut"],
            json!({"inProgress":1,"unavailable":1,"tooRecent":0})
        );
        assert!(!page.to_string().contains("hidden"));
        assert!(match_page(&json!({"items":[items[0]]}), &Value::Null, false).is_err());
    }
    #[test]
    fn squad_counts_only_team_sizes_of_three_and_up() {
        let total = json!({"byMode":[{"mode":"2v2","games":5},{"mode":"3v3","games":3,"wins":1,"losses":2},{"mode":"6v6","games":1,"wins":1,"losses":0}]});
        let page=match_page(&json!({"items":[{"id":"small","completedAt":1,"gameMode":"2v2"},{"id":"big","completedAt":1,"gameMode":"3v3"}]}),&total,true).unwrap();
        assert_eq!(page["totals"]["games"], 4);
        assert_eq!(page["totals"]["winRate"], 50.0);
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["items"][0]["id"], "big");
        let p = squad_profile(vec![
            json!({"record":{"games":3,"wins":1},"leaders":[]}),
            json!({"record":{"games":1,"wins":1},"leaders":[]}),
        ])
        .unwrap();
        assert_eq!(p["record"]["games"], 4);
    }
}
