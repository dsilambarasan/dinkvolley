// League formats: schedules, groupings and standings. Pure functions, no database access.

const formatInfo = {
  single_elimination: { label: "Single elimination", playoffs: false },
  reseeded_knockout: { label: "Re-seeded knockout (points difference)", playoffs: false },
  round_robin: { label: "Round robin", playoffs: true },
  round_robin_groups: { label: "Skill-grouped round robin", playoffs: true },
  mixed_doubles: { label: "Mixed doubles round robin", playoffs: false, individuals: true },
  team_league: { label: "Team league", playoffs: true },
  ladder: { label: "Ladder league", playoffs: false, openEnded: true },
  skills_draw: { label: "Skills draw", playoffs: false, openEnded: true, individuals: true }
};
const formatNames = Object.keys(formatInfo);

// Sensible defaults for options the source material leaves open. Organizers can change them when creating the tournament.
function readSettings(format, input = {}) {
  const whole = (value, min, max, fallback) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
  };
  const settings = {};
  if (formatInfo[format].playoffs) settings.playoffSize = [0, 2, 4, 8].includes(Number(input.playoffSize)) ? Number(input.playoffSize) : 0;
  if (format === "round_robin_groups") settings.groups = whole(input.groups, 2, 8, 2);
  if (format === "team_league") settings.gamesPerFixture = whole(input.gamesPerFixture, 1, 5, 3);
  if (format === "ladder") settings.challengeRange = whole(input.challengeRange, 1, 5, 3);
  return settings;
}

// Circle method: every entry meets every other once. null means a bye.
function circleSchedule(entries) {
  const rotation = [...entries];
  if (rotation.length % 2 === 1) rotation.push(null);
  const rounds = [];
  for (let round = 0; round < rotation.length - 1; round++) {
    const pairs = [];
    for (let index = 0; index < rotation.length / 2; index++) {
      pairs.push([rotation[index], rotation[rotation.length - 1 - index]]);
    }
    rounds.push(pairs);
    const [fixed, ...moving] = rotation;
    moving.unshift(moving.pop());
    rotation.splice(0, rotation.length, fixed, ...moving);
  }
  return rounds;
}

// Splits entries (strongest first) into contiguous skill groups of near-equal size.
function skillGroups(entries, groupCount) {
  const count = Math.max(1, Math.min(groupCount, Math.floor(entries.length / 2)));
  const base = Math.floor(entries.length / count);
  const extra = entries.length % count;
  const groups = [];
  let start = 0;
  for (let index = 0; index < count; index++) {
    const size = base + (index < extra ? 1 : 0);
    groups.push(entries.slice(start, start + size));
    start += size;
  }
  return groups;
}

// Mixed doubles: in round r man i partners woman (i + r) mod n, so everyone partners everyone once.
// Partnerships are then matched against each other, in an order that changes each round.
function mixedRounds(men, women) {
  const count = men.length;
  const rounds = [];
  for (let round = 0; round < count; round++) {
    const pairs = men.map((man, index) => [man, women[(index + round) % count]]);
    const ordered = pairs.map((_, index) => pairs[(index + round) % count]);
    const matches = [];
    for (let index = 0; index + 1 < ordered.length; index += 2) matches.push([ordered[index], ordered[index + 1]]);
    if (ordered.length % 2 === 1) matches.push([ordered[ordered.length - 1], null]);
    rounds.push(matches);
  }
  return rounds;
}

// Skills draw: sort by rating and cut into brackets of four. Each bracket plays three doubles games with a new partner each time.
// A bracket of 3 plays singles round robin, 2 play one singles game, 1 sits out.
function skillBrackets(entries) {
  const sorted = [...entries].sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.seed - b.seed);
  const brackets = [];
  let left = sorted;
  while (left.length >= 4 && left.length !== 5) {
    brackets.push(left.slice(0, 4));
    left = left.slice(4);
  }
  if (left.length === 5) {
    brackets.push(left.slice(0, 3), left.slice(3));
    left = [];
  }
  if (left.length) brackets.push(left);
  return brackets;
}

// Games of one bracket as [sideA, sideB]; a side is a list of one or two entries.
function bracketGames(bracket) {
  const [a, b, c, d] = bracket;
  if (bracket.length === 4) return [[[a, d], [b, c]], [[a, c], [b, d]], [[a, b], [c, d]]];
  if (bracket.length === 3) return [[[a], [b]], [[a], [c]], [[b], [c]]];
  if (bracket.length === 2) return [[[a], [b]]];
  return [];
}

const isPlayed = (match) => match.status === "completed" && match.teamA && match.teamB;

// Standings for entries that play as a team (round robin, groups, team league).
function teamStandings(teams, rounds, format, settings = {}) {
  const stats = new Map(teams.map((team) => [team.id, {
    teamId: team.id, name: team.name, players: team.players, group: team.groupNo ?? null,
    played: 0, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0, fixturePoints: 0
  }]));
  const fixtures = new Map();
  for (const round of rounds) {
    if (round.stage === "playoff") continue;
    for (const match of round.matches) {
      if (!isPlayed(match) || !stats.has(match.teamA.id) || !stats.has(match.teamB.id)) continue;
      const a = stats.get(match.teamA.id);
      const b = stats.get(match.teamB.id);
      a.played++; b.played++;
      a.pointsFor += match.scoreA; a.pointsAgainst += match.scoreB;
      b.pointsFor += match.scoreB; b.pointsAgainst += match.scoreA;
      const winner = match.winnerTeamId === match.teamA.id ? a : b;
      const loser = winner === a ? b : a;
      winner.wins++; loser.losses++;
      if (match.fixtureNo != null) {
        const key = `${round.id}:${match.fixtureNo}`;
        const entry = fixtures.get(key) ?? { a: match.teamA.id, b: match.teamB.id, aWins: 0, bWins: 0, games: 0 };
        entry.games++;
        if (winner === a) entry.aWins++; else entry.bWins++;
        fixtures.set(key, entry);
      }
    }
  }
  if (format === "team_league") {
    // A fixture is counted once all of its games are in: 2 points for the win, 1 each for a tie.
    const expected = settings.gamesPerFixture ?? 3;
    for (const fixture of fixtures.values()) {
      if (fixture.games < expected) continue;
      const a = stats.get(fixture.a);
      const b = stats.get(fixture.b);
      if (fixture.aWins > fixture.bWins) a.fixturePoints += 2;
      else if (fixture.bWins > fixture.aWins) b.fixturePoints += 2;
      else { a.fixturePoints += 1; b.fixturePoints += 1; }
    }
  }
  const list = [...stats.values()].map((entry) => ({
    ...entry,
    diff: entry.pointsFor - entry.pointsAgainst,
    points: format === "team_league" ? entry.fixturePoints : entry.wins
  }));
  const order = (a, b) =>
    b.points - a.points || (b.wins - b.losses) - (a.wins - a.losses) || b.diff - a.diff || b.pointsFor - a.pointsFor || a.name.localeCompare(b.name);
  if (format === "round_robin_groups") {
    return list.sort((a, b) => (a.group ?? 0) - (b.group ?? 0) || order(a, b));
  }
  return list.sort(order);
}

// Standings per person, for formats where partners change (mixed doubles, skills draw).
function playerStandings(rounds) {
  const stats = new Map();
  const stat = (name) => {
    if (!stats.has(name)) stats.set(name, { name, played: 0, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0 });
    return stats.get(name);
  };
  for (const round of rounds) {
    for (const match of round.matches) {
      if (!isPlayed(match)) continue;
      const aWon = match.winnerTeamId === match.teamA.id;
      for (const [side, own, other, won] of [[match.teamA, match.scoreA, match.scoreB, aWon], [match.teamB, match.scoreB, match.scoreA, !aWon]]) {
        for (const name of side.players) {
          const entry = stat(name);
          entry.played++;
          if (won) entry.wins++; else entry.losses++;
          entry.pointsFor += own; entry.pointsAgainst += other;
        }
      }
    }
  }
  return [...stats.values()]
    .map((entry) => ({ ...entry, diff: entry.pointsFor - entry.pointsAgainst, points: entry.wins }))
    .sort((a, b) => b.wins - a.wins || b.diff - a.diff || b.pointsFor - a.pointsFor || a.name.localeCompare(b.name));
}

// Re-seeded knockout: ranks the teams still in by points difference over every game they have played so far,
// then pairs best with worst (1 v last, 2 v second last, ...). Ties go to more points scored, then the original seed.
function reseedPairs(teams, rounds, survivorIds) {
  const stats = new Map(teams.map((team) => [team.id, { team, diff: 0, pointsFor: 0 }]));
  for (const round of rounds) {
    for (const match of round.matches) {
      if (!isPlayed(match)) continue;
      const a = stats.get(match.teamA.id);
      const b = stats.get(match.teamB.id);
      if (a) { a.diff += match.scoreA - match.scoreB; a.pointsFor += match.scoreA; }
      if (b) { b.diff += match.scoreB - match.scoreA; b.pointsFor += match.scoreB; }
    }
  }
  const ranked = survivorIds.map((id) => stats.get(id)).filter(Boolean)
    .sort((x, y) => y.diff - x.diff || y.pointsFor - x.pointsFor || x.team.seed - y.team.seed);
  const pairs = [];
  for (let index = 0; index < ranked.length / 2; index++) {
    pairs.push([ranked[index], ranked[ranked.length - 1 - index]]);
  }
  return pairs.map(([x, y]) => ({ a: x.team.id, b: y.team.id, rankA: ranked.indexOf(x) + 1, rankB: ranked.indexOf(y) + 1 }));
}

// Sizes the playoff bracket: the requested size, shrunk to a power of two that the teams can fill.
function playoffBracketSize(requested, teamCount) {
  let size = requested;
  while (size > 2 && size > teamCount) size /= 2;
  return size >= 2 && size <= teamCount ? size : 0;
}

module.exports = { reseedPairs, formatInfo, formatNames, readSettings, circleSchedule, skillGroups, mixedRounds, skillBrackets, bracketGames, teamStandings, playerStandings, playoffBracketSize };
