# Manual

## What the bot does

- live lobby embeds
- the draft inside a Discord Activity
- result reporting
- elo rating calculation
- ranked Discord roles
- leaderboard embeds

### Terms

- **Lobby**: an open queue before the draft is started, this allows joining, leaving and changing configs
- **Draft**: the phase where bans and picks happen in the Activity
- **Match**: the game after the draft is completed, this one's result can be reported
- **Reported match**: a finished match with placements and rating changes

### Match flow overview

1. **someone runs `/match create`**, this creates the lobby embed and joins them as host
2. **players join**
   - directly, by clicking on the embed's Join button, or
   - using `/match join`, which does a little matchmaking and finds the best lobby
   - of if they are inside the Activity, they can join through the Lobby Overview page

3. Optional: the **host can change configs** in the Activity, including the **Steam lobby link**
4. the host **starts the draft**
5. the players **complete the bans and picks**
6. they leave the activity and **play the game**
7. a player comes back and **reports the result** or the host scrubs the match

See more: [Match Flow](#match-flow)

## First-time setup

### 1. Set the system channels

Run these in the channels you want the bot to use:

- `/admin setup target:Draft` - required; this is where lobby embeds are posted
- `/admin setup target:Archive` - optional; the bot posts match results here
- `/admin setup target:Bot Commands` - optional; channel for general bot commands like /stats
- `/admin setup target:Leaderboard` - optional; the bot sends an updating leaderboard embed

> [!IMPORTANT]
>
> - lobby messages appear in the configured Draft channel even if the slash command was run elsewhere
> - running `/admin setup` again in the same channel for the same target removes that target

### 2. Configure ranked roles

Use `/admin ranked set` to map Discord roles to tiers:

- `tier1` is the highest role
- the last configured tier is the base role for qualified ranked players
- bot supports 3 to 10 tiers

Commands:

- `/admin ranked roles` - show current mappings
- `/admin ranked set role1:@Role ...` - set mappings
- `/admin ranked unset slot:...` - clear one mapping

### 3. Mod command access

> [!TIP]
> Use `/help` to see all the commands that you can use

There are 3 levels of access:

- **General**: commands that everyone can use
- **Mod**: can also use `/mod` commands, requires to have a configured Mod role
- **Admin**: can also use `/admin` commands, requires Admin permissions in the discord server

> [!NOTE]
>
> #### Configure Mod role
>
> - `/admin permission add role:@Mod`
>
> `@Mod` role can now use `/mod` commands.

### 4. Set server defaults (Optional)

Use `/admin config` to inspect and change the global default configs.

| Key          | Note                                                 | Default |
| ------------ | ---------------------------------------------------- | ------- |
| `ban_timer`  | time in seconds for the ban phase                    | `180`   |
| `pick_timer` | time in seconds for a single player to pick a leader | `180`   |

> [!NOTE]
>
> - default leader pool size is rank-based for each game mode and not available as a global config currently
> - hosts can override timers and leader pool size for their lobby before the draft starts
> - leaving a timer blank means "use the server default"
> - setting a timer to `0` means unlimited

### 5. Start a season when ranked games should count

The bot can be used without an active season, but games will not be saved to a season in that case.

This matters because season start will:

- optionally soft-reset current ratings and clear current ranked roles
- rotate leaderboard embeds

Commands:

- `/admin season start [season_number] [soft_reset]` to start a season, the name is automatically created in this format: `Season {i}` and `S{i}` where `i=1..n`
- `/admin season end` when the season is over

## Match Flow

### Lobby

> [!TIP]
>
> The only command players have to use is `/match create` (host only), then others just click on the lobby embed's Join button, or simply join the activity and then browse the Lobby Overview page.

The `/match` command group manages the lobby:

- `/match activity` opens the Activity showing the Lobby Overview or your previous match
- `/match create mode:... [steam_link]` creates an open lobby and auto-joins as host
- `/match join mode:...` joins the best open lobby for that mode
- `/match status` lists active lobbies and IDs
- `/match leave` leaves the active lobby
- `/match bump` reposts the embed for your open lobby or draft
- `/match cancel` host cancels their lobby

> [!NOTE]
>
> - team modes must be full to start
> - regular `FFA` uses 8 seats by default and can expand to 12 seats; 8-seat FFA can start with 6 or 8 players, and 12-seat FFA can start with 6, 8, 10, or 12 players
> - expanded `2v2` lobbies can start with 6 players as `2v2v2`, or 8 players as `2v2v2v2`
> - Red Death FFA can start with 4, 6, 8, or 10 players

### Activity

Pages:

- **Lobby Overview**: shows all lobbies and their status, can be accessed anytime with the top right corner button
- **Draft Setup**: the page that opens when a lobby is opened and before it's started, it shows the player seats and the lobby config
- **Draft**: where pick & ban happens
- **Post-draft**: shows the final draft, any player can report the match result here

#### Draft Setup

The host can:

- change game mode anytime before the draft has started
- place and remove players from slots
- shuffle players across the full slot order
- shuffle teams while keeping current players and re-splitting them evenly
- auto-balance teams, this uses players' ratings
- choose **Public lobby** or **Private lobby**. Private tells others the lobby is meant for the host's friends. Anyone can still join
- set Matchmaking Min and Max Rank (only affects `/match join`, players can take a seat directly in either kind of lobby)
- set the leader pool size
- set ban and pick timers
- set or update the Steam lobby link
- turn on BBG Beta before starting the draft to use beta leader descriptions. New lobbies start on live BBG.
- start, cancel, or later scrub the match

Players can:

- move themselves into open seats
- leave their own slot
- see the current config and draft state

#### Spectators

Users who join the Activity but don't take a lobby seat are Spectators, they can see the draft happening but can't interact with it.

It's possible to spectate another lobby while being a player in a different lobby.

### Steam lobby links

Optional feature.

In the Activity:

- host sees a dark Steam button top left where they can set/update/clear the link anytime

Using commands:

- for a new lobby: `/match create` `steam_link` parameter
- existing lobby: `/match steam set` and `/match steam clear`

When the Steam lobby link is set, other players see a gold Steam button top left, clicking that will open Civ and join the Civ lobby.

## Draft Rules

### Draft format

Set **Bans** under **Leaders** in the lobby. Choose 0 to skip bans, or 1 to 5 bans per team (per player in 1v1 and FFA). The default is 2 in FFA and 3 in other modes.

| Mode  | Default bans        | Pick order                |
| ----- | ------------------- | ------------------------- |
| `1v1` | 3 each              | 12                        |
| `2v2` | captains ban 3 each | 1221                      |
| `3v3` | captains ban 3 each | 122112                    |
| `4v4` | captains ban 3 each | 12212112                  |
| `5v5` | captains ban 3 each | 1221211212                |
| `6v6` | captains ban 3 each | 122121122112              |
| `FFA` | 2 each              | seat order / simultaneous |

> [!NOTE]
>
> Captains are the first seat in each team, only they can submit bans, and during the pick phase, they can also lock the current pick for teammates.
> Expanded `2v2` snakes by active teams: `123321` for `2v2v2`, `12344321` for `2v2v2v2`.

### Draft behavior

- `Blind Bans` is ON by default: all teams ban at the same time and bans are only revealed when the ban phase is completed
- with visible bans, players alternate in `1v1` and teams reverse the order each round. With three bans each, the orders are `121212` and `122112`, respectively
- during your ban turn, click leaders to select your bans. At other times, click a leader to show what you’d pick until you lock it in. Captains can also select and confirm a teammate’s pick on that teammate’s turn
- your teammates can see your preview. In 1v1 and FFA, only you can see it
- expanded `2v2` with extra teams uses blind bans. Red Death and CivBlitz skip bans. In Red Death, you can preview only the factions dealt to you on your turn
- if the time runs out, selected bans will be banned or random, and selected leaders will be picked or, when no valid queued pick remains, the draft auto-scrubs and reopens the lobby for everyone except the timed-out player

#### Leader grid

- **The leader grid** can be opened by a small up arrow button in the bottom center
- **Search** by leader and civ name
- **Filters by tags**, see [Tag filters](#tag-filters) below
- `left click` on a leader selects them, shows the leader details, and during pick phase it shows the leader to teammates
- `right click` only opens the leader details panel
- **Random** will chose a random leader when confirmed (no way to know beforehand)

### Leader pool size

Each draft uses a random subset of leaders.

For non-Red Death drafts, blank leader pool size uses the average rank of the slotted lobby players. Unranked, missing-rank, or no-role servers count as `rank5`.

Default leader pool sizes by average lobby rank:

| Rank    | 1v1 | 2v2 | 3v3 | 4v4 | 5v5 | 6v6 | FFA 8p |
| ------- | --: | --: | --: | --: | --: | --: | -----: |
| `rank1` |  24 |  32 |  40 |  48 |  56 |  64 |     44 |
| `rank2` |  26 |  34 |  42 |  50 |  58 |  66 |     46 |
| `rank3` |  28 |  36 |  44 |  52 |  60 |  68 |     48 |
| `rank4` |  30 |  38 |  46 |  54 |  62 |  70 |     50 |
| `rank5` |  32 |  40 |  48 |  56 |  64 |  72 |     52 |

The minimum leader pool is one leader per player plus all available bans. For example, eight FFA players with two bans each need at least 24 leaders. With the default ban counts and standard team sizes, the minimums are:

- `1v1`: 8
- `2v2`: 10
- `3v3`: 12
- `4v4`: 14
- `5v5`: 16
- `6v6`: 18
- `FFA`: `3 x player count`: 18-36 for 6-12 players

Max allowed override is all leaders (85).

### Tag filters

Tag categories:

- **Economy** - `gold`, `faith`, `production`, `food`
- **Win Path** - `domination`, `science`, `culture`
- **Power Spike** - `early` (until about turn 50), `mid` (turns 50-80), `late` (keeps paying off after turn 80); a leader with two strong windows has two
- **Role** - `frontline`, `backline`, `flex`
- **Other** - `cavalry`, `naval`, `defense`, `diplo`, `citystates`, `banker`, `greatpeople`, `greatworks`, `greatwriters`, `greatadmirals`, `wonders`

`citystates` leaders get extra envoys or suzerain bonuses. `banker` leaders can fund teammates with gold, including flexible picks that can open with Commercial Hubs or Harbors, not only fixed gold kits. `greatwriters` and `greatadmirals` mark leaders that compete for those Great People.

Filter logic:

- AND between categories, example: `Role = backline` and `Win Path = science` means backline science leaders
- OR within a category, example: `Other = cavalry` and `Other = naval` means cavalry or naval leaders

## Result Reporting

Any player that participated in the draft can report the result. Only the host can scrub the match.

The bot will send reminder DMs to the host roughly 3 and 6 hours after a draft is completed if it hasn't been reported.

### Reporting a result

Two ways:

- inside the **Activity**: any player can click on the team that won and then the `Confirm Result` button in the header; for FFA they select every player in placement order
- using **Commands**:
  - **Duel** and **Teamers**: `/match report winner:...`
  - **FFA**: `/match report winner:... second:... [third/fourth...]`

If you have more than one unreported match, the bot lists them. Run `/match report` again with `match_id` for the one you want to report.

### What a successful report does

- marks the lobby embed as completed, and posts it in the Archive channel too
- calculates placements and ratings, saves match data
- marks leaderboard and ranked roles dirty for the next sync
- Scrubs won't be logged to the Archive channel, nor affect ratings

## Ranked

Every reported game updates ratings and adds hidden evidence.
Once a player has enough evidence, the bot assigns a ranked role.

### Commands

- `/leaderboard`: sends leaderboard embeds
- `/civleaderboard`: shows picks, bans and win rates for live BBG. Choose Beta to see games played on the current beta. Both versions count toward the same player ratings in Ranked.
- `/stats`: shows player stats, ratings, top leaders, and recent games
- `/rank`: graphs rating history, including past seasons. All is the default and shows the graphs together in one message for modes with at least five completed games in the selected season: Duel, Duo, Squad, and FFA. Choose a mode to see only its graph, even with fewer games. Your own graphs are private, including when you choose a mode or season.
- `/leaders`: shows a player's leader results and performance rankings
- `/tiers`: shows legacy role cutoffs before RP activation; afterward it shows rank mentions, divisions, and RP ranges
- Release leaderboards keep old Discord messages and publish new updating boards. Player boards switch at season activation. BBG leader boards start with up to 1,000 recent beta games; each eligible live game replaces one carried beta game, oldest first across all modes. This carryover affects leader statistics only, not player ratings.

#### Season selection

`/stats`, `/leaders`, and `/rank` offer a season dropdown with Current and the available seasons, such as Season 9 and Season 8. Current is the default; if no season is active, it selects the latest season. You can also type a number to filter the suggestions. The same filter applies to team statistics and `/stats leader:...`.

Use `season:all` for all-time statistics in `/stats` or `/leaders`. Any rating beside those counts is labelled current. `/rank` shows one season at a time, with the existing 20/50/100/200-game choices; it does not join incompatible rating scales. A public season's graph can show its opening rating before the first game. Ratings stay unavailable while that season's public data is not ready.

Player mode statistics include `Rank: #123` when the player qualifies for that mode's leaderboard. Past-season positions come from that season's saved standings, not current ratings or the player's highest role. The historical role in the heading remains separate from the numerical positions.

Past-season standings are saved and cached for all players. They can still change while late reports are allowed; finalization saves the final positions and peak roles. Clearing a cache does not erase this history.

The Activity player hover shows current RP and current-season results. Its role badges show the current season first, followed by saved historical season ranks, using at most two rows. Lifetime experience still counts for balancing and qualification.

#### RP inactivity

RP does not decay this season.

### Rating modes

The bot keeps separate ratings for each game mode:

- **Duel** = `1v1`
- **Duo** = `2v2`
- **Squad** = `3v3`, `4v4`, `5v5`, `6v6`
- **FFA** = `ffa`
- **Red Death** = any Red Death mode

Every ranked Duel, Duo, Squad, and FFA game also updates your combined rating, which decides your Discord rank (see [Discord rank](#discord-rank)).

### Leader ranks

Leader ranks use a smoothed win rate plus your combined RP and a volume bonus:

```txt
serverWinRate = serverWins / serverPicks

adjustedWinRate =
  (playerWins + serverWinRate * 20)
  / (playerPicks + 20)

confidence = playerPicks / (playerPicks + 20)

combinedRpBonus =
  clamp(((combinedRP - 750) / 500) * 20pp, -20pp, 20pp)
  * confidence

volumeBonus = min(log1p(playerPicks) / log1p(25), 1) * 2pp

score = adjustedWinRate + combinedRpBonus + volumeBonus
```

- `20` is the smoothing strength, it acts like 20 virtual games at the leader's server win rate, so that someone with 100% win rate and few games does not automatically beat everyone else
- the volume bonus is capped at 2 percentage points, grows slower as games go up, and reaches the cap at 25 games, it only helps break close cases, it does not let games played beat much better win rate or combined RP

Players are ranked by:

- total score, highest first
- adjusted win rate
- combined RP
- games on the leader
- wins on the leader
- player id as a stable tie-breaker

### Ranked roles

Example with 5 configured roles:

| Role    | Overall pool |
| ------- | ------------ |
| `tier1` | top 5%       |
| `tier2` | next 15%     |
| `tier3` | next 20%     |
| `tier4` | next 50%     |
| `tier5` | bottom 10%   |

Before RP activation, overall qualification requires **8 effective games**. For the older ranked roles, enough games alone do not guarantee promotion: the extra requirements below also apply. Imported games count half.

### Discord rank

With division roles, your Discord rank comes from all your Duel, Duo, Squad, and FFA games combined. Red Death does not count. `/stats` shows your combined RP next to your rank once you have played a game this season.

Games played also limit how high your rank can be. Games from Season 8 onward count:

- under **4 effective games**: `Unranked`
- **4**: up to `tier4`
- **16**: up to `tier3`
- **30**: up to `tier2`
- **50**: `tier1`

Each mode also has its own RP and rank, shown in `/stats` and on the mode leaderboards. They do not decide your Discord rank. A game in one mode can move your RP in your other modes a little.

A mode rank needs effective games in that mode: **4** to be ranked, **6** for `tier3`, **16** for `tier2`, and **18** for `tier1`. A mode leaderboard orders players by mode rank first and RP second.

There is no demotion protection. If your RP drops below a rank line, your rank drops right away, and your Discord role follows at the next update.

### How ratings work

- New players start at 750 RP.
- Beating a stronger side is worth more than beating a weaker one.
- Luck counts for more in bigger games. One result in 4v4 or larger says less about each player than a Duel result, so RP moves less per game there.
- Your first games move your rating more, because the bot knows less about you. The same happens to a smaller degree after a break.
- In Duel and team games, a loss lowers your rating, although a small change can round to the same RP. In FFA, your change depends on where you placed and who you finished ahead of, so a middle finish can raise or lower it. A small bonus on each game softens losses and adds to wins; it shrinks as you play more.

### Extra requirements for high ranks

This section and the next two apply to the older ranked roles, not to division roles.

- Tier 1 needs at least 18 games.
- Tier 1 also needs at least 1 win against a tier-1 opponent and at least 4 wins against tier-2-or-better opponents.
- Tier 2 needs at least 16 games.
- Tier 3 needs at least 8 games.

### Ranked floors

Ranked floors allow a player to get a higher ranked role, even if their current rating is not high enough, based on their performance in games.

Quality wins are wins against opponents who already have qualified high ranked roles:

- `tier1` win: defeated a `tier1` opponent
- `tier2+` win: defeated a `tier1` or `tier2` opponent
- **effective wins** are wins scaled down based on team size, so a 1v1 win counts more than a 4v4 win.

Floors can raise a player to `tier4`, `tier3`, or `tier2`.

`tier4` floor can apply when:

- at least **30 games**
- at least **5 wins**

`tier3` floor requires at least **8 games**, and one of these:

- the player has `tier2` or better in any game mode and at least 20 games in that mode
- the player's overall role is `tier4`, and they have at least 1/2 effective `tier1` wins
- the player's overall role is `tier4`, and they have at least 2 `tier2+` wins worth at least 1/3 effective `tier2+` wins

`tier2` floor requires at least **16 games**, and one of these:

- overall role is `tier3` or better, with at least 3 `tier1` wins and at least 15 `tier2+` wins
- `tier2` or better in any game mode with at least 20 games in that mode, and at least 3 `tier1` wins
- `tier3` or better in any game mode with at least 18 games in that mode, overall ranked-role rating at least `900`, and at least 2 `tier1` wins

These rules do not chain.

### Demotion protection

The bot uses a small keep-role buffer so players do not promote and demote constantly.

If a qualified player falls below the keep line, the demotion is delayed. They need to remain below the keep line for 7 days before the bot demotes them.

### Sync

Ranked roles and leaderboards are not updated after every single report. The bot periodically checks if it needs to make updates.

- **Leaderboard embeds**: every 15 minutes
- **Division ranked roles**: every hour
- **Legacy ranked roles**: recalculated daily at 0:00 UTC; queued Discord changes are retried hourly
- **Inactive lobby cleanup**: every hour

Division role updates use each player's latest rank. If many players need updates, the bot continues in batches until it catches up rather than waiting another hour after each batch.

### Preview role updates without changing roles

For an active division-role setup, maintainers can compare current Discord roles with freshly calculated ranks:

```sh
bun --env-file=<cloudflare-env> --env-file=<bot-env> apps/bot/scripts/preview-rank-role-updates.ts --target <target> --remote --output .local/role-review.json
```

Use Node 24 for the Cloudflare CLI. Select a target from your private `config/cloudflare-targets.local.json`, and load its read-only Cloudflare credentials and `DISCORD_TOKEN` explicitly. The bot must be able to list server members and read roles.

The report lists each player's current managed roles, intended role, additions, and removals, with calculation and capture times. Saved queue intentions are shown separately, with stale or uncalculated values marked. It also shows maintenance locks, backlog, incomplete reads, and roles the bot cannot manage. While locks block live maintenance, the differences are only a hypothetical recovery preview. Stored and effective policy versions are both included because an older stored version can use the current calculation rules.

This tool only runs database `SELECT` queries and Discord `GET` requests. It has no apply mode and does not start maintenance. Reports contain private player data, must stay under ignored `.local/`, and cannot overwrite an existing review. The reads are not an atomic snapshot; treat blocked, stale, incomplete, or unavailable rows as unresolved and rerun before making changes. Legacy and only-prepared division setups do not receive a fresh update plan.

## Seasons

Seasons are basically groups for reported games, ratings, and ranked roles.

Ending a season will rotate the Leaderboard embeds, and give past season roles to everyone.

**Season roles** are Ranked roles prefixed with the season number, for example `@Role1` becomes `@S1 Role1`. These are only kept for the past 4 seasons, ratings after that can only be viewed with the `/rank` command.

Starting a season with soft reset enabled resets ratings instead of wiping them: players keep their skill estimate but their uncertainty is increased. Starting a season without soft reset only begins assigning new matches to that season and preserves past games.

## Mod Tools

### `/mod`

- `/mod match cancel match_id:...` cancels an open lobby, live match, or completed result; can be used to remove stuck lobbies
- `/mod match resolve match_id:...` reports a result, corrects a completed result, or restores a cancelled match with the selected winner
- `/mod match manual` reports a result without a draft. For BBG Beta games, choose a mode marked `(Beta)`. Enter the players and leaders in finishing order.
- `/mod match remap match_id:...` reports a replay with the same players, teams, and leaders. Use the first game's match ID.
- `/mod match sub match_id:... player:... sub:...` replaces a player recorded in a match

Match changes are available only in the current season and up to 30 days after the match was created. Past-season matches and matches older than 30 days are blocked.

For completed matches, the bot recalculates the affected ratings and connected later results. RP corrections are not limited by a fixed number of affected matches or players.

Restoring a previously rated match keeps its original report order and activity date, then recalculates affected later results. A cancelled match that was never rated receives its first report when resolved.

### Getting Match ID

- `/match status` - lists active lobbies and their match IDs
- right click on a lobby embed or result report embed, then `Apps > CivUp > Match ID` will show the match ID
