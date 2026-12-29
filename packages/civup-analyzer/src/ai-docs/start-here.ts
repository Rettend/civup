export default `# Start here

\`games\` lists saved games newest first. Pass a row’s \`id\` as \`game\` to \`review\`, \`turns\`, \`events\` or \`export\`. Keep it as a string. \`leader\` is your leader. Check whether \`result.winnerSlots\` includes your \`ownerSlot\` to see if you won. If either is unknown, leave the outcome open. Slot 0 is valid.

For a linked game, pass \`matchId\` as \`id\` to \`match\`. Its \`game\` field links back to a readable save. \`matches\` returns completed matches in \`items\`. Dates are Unix milliseconds. \`profile\` and \`matches\` default to the signed-in player. Use public player IDs for \`player\`, \`with\` and \`against\`.

## Modes and leaders

\`duel\` means 1v1, \`duo\` means 2v2, \`squad\` means 3v3 and bigger, and \`ffa\` means free-for-all. Tools also accept \`1v1\` through \`6v6\`. For \`profile\` and \`matches\`, use an exact team size to narrow a squad search. Other tools group 3v3 through 6v6 together. Typical values from \`benchmarks\` cover 2v2 through 6v6 together.

Use a CivUp leader ID such as \`rome-trajan\` or a Civ leader type such as \`LEADER_TRAJAN\`. In \`games\`, \`leader\` filters your seat. Add \`anyPlayer: true\` to include teammates and opponents. Leave \`leader\` out to include everyone. For \`leaders\`, select one leader to request a season or FFA details. Omit \`cursor\` and \`limit\` for an individual leader.

Some servers lack matchups or leader details. Missing values are \`null\`.

## Read a game

\`review\` analyzes the recording if needed. Find your slot in \`players\`. Players with the same known team number are teammates. Each value array follows \`checkpoints\`: turns 25, 50, 75 and the last turn, within the recording.

Ask \`turns\` for named metrics or \`events\` for what changed. Both accept \`players\`, an array of slots. Use \`benchmarks\` for typical values in similar games. Ask before using \`export\`: saves and optional logs can contain personal information.

If a game is missing, check \`leftOut\`. \`status.playing\` is true if Civ is open or a match is active, and null if CivUp can't tell. Search \`docs\` with up to 256 English letters, digits, spaces, underscores, hyphens or question marks. Use an empty query to browse.
`
