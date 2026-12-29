# Autosave analyzer

Run the analyzer from the repository root with Bun. It reads a `.Civ6Save` file or a ZIP of autosaves. Keep saves and generated reports in ignored local storage.

## Commands

```sh
bun run civup parse tmp/autosaves.zip
bun run civup lobby tmp/autosaves.zip
bun run civup snapshot tmp/autosaves.zip --turn 1
bun run civup opening tmp/autosaves.zip --focus Lincoln --to-turn 50
bun run civup science tmp/autosaves.zip --turn 70
```

- `parse` lists saves, turns, players, leaders, mods, and map metadata.
- `lobby` shows seeds, slot order, teams, and game settings from one save.
- `snapshot` extracts turn-by-turn map, player, city, unit, and district state.
- `opening` summarizes a player's opening, including yields, city founding, research, production, and governors.
- `science` shows observed science and the components the parser can explain.
- `analysis` exports a compact post-game JSON report for local charts.

Use `--focus` with a player, leader, or civilization, or `--player-id` with a slot number. `--from-turn` and `--to-turn` select an opening window. `--help` lists all options.

## Save and compare reports

```sh
bun run civup snapshot tmp/autosaves.zip --jsonl --out tmp/snapshots.jsonl
bun run civup opening tmp/baseline.zip --focus Lincoln --json --out tmp/baseline.json
bun run civup opening tmp/my-game.zip --focus Lincoln --json --out tmp/my-game.json
bun run civup compare-opening tmp/baseline.json tmp/my-game.json
```

Comparisons show differences in city timing, yields, research, and other milestones. Negative timing differences mean the second report reached a milestone earlier.

## Post-game chart reports

Choose saves from one game attempt. This command writes local JSON; it does not upload files, publish analysis, verify players, or report a result:

```sh
bun run civup analysis .local/autosaves.zip --attempt-id local-game-1 --out .local/report.json
bun run civup analysis .local/save.Civ6Save --attempt-id local-game-1 --out .local/report.json
bun run civup snapshot .local/autosaves.zip --json --out .local/snapshots.json
bun run civup analysis .local/snapshots.json --attempt-id local-game-1 --out .local/report.json
```

`analysis` always exports one JSON report. Use `--compact` to write the smaller stored form (`schemaVersion: 2`), which keeps each player's values as one list per metric, writes events as rows, leaves out metric definitions and team totals, and rounds values to one decimal place. A single unnumbered save can use `--turn`; otherwise the save's decoded turn takes priority over its filename. Conflicting recordings for the same turn, backward turns, or changing seeds are rejected. Select the intended saves yourself; matching filenames, seeds or slots do not establish which reload or remake was accepted. Identical captures are counted once.

The report contains metric definitions and units, player/team turn values, observed roster/settings, source hashes and versions, and changes between consecutive snapshots. Team values are sums, not averages, and require every expected member's value. Unavailable metrics and missing observations are `null`, not zero. Gaps break chart lines. A confirmed eliminated player's curve stops rather than continuing at zero. Whole-match completeness remains unknown even when the selected turns are consecutive.

City yields are city sums, not complete empire totals. Gold income, treasury, and transfers are separate. First city/unit appearances and ownership changes do not prove founding, conquest, production, or combat kills. Built-item hashes are retained without calling them wonders. Performance scores, keywords and reference percentiles remain unavailable and do not affect RP.

Damage, kills and gold sent between players come from Civ's own logs: `CombatLog.csv`, `AI_MayhemTracker.csv` and `DiplomacyDeals.log`, with `Player_Stats.csv` used to spot a remade game. The analyzer reads them from `logs/` entries in the recording ZIP, matched by file name in the order they were written, or from `--log <path>` (repeat it, earlier versions first). Without a log, or with a log that doesn't match the saves, those values stay `null` and `logs.combat`, `logs.mayhem` or `logs.deals` in the report says why. When a later file starts, or the turn goes backwards inside one, records from the turn the game resumed at replace the earlier ones; `Player_Stats.csv` gives that turn when the game was remade from the start.

- Damage: both sides of each exchange are credited. Damage to a unit stops at the health it had left, using that turn's save; district damage is counted as logged. `damageDealt` and `damageTaken` count other major players only, split into units and cities; city-states, free cities and barbarians are in `damageDealtOther` and `damageTakenOther`.
- Kills and pillaging: `kills` and `unitsLost` count units destroyed between major players; `killsOther` and `unitsLostOther` cover city-states, free cities and barbarians. `citiesConquered` and `citiesLost` count captured city centres. Civ doesn't log who pillaged, so `pillaged…` values count the owner's improvements, buildings and districts that were pillaged.
- Gold: `goldGiven` and `goldReceived` are one-time gold in deals; `goldPerTurnGiven` and `goldPerTurnReceived` are the per-turn gold active on each turn. Early cancellations aren't logged, so a per-turn deal counts for its full duration. `goldTransfers` lists every enacted gold item between major players.

Values are running totals through each recorded turn, except the per-turn gold rates.

Browser clients can import `CivupPostgameReport`, `parsePostgameReport`, `analysisSeries`, and `compareAnalysisPlayersAtTurn` from `@civup/analyzer/postgame`. Validate imported JSON before rendering it; `parsePostgameReport` accepts both the full and the compact form and returns the full form. `analysisSeries` includes null break points; do not connect them. Comparisons identify the actual within-match sample and missing slots, not a calibrated reference population. This compact model contains no map tiles or full saves and can be loaded separately from profile summaries.

`parsePostgameReport` accepts either parsed JSON or JSON text. Pass text to check the 32 MiB input limit before parsing it. Imports also limit strings to 4,096 characters, turns/captures to 4,096, players/teams to 64, and events to 100,000, with bounded nesting and an overall traversal budget. Imported team totals must agree with the player observations; unknown teams leave totals unavailable. Snapshot-derived district appearances use `districtFirstObserved`, while a directly observed transfer uses `districtOwnerChanged`. Legacy `districtPlaced` events remain readable. Game mode stays unknown rather than being guessed from player count.

ZIP analysis inflates one save at a time, retaining only the previous/current rich snapshots plus compact output. Adjacent identical saves reuse the decoded snapshot rather than inflating it again. The archive itself remains in memory. Snapshot JSON imports still load the complete input. The CLI limits analysis input to 512 MiB and each save to 64 MiB; these are local processing limits, not upload policy or measured capacity guarantees.

Internal save payloads are limited to 64 MiB each and 128 MiB combined across at most 256 compressed blobs. These bounds apply before retaining inflated bytes; a small compressed save does not bypass them.

## Game data and limits

The analyzer uses the local Civ VI `DebugGameplay.sqlite` database when available to resolve names and gameplay values. Pass `--types-db <path>` to select another database or `--no-types-db` to use only bundled names.

Reports combine saved state with changes between consecutive turns. Missing turns can hide events. Purchases, combat losses, builder actions, and some mod effects cannot always be distinguished. Science that the parser cannot explain appears as `modifier/unattributed`; trade-route yields include only known components.

To replay a map, use `lobby` to inspect both random seeds, leaders, slots, teams, map settings, and mods. Matching seeds alone does not reproduce the same starting positions.
