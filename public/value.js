// "Most valuable team": ranks teams by what they did in their matches.
//   Each win           +10
//   Winning margin     +1 per point of margin, up to 11 a match (a loss takes the same off)
//   Walkover           counts as a win, but no margin either way
//   Knockout champion  +5
// Byes and unplayed matches count for nothing. Ties go to more wins, then points scored minus conceded, then seed.
function rankTeamValue(tournament) {
  const rows = new Map(tournament.teams.map((team) => [team.id, { team, played: 0, wins: 0, diff: 0, margin: 0, champion: false, score: 0 }]));
  for (const round of tournament.rounds) {
    for (const match of round.matches) {
      if (match.status !== "completed" || !match.teamA || !match.teamB) continue;
      const winner = rows.get(match.winnerTeamId);
      const loser = rows.get(match.winnerTeamId === match.teamA.id ? match.teamB.id : match.teamA.id);
      if (!winner || !loser) continue;
      winner.played += 1;
      loser.played += 1;
      winner.wins += 1;
      if (!match.forfeit) {
        const diff = Math.abs(match.scoreA - match.scoreB);
        winner.diff += diff;
        loser.diff -= diff;
        winner.margin += Math.min(diff, 11);
        loser.margin -= Math.min(diff, 11);
      }
    }
  }
  const final = tournament.rounds.at(-1)?.matches[0];
  if (["single_elimination", "reseeded_knockout"].includes(tournament.format) && tournament.status === "completed" && final?.winnerTeamId) {
    rows.get(final.winnerTeamId).champion = true;
  }
  for (const row of rows.values()) row.score = row.wins * 10 + row.margin + (row.champion ? 5 : 0);
  return [...rows.values()].filter((row) => row.played > 0 || row.champion)
    .sort((a, b) => b.score - a.score || b.wins - a.wins || b.diff - a.diff || a.team.seed - b.team.seed);
}
