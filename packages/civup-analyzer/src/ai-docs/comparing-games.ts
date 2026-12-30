export default `# Comparing games

\`benchmarks\` uses Online speed. Supply a specific \`mode\` and a list of \`metrics\`. Each metric describes its comparison in \`games\`. A returned \`leader\` of \`*\` means all leaders. A null mode means several modes were pooled for that leader.

\`army\` defaults to \`all\`. With \`all\`, CivUp tries the leader in this mode, then the leader across modes, then everyone in this mode. \`freesim\` selects players who hadn't lost a city by that turn. \`war\` selects the half of each leader's games with the bigger army on that turn. If the leader sample runs out, the comparison uses everyone in the same mode and group. A big army alone doesn't prove a player was fighting.

\`p50\` is the median. The middle half of the sample lies between \`p25\` and \`p75\`. In both \`benchmarks\` and \`review.gaps\`, \`n\` counts player seats. Several players from the same match can each count toward \`n\`. A comparison needs at least ten seats. Check \`games\` and \`n\` before comparing two turns.

\`review.gaps\` shows the strongest positive and negative differences from similar games. \`difference\` is your value minus the median. For a milestone, fewer turns is better: a difference of +4 means you reached it four turns later. \`builderChargesUsed\` covers the ten turns ending on the listed turn.
`
