require("dotenv").config();

const path = require("node:path");
const { readFile, stat } = require("node:fs/promises");
const express = require("express");
const { Pool } = require("pg");
const { createAuth, hashPassword, verifyPassword } = require("./auth");
const { createProfileRouter } = require("./profile");
const { createMailer, resetEmail, welcomeEmail, passwordChangedEmail, joinRequestEmail, joinDecisionEmail, notify } = require("./mail");
const { createContactRouter } = require("./contact");
const { createBoardRouter } = require("./board");
const { createHomeRouter } = require("./home");
const { createAdminRouter } = require("./admin");
const { createLadderRouter } = require("./ladder");
const { createSuperRouter } = require("./superadmin");
const { createCasualRouter } = require("./casual");
const formats = require("./formats");

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required. Copy .env.example to .env and configure it.");
  process.exit(1);
}

const app = express();
// Behind Nginx or Caddy on the same machine, take the visitor's address from the proxy (login limits are per address).
app.set("trust proxy", "loopback");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const port = Number(process.env.PORT) || 3000;
const tournamentFormats = formats.formatNames;
const tournamentCategories = ["recreational", "competitive"];
const validId = (id) => typeof id === "string" && /^\d+$/.test(id);

app.use(express.json({ limit: "16kb" }));

// Optional DUPR rating. Empty means none; returns undefined when the value is not on DUPR's 2.000 to 8.000 scale.
function readDupr(value) {
  if (value === undefined || value === null || value === "") return null;
  const rating = typeof value === "string" && /^\d(\.\d{1,3})?$/.test(value.trim()) ? Number(value) : value;
  return typeof rating === "number" && rating >= 2 && rating <= 8 ? rating : undefined;
}
const duprError = { error: "DUPR rating must be between 2.000 and 8.000, or left empty." };

// Optional YYYY-MM-DD dates. Returns an error message, or the two values to store.
function readDates(body) {
  const dates = [body?.startDate || null, body?.endDate || null];
  const isDate = (value) => typeof value === "string" && /^20\d\d-\d\d-\d\d$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
  if (dates.some((value) => value !== null && !isDate(value))) return { error: "Enter valid dates." };
  if (dates[1] && !dates[0]) return { error: "Add a start date before the end date." };
  if (dates[1] && dates[1] < dates[0]) return { error: "The end date cannot be before the start date." };
  return { dates };
}

const appUrl = (process.env.APP_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
const mailer = createMailer(process.env, appUrl);
const auth = createAuth(pool, {
  appUrl,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
  mailer,
  emails: { reset: resetEmail, welcome: welcomeEmail, passwordChanged: passwordChangedEmail, joinRequest: joinRequestEmail, notify }
});
const emailTools = { mailer, appUrl, emails: { welcome: welcomeEmail, passwordChanged: passwordChangedEmail, joinDecision: joinDecisionEmail, notify } };

// Reject changes sent from other websites.
app.use((request, response, next) => {
  const origin = request.headers.origin;
  if (!["GET", "HEAD"].includes(request.method) && origin && URL.parse(origin)?.host !== request.headers.host) {
    response.status(403).json({ error: "Request blocked." });
    return;
  }
  next();
});

async function getTournamentDetails(db, tournamentId) {
  const { rows: tournamentRows } = await db.query(
    `SELECT id::text AS id, name, format, status, created_at AS "createdAt",
            started_at AS "startedAt", completed_at AS "completedAt",
            is_public AS "isPublic", venue, latitude, longitude,
            start_date::text AS "startDate", end_date::text AS "endDate", category, settings
     FROM tournaments WHERE id = $1`,
    [tournamentId]
  );
  const tournament = tournamentRows[0];
  if (!tournament) return null;

  const { rows: teams } = await db.query(
    `SELECT id::text AS id, name, players, seed, gender, group_no AS "groupNo", position
     FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry' ORDER BY seed`,
    [tournamentId]
  );
  const { rows: rounds } = await db.query(
    `SELECT id::text AS id, round_number AS number, label, status, stage
     FROM tournament_rounds WHERE tournament_id = $1 ORDER BY round_number`,
    [tournamentId]
  );
  const { rows: matches } = await db.query(
    `SELECT m.id::text AS id, m.round_id::text AS "roundId",
            m.match_number AS number, m.status,
            m.score_a AS "scoreA", m.score_b AS "scoreB", m.serving, m.forfeit,
            m.fixture_no AS "fixtureNo", m.label, m.players_a AS "playersA", m.players_b AS "playersB",
            m.winner_team_id::text AS "winnerTeamId",
            winner.name AS "winnerName",
            a.id::text AS "teamAId", a.name AS "teamAName", a.players AS "teamAPlayers",
            b.id::text AS "teamBId", b.name AS "teamBName", b.players AS "teamBPlayers"
     FROM tournament_matches m
     LEFT JOIN tournament_teams a ON a.id = m.team_a_id
     LEFT JOIN tournament_teams b ON b.id = m.team_b_id
     LEFT JOIN tournament_teams winner ON winner.id = m.winner_team_id
     WHERE m.tournament_id = $1
     ORDER BY m.round_id, m.match_number`,
    [tournamentId]
  );

  const { rows: roster } = await db.query(
    "SELECT id::text AS id, name, dupr::text AS dupr FROM tournament_players WHERE tournament_id = $1 ORDER BY LOWER(name)",
    [tournamentId]
  );
  const teamOf = new Map(teams.flatMap((team) => team.players.map((player) => [player.toLowerCase(), team.name])));

  const { rows: organizers } = await db.query(
    `SELECT u.id::text AS id, u.name FROM tournament_organizers o JOIN users u ON u.id = o.user_id
     WHERE o.tournament_id = $1 ORDER BY LOWER(u.name)`,
    [tournamentId]
  );

  const matchesByRound = new Map();
  for (const match of matches) {
    const roundMatches = matchesByRound.get(match.roundId) ?? [];
    roundMatches.push({
      id: match.id,
      number: match.number,
      status: match.status,
      scoreA: match.scoreA,
      scoreB: match.scoreB,
      serving: match.serving,
      forfeit: match.forfeit,
      fixtureNo: match.fixtureNo,
      label: match.label,
      winnerTeamId: match.winnerTeamId,
      winnerName: match.winnerName,
      teamA: match.teamAId ? { id: match.teamAId, name: match.teamAName, players: match.teamAPlayers, lineup: match.playersA } : null,
      teamB: match.teamBId ? { id: match.teamBId, name: match.teamBName, players: match.teamBPlayers, lineup: match.playersB } : null
    });
    matchesByRound.set(match.roundId, roundMatches);
  }

  const fullRounds = rounds.map((round) => ({
    ...round,
    matches: matchesByRound.get(round.id) ?? []
  }));
  const info = formats.formatInfo[tournament.format];
  const ladder = tournament.format === "ladder"
    ? teams.filter((team) => team.position != null).sort((a, b) => a.position - b.position)
    : undefined;
  return {
    ...tournament,
    teams,
    organizers,
    playerCount: roster.length,
    roster: roster.map((player) => ({ ...player, teamName: teamOf.get(player.name.toLowerCase()) ?? null })),
    rounds: fullRounds,
    ladder,
    standings: ["round_robin_groups", "team_league"].includes(tournament.format)
      ? formats.teamStandings(teams, fullRounds, tournament.format, tournament.settings)
      : undefined,
    playerStandings: info.individuals ? formats.playerStandings(fullRounds) : undefined
  };
}

function seedOrder(size) {
  let seeds = [1, 2];
  while (seeds.length < size) {
    const nextSize = seeds.length * 2;
    seeds = seeds.flatMap((seed) => [seed, nextSize + 1 - seed]);
  }
  return seeds;
}

function roundLabel(format, roundNumber, roundCount) {
  if (format === "round_robin") return `Round ${roundNumber}`;
  if (roundNumber === roundCount) return "Final";
  if (roundNumber === roundCount - 1) return "Semi-finals";
  if (roundNumber === roundCount - 2) return "Quarter-finals";
  return `Round of ${2 ** (roundCount - roundNumber + 1)}`;
}

async function addProfiles(db, tournamentId, players) {
  await db.query(
    `INSERT INTO players (club_id, name) SELECT t.club_id, p FROM tournaments t, unnest($2::text[]) AS p
     WHERE t.id = $1 ON CONFLICT DO NOTHING`,
    [tournamentId, players]
  );
}

async function addToRoster(db, tournamentId, players) {
  await addProfiles(db, tournamentId, players);
  await db.query(
    "INSERT INTO tournament_players (tournament_id, name) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING",
    [tournamentId, players]
  );
}

async function insertTournamentMatch(db, tournamentId, roundId, matchNumber, teamAId, teamBId, status, winnerTeamId = null) {
  await db.query(
    `INSERT INTO tournament_matches
       (tournament_id, round_id, match_number, team_a_id, team_b_id, status, winner_team_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [tournamentId, roundId, matchNumber, teamAId, teamBId, status, winnerTeamId]
  );
}

app.get("/api/health", async (_request, response, next) => {
  try {
    await pool.query("SELECT 1");
    response.json({ status: "ok", database: "connected" });
  } catch (error) {
    next(error);
  }
});

app.use(auth.router);
app.use("/api/contact", createContactRouter({ mailer, to: process.env.CONTACT_TO || "support@dinkvolley.com", appUrl }));

// The donate button only appears when an https link is configured.
const donateUrl = URL.parse(process.env.DONATE_URL || "");
app.get("/api/config", (_request, response) => {
  response.json({ donateUrl: donateUrl?.protocol === "https:" ? donateUrl.href : null });
});
app.use(["/api/players", "/api/tournaments", "/api/match", "/api/games"], auth.requireAuth, auth.requireClub);
app.use("/api/casual", auth.requireAuth, createCasualRouter(pool));
app.use("/api/admin", auth.requireAuth, auth.requireClub, createAdminRouter(pool, emailTools));
app.use("/api/board", auth.requireAuth, auth.requireClub, createBoardRouter(pool));
app.use("/api/ladder", auth.requireAuth, auth.requireClub, createLadderRouter(pool));
app.use("/api/profile", auth.requireAuth, createProfileRouter(pool, { hashPassword, verifyPassword, ...emailTools }));
app.use("/api/super", auth.requireAuth, createSuperRouter(pool, hashPassword, emailTools));
app.use("/api/home", auth.requireAuth, createHomeRouter(pool, getTournamentDetails));

// Members of the club can view a tournament. Only its organizers and the club's admins can change it.
app.use("/api/tournaments/:tournamentId", async (request, response, next) => {
  const { tournamentId } = request.params;
  if (!validId(tournamentId) || tournamentId.length > 18) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }
  const { rows } = await pool.query(
    `SELECT m.role = 'admin' OR EXISTS (
       SELECT 1 FROM tournament_organizers o WHERE o.tournament_id = t.id AND o.user_id = m.user_id
     ) AS "canManage"
     FROM tournaments t JOIN memberships m ON m.club_id = t.club_id
     WHERE t.id = $1 AND m.user_id = $2`,
    [tournamentId, request.session.userId]
  );
  if (!rows[0]) {
    response.status(404).json({ error: "Tournament not found." });
    return;
  }
  if (request.method !== "GET" && !rows[0].canManage) {
    response.status(403).json({ error: "Only an organizer of this tournament or a club admin can change it." });
    return;
  }
  next();
});

app.get("/api/players", async (request, response, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, name, skill_level AS \"skillLevel\", rating FROM players WHERE club_id = $1 ORDER BY id",
      [request.session.clubId]
    );
    response.json(rows);
  } catch (error) {
    next(error);
  }
});

app.get("/api/tournaments", async (request, response, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT t.id::text AS id, t.name, t.format, t.status, t.category,
              t.start_date::text AS "startDate", t.end_date::text AS "endDate",
              t.created_at AS "createdAt",
              COUNT(team.id)::int AS "teamCount",
              COALESCE(SUM(cardinality(team.players)), 0)::int AS "playerCount"
       FROM tournaments t
       LEFT JOIN tournament_teams team ON team.tournament_id = t.id
       WHERE t.club_id = $1
       GROUP BY t.id
       ORDER BY t.created_at DESC, t.id DESC`,
      [request.session.clubId]
    );
    response.json(rows);
  } catch (error) {
    next(error);
  }
});

app.post("/api/tournaments", async (request, response, next) => {
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  const format = request.body?.format;
  if (!name || name.length > 80 || !tournamentFormats.includes(format)) {
    response.status(400).json({ error: "Enter a tournament name and choose a valid format." });
    return;
  }

  const category = request.body?.category;
  if (!tournamentCategories.includes(category)) {
    response.status(400).json({ error: "Choose recreational or competitive." });
    return;
  }

  const { dates, error: dateError } = readDates(request.body);
  if (dateError) {
    response.status(400).json({ error: dateError });
    return;
  }

  try {
    const { rows } = await pool.query(
      `WITH created AS (
         INSERT INTO tournaments (name, format, club_id, start_date, end_date, category, settings)
         VALUES ($1, $2, $3, $4, $5, $7, $8)
         RETURNING id, name, format, status, created_at, start_date, end_date
       ), organizer AS (
         INSERT INTO tournament_organizers (tournament_id, user_id) SELECT id, $6 FROM created
       )
       SELECT id::text AS id, name, format, status, created_at AS "createdAt",
              start_date::text AS "startDate", end_date::text AS "endDate" FROM created`,
      [name, format, request.session.clubId, ...dates, request.session.userId, category, JSON.stringify(formats.readSettings(format, request.body?.settings))]
    );
    response.status(201).json(await getTournamentDetails(pool, rows[0].id));
  } catch (error) {
    next(error);
  }
});

// Team league: the organizer picks who plays each game, from each team's players. Until the game is finished.
app.put("/api/tournaments/:tournamentId/matches/:matchId/players", async (request, response, next) => {
  const { tournamentId, matchId } = request.params;
  const { playersA, playersB } = request.body ?? {};
  const list = (value) => Array.isArray(value) && value.length <= 2 && value.every((name) => typeof name === "string");
  if (!validId(matchId) || !list(playersA) || !list(playersB)) {
    response.status(400).json({ error: "Choose up to two players for each side." });
    return;
  }
  try {
    const { rows } = await pool.query(
      `SELECT m.status, t.status AS "tournamentStatus", t.format, a.players AS "rosterA", b.players AS "rosterB"
       FROM tournament_matches m
       JOIN tournaments t ON t.id = m.tournament_id
       LEFT JOIN tournament_teams a ON a.id = m.team_a_id
       LEFT JOIN tournament_teams b ON b.id = m.team_b_id
       WHERE m.id = $1 AND m.tournament_id = $2`,
      [matchId, tournamentId]
    );
    const match = rows[0];
    if (!match) {
      response.status(404).json({ error: "Match not found." });
      return;
    }
    if (match.format !== "team_league" || !match.rosterA || !match.rosterB) {
      response.status(409).json({ error: "Players can be chosen for team league games between two teams." });
      return;
    }
    if (!["ready", "in_progress"].includes(match.tournamentStatus) || !["pending", "waiting"].includes(match.status)) {
      response.status(409).json({ error: "The players can only be changed before the game is finished." });
      return;
    }
    const valid = (chosen, roster) => new Set(chosen).size === chosen.length && chosen.every((name) => roster.includes(name));
    if (!valid(playersA, match.rosterA) || !valid(playersB, match.rosterB)) {
      response.status(400).json({ error: "Players must come from the team's own player list." });
      return;
    }
    await pool.query(
      "UPDATE tournament_matches SET players_a = $1, players_b = $2 WHERE id = $3",
      [playersA.length ? playersA : null, playersB.length ? playersB : null, matchId]
    );
    response.json(await getTournamentDetails(pool, tournamentId));
  } catch (error) {
    next(error);
  }
});

// Format options (games per fixture, playoffs, groups, challenge range) can change until the tournament starts.
// A finalized draw is rebuilt with the new options.
app.put("/api/tournaments/:tournamentId/settings", async (request, response, next) => {
  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT id::text AS id, format, status, settings FROM tournaments WHERE id = $1 FOR UPDATE", [request.params.tournamentId]);
    const tournament = rows[0];
    if (!tournament || !["draft", "ready"].includes(tournament.status)) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Options can only be changed before the tournament starts." });
      return;
    }
    tournament.settings = formats.readSettings(tournament.format, { ...tournament.settings, ...(request.body ?? {}) });
    await client.query("UPDATE tournaments SET settings = $1 WHERE id = $2", [JSON.stringify(tournament.settings), tournament.id]);
    if (tournament.status === "ready") {
      await client.query("DELETE FROM tournament_rounds WHERE tournament_id = $1", [tournament.id]);
      await client.query("DELETE FROM tournament_teams WHERE tournament_id = $1 AND kind = 'pair'", [tournament.id]);
      await client.query("UPDATE tournament_teams SET group_no = NULL, position = NULL WHERE tournament_id = $1", [tournament.id]);
      const { rows: teams } = await client.query(
        "SELECT id::text AS id, name, players, gender, seed FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry' ORDER BY seed",
        [tournament.id]
      );
      const problem = await buildDraw(client, tournament, teams);
      if (problem) {
        await client.query("ROLLBACK");
        response.status(409).json({ error: problem });
        return;
      }
    }
    const details = await getTournamentDetails(client, tournament.id);
    await client.query("COMMIT");
    response.json(details);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Removes the tournament with its teams, rounds, results, roster and discussion. Organizers and club admins only (checked above).
app.delete("/api/tournaments/:tournamentId", async (request, response, next) => {
  try {
    const { rowCount } = await pool.query("DELETE FROM tournaments WHERE id = $1", [request.params.tournamentId]);
    if (!rowCount) {
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    response.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/tournaments/:tournamentId", async (request, response, next) => {
  const { tournamentId } = request.params;
  if (!validId(tournamentId)) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }

  try {
    const tournament = await getTournamentDetails(pool, tournamentId);
    if (!tournament) {
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    response.json(tournament);
  } catch (error) {
    next(error);
  }
});

// People the club already knows who are not in this tournament yet: members first, then other players.
app.get("/api/tournaments/:tournamentId/candidates", async (request, response) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (LOWER(known.name)) known.name, known.member
     FROM (
       SELECT u.name, TRUE AS member, m.club_id FROM club_members m JOIN users u ON u.id = m.user_id
       UNION ALL SELECT name, FALSE, club_id FROM players
     ) known JOIN tournaments t ON t.club_id = known.club_id AND t.id = $1
     WHERE POSITION(',' IN known.name) = 0
       AND NOT EXISTS (SELECT 1 FROM tournament_players p WHERE p.tournament_id = t.id AND LOWER(p.name) = LOWER(known.name))
     ORDER BY LOWER(known.name), known.member DESC`,
    [request.params.tournamentId]
  );
  response.json(rows);
});

app.post("/api/tournaments/:tournamentId/players", async (request, response) => {
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  // Commas separate players in the team form, so a name cannot contain one.
  if (!name || name.length > 50 || name.includes(",")) {
    response.status(400).json({ error: "Enter a player name of up to 50 characters, without commas." });
    return;
  }
  const dupr = readDupr(request.body?.dupr);
  if (dupr === undefined) {
    response.status(400).json(duprError);
    return;
  }
  const { rowCount } = await pool.query(
    "INSERT INTO tournament_players (tournament_id, name, dupr) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [request.params.tournamentId, name, dupr]
  );
  if (!rowCount) {
    response.status(409).json({ error: `${name} is already in this tournament.` });
    return;
  }
  await addProfiles(pool, request.params.tournamentId, [name]);
  response.status(201).json(await getTournamentDetails(pool, request.params.tournamentId));
});

app.put("/api/tournaments/:tournamentId/players/:playerId", async (request, response) => {
  const { tournamentId, playerId } = request.params;
  const dupr = readDupr(request.body?.dupr);
  if (!validId(playerId) || playerId.length > 18 || dupr === undefined) {
    response.status(400).json(duprError);
    return;
  }
  const { rowCount } = await pool.query(
    "UPDATE tournament_players SET dupr = $1 WHERE id = $2 AND tournament_id = $3",
    [dupr, playerId, tournamentId]
  );
  if (!rowCount) {
    response.status(404).json({ error: "Player not found." });
    return;
  }
  response.json(await getTournamentDetails(pool, tournamentId));
});

app.delete("/api/tournaments/:tournamentId/players/:playerId", async (request, response) => {
  const { tournamentId, playerId } = request.params;
  if (!validId(playerId) || playerId.length > 18) {
    response.status(400).json({ error: "Player ID is invalid." });
    return;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM tournament_players p WHERE p.id = $1 AND p.tournament_id = $2 AND NOT EXISTS (
       SELECT 1 FROM tournament_teams t, unnest(t.players) AS member
       WHERE t.tournament_id = p.tournament_id AND LOWER(member) = LOWER(p.name))`,
    [playerId, tournamentId]
  );
  if (!rowCount) {
    response.status(409).json({ error: "Take this player off their team before removing them." });
    return;
  }
  response.json(await getTournamentDetails(pool, tournamentId));
});

app.post("/api/tournaments/:tournamentId/organizers", async (request, response) => {
  const userId = String(request.body?.userId ?? "");
  if (!validId(userId) || userId.length > 18) {
    response.status(400).json({ error: "Choose a club member." });
    return;
  }
  // Only registered members of the tournament's club can organize it.
  const { rows } = await pool.query(
    `SELECT 1 FROM tournaments t JOIN club_members m ON m.club_id = t.club_id WHERE t.id = $1 AND m.user_id = $2`,
    [request.params.tournamentId, userId]
  );
  if (!rows[0]) {
    response.status(404).json({ error: "That person is not a member of this club." });
    return;
  }
  await pool.query(
    "INSERT INTO tournament_organizers (tournament_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [request.params.tournamentId, userId]
  );
  response.json(await getTournamentDetails(pool, request.params.tournamentId));
});

app.delete("/api/tournaments/:tournamentId/organizers/:userId", async (request, response) => {
  const { tournamentId, userId } = request.params;
  if (!validId(userId) || userId.length > 18) {
    response.status(400).json({ error: "Organizer is invalid." });
    return;
  }
  await pool.query("DELETE FROM tournament_organizers WHERE tournament_id = $1 AND user_id = $2", [tournamentId, userId]);
  response.json(await getTournamentDetails(pool, tournamentId));
});

app.put("/api/tournaments/:tournamentId/dates", async (request, response) => {
  const { dates, error } = readDates(request.body);
  if (error) {
    response.status(400).json({ error });
    return;
  }
  const category = request.body?.category || null;
  if (category !== null && !tournamentCategories.includes(category)) {
    response.status(400).json({ error: "Choose recreational or competitive." });
    return;
  }
  // An omitted category keeps the current one.
  await pool.query(
    "UPDATE tournaments SET start_date = $1, end_date = $2, category = COALESCE($4, category) WHERE id = $3",
    [...dates, request.params.tournamentId, category]
  );
  response.json(await getTournamentDetails(pool, request.params.tournamentId));
});

app.put("/api/tournaments/:tournamentId/listing", async (request, response) => {
  const { isPublic, latitude = null, longitude = null } = request.body ?? {};
  const venue = typeof request.body?.venue === "string" ? request.body.venue.trim() : "";
  const validCoordinate = (value, limit) => Number.isFinite(value) && Math.abs(value) <= limit;
  const hasLocation = validCoordinate(latitude, 90) && validCoordinate(longitude, 180);
  if (typeof isPublic !== "boolean" || venue.length > 80 || (!hasLocation && (latitude !== null || longitude !== null))) {
    response.status(400).json({ error: "Listing details are invalid." });
    return;
  }
  if (isPublic && !hasLocation) {
    response.status(400).json({ error: "Add the venue location before showing this tournament nearby." });
    return;
  }
  await pool.query(
    "UPDATE tournaments SET is_public = $1, venue = $2, latitude = $3, longitude = $4 WHERE id = $5",
    [isPublic, venue || null, latitude, longitude, request.params.tournamentId]
  );
  response.json(await getTournamentDetails(pool, request.params.tournamentId));
});

// Entries differ by format: team leagues take 4 to 8 players, mixed doubles and skills draws take one person each.
app.use("/api/tournaments/:tournamentId/teams", async (request, response, next) => {
  if (!["POST", "PUT"].includes(request.method)) return next();
  try {
    const { rows } = await pool.query("SELECT format FROM tournaments WHERE id = $1", [request.params.tournamentId]);
    const format = rows[0]?.format;
    request.tournamentFormat = format;
    request.maxPlayers = format === "team_league" ? 8 : 2;
    const body = request.body ?? {};
    if (formats.formatInfo[format]?.individuals && typeof body.name === "string") {
      body.players = [body.name.trim()];
    }
    if (format === "mixed_doubles" && !["M", "F"].includes(body.gender)) {
      response.status(400).json({ error: "Choose man or woman for each player in a mixed doubles tournament." });
      return;
    }
    if (format !== "mixed_doubles") delete body.gender;
    next();
  } catch (error) {
    next(error);
  }
});

app.post("/api/tournaments/:tournamentId/teams", async (request, response, next) => {
  const { tournamentId } = request.params;
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  const rawPlayers = request.body?.players ?? [];
  if (!validId(tournamentId)) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }
  if (
    !name ||
    name.length > 50 ||
    !Array.isArray(rawPlayers) ||
    rawPlayers.length > request.maxPlayers ||
    rawPlayers.some((player) => typeof player !== "string" || !player.trim() || player.trim().length > 50)
  ) {
    response.status(400).json({ error: `Enter a team name and up to ${request.maxPlayers} valid player names.` });
    return;
  }

  const players = rawPlayers.map((player) => player.trim());
  if (new Set(players.map((player) => player.toLowerCase())).size !== players.length) {
    response.status(400).json({ error: "A player can only be listed once on a team." });
    return;
  }

  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT status FROM tournaments WHERE id = $1 FOR UPDATE",
      [tournamentId]
    );
    if (!tournamentRows[0]) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (tournamentRows[0].status !== "draft") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Teams can only be added before the tournament starts." });
      return;
    }
    const { rows: countRows } = await client.query(
      "SELECT COUNT(*)::int AS count FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry'",
      [tournamentId]
    );
    if (countRows[0].count >= 32) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "A tournament can have at most 32 teams." });
      return;
    }
    const { rows: existingTeams } = await client.query(
      "SELECT players FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry'",
      [tournamentId]
    );
    const existingPlayers = new Set(
      existingTeams.flatMap((team) => team.players.map((player) => player.toLowerCase()))
    );
    const duplicatePlayer = players.find((player) => existingPlayers.has(player.toLowerCase()));
    if (duplicatePlayer) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: `${duplicatePlayer} is already assigned to a team in this tournament.` });
      return;
    }
    const { rows } = await client.query(
      `INSERT INTO tournament_teams (tournament_id, name, players, seed, gender)
       VALUES ($1, $2, $3, (SELECT COUNT(*) + 1 FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry'), $4)
       RETURNING id::text AS id, name, players, seed, gender`,
      [tournamentId, name, players, request.body.gender ?? null]
    );
    await addToRoster(client, tournamentId, players);
    await client.query("COMMIT");
    response.status(201).json(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      response.status(409).json({ error: "A team with that name already exists in this tournament." });
      return;
    }
    next(error);
  } finally {
    client.release();
  }
});

// Changes to one team. Allowed until the first match result is recorded.
async function changeTeam(request, response, next, work) {
  const { tournamentId, teamId } = request.params;
  if (!validId(teamId) || teamId.length > 18) {
    response.status(400).json({ error: "Team ID is invalid." });
    return;
  }
  const client = await pool.connect().catch(next);
  if (!client) return;
  const refuse = async (status, error) => {
    await client.query("ROLLBACK");
    response.status(status).json({ error });
  };
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT status FROM tournaments WHERE id = $1 FOR UPDATE", [tournamentId]);
    const { rows: results } = await client.query(
      "SELECT 1 FROM tournament_matches WHERE tournament_id = $1 AND status = 'completed' LIMIT 1",
      [tournamentId]
    );
    if (rows[0].status === "completed" || results.length) {
      await refuse(409, "Teams are locked after a match result has been recorded.");
      return;
    }
    const { rows: teams } = await client.query(
      "SELECT id::text AS id, players, seed FROM tournament_teams WHERE tournament_id = $1 AND kind = 'entry' ORDER BY seed",
      [tournamentId]
    );
    const team = teams.find((entry) => entry.id === teamId);
    if (!team) {
      await refuse(404, "Team not found.");
      return;
    }
    if (await work({ client, team, teams, status: rows[0].status, refuse }) === false) return;
    const details = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json(details);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      response.status(409).json({ error: "A team with that name already exists in this tournament." });
      return;
    }
    next(error);
  } finally {
    client.release();
  }
}

app.put("/api/tournaments/:tournamentId/teams/:teamId", async (request, response, next) => {
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  const rawPlayers = request.body?.players ?? [];
  if (
    !name ||
    name.length > 50 ||
    !Array.isArray(rawPlayers) ||
    rawPlayers.length > request.maxPlayers ||
    rawPlayers.some((player) => typeof player !== "string" || !player.trim() || player.trim().length > 50)
  ) {
    response.status(400).json({ error: `Enter a team name and up to ${request.maxPlayers} valid player names.` });
    return;
  }
  const players = rawPlayers.map((player) => player.trim());
  if (new Set(players.map((player) => player.toLowerCase())).size !== players.length) {
    response.status(400).json({ error: "A player can only be listed once on a team." });
    return;
  }

  await changeTeam(request, response, next, async ({ client, team, teams, refuse }) => {
    const taken = new Set(teams.filter((other) => other.id !== team.id)
      .flatMap((other) => other.players.map((player) => player.toLowerCase())));
    const duplicate = players.find((player) => taken.has(player.toLowerCase()));
    if (duplicate) {
      await refuse(409, `${duplicate} is already assigned to a team in this tournament.`);
      return false;
    }
    await client.query("UPDATE tournament_teams SET name = $1, players = $2, gender = COALESCE($4, gender) WHERE id = $3", [name, players, team.id, request.body.gender ?? null]);
    await addToRoster(client, request.params.tournamentId, players);
  });
});

app.delete("/api/tournaments/:tournamentId/teams/:teamId", async (request, response, next) => {
  await changeTeam(request, response, next, async ({ client, team, teams, status, refuse }) => {
    if (status !== "draft") {
      await refuse(409, "Choose \"Add or remove teams\" before removing a team.");
      return false;
    }
    await client.query("DELETE FROM tournament_teams WHERE id = $1", [team.id]);
    // Close the gap one seed at a time so seeds stay unique.
    for (const later of teams.filter((other) => other.seed > team.seed)) {
      await client.query("UPDATE tournament_teams SET seed = seed - 1 WHERE id = $1", [later.id]);
    }
  });
});

async function addRound(db, tournamentId, number, label, stage = "league") {
  const { rows } = await db.query(
    `INSERT INTO tournament_rounds (tournament_id, round_number, label, status, stage)
     VALUES ($1, $2, $3, 'waiting', $4) RETURNING id::text AS id`,
    [tournamentId, number, label, stage]
  );
  return rows[0].id;
}

// Matches of a round: [{a, b, label, fixture}]. In the first round a missing side is a bye; later rounds wait for their turn.
async function addMatches(db, tournamentId, roundId, matches, first) {
  for (const [index, match] of matches.entries()) {
    const a = match.a ?? null;
    const b = match.b ?? null;
    const status = !first ? "waiting" : a && b ? "pending" : a || b ? "bye" : "empty";
    await db.query(
      `INSERT INTO tournament_matches
         (tournament_id, round_id, match_number, team_a_id, team_b_id, status, winner_team_id, label, fixture_no)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [tournamentId, roundId, index + 1, a, b, status, status === "bye" ? a ?? b : null, match.label ?? null, match.fixture ?? null]
    );
  }
}

async function addPlayoffRounds(db, tournamentId, firstNumber, size) {
  const roundCount = Math.log2(size);
  for (let index = 0; index < roundCount; index++) {
    const roundId = await addRound(db, tournamentId, firstNumber + index, roundLabel("single_elimination", index + 1, roundCount), "playoff");
    await addMatches(db, tournamentId, roundId, Array.from({ length: size / 2 ** (index + 1) }, () => ({})), false);
  }
}

// A partnership made by the app for a format where partners change. Reused when the same two people meet again.
async function pairTeam(db, tournamentId, people, cache) {
  const key = people.map((person) => person.toLowerCase()).sort().join("|");
  if (cache.has(key)) return cache.get(key);
  const name = [...people].sort((x, y) => x.localeCompare(y)).join(" & ").slice(0, 50);
  const { rows } = await db.query(
    `INSERT INTO tournament_teams (tournament_id, name, players, seed, kind)
     VALUES ($1, $2, $3, 1000 + $4::int, 'pair') RETURNING id::text AS id`,
    [tournamentId, name, people, cache.size + 1]
  );
  cache.set(key, rows[0].id);
  return rows[0].id;
}

// Builds the rounds for the tournament's format. Returns a message when the entries do not suit the format.
async function buildDraw(db, tournament, teams) {
  const id = tournament.id;
  const settings = tournament.settings ?? {};
  const toMatch = ([a, b], extra = {}) => ({ a: a?.id ?? null, b: b?.id ?? null, ...extra });
  let leagueRounds = [];

  if (tournament.format === "single_elimination" || tournament.format === "reseeded_knockout") {
    const bracketSize = 2 ** Math.ceil(Math.log2(teams.length));
    const roundCount = Math.log2(bracketSize);
    const roundIds = [];
    for (let roundNumber = 1; roundNumber <= roundCount; roundNumber++) {
      roundIds.push(await addRound(db, id, roundNumber, roundLabel(tournament.format, roundNumber, roundCount)));
    }
    const teamsBySeed = new Map(teams.map((team) => [team.seed, team.id]));
    const seeds = seedOrder(bracketSize);
    const first = [];
    for (let index = 0; index < bracketSize / 2; index++) {
      first.push({ a: teamsBySeed.get(seeds[index * 2]), b: teamsBySeed.get(seeds[index * 2 + 1]) });
    }
    await addMatches(db, id, roundIds[0], first, true);
    for (let roundIndex = 1; roundIndex < roundCount; roundIndex++) {
      await addMatches(db, id, roundIds[roundIndex], Array.from({ length: bracketSize / 2 ** (roundIndex + 1) }, () => ({})), false);
    }
    return null;
  }

  if (tournament.format === "round_robin") {
    leagueRounds = formats.circleSchedule(teams).map((pairs) => pairs.map((pair) => toMatch(pair)));
  } else if (tournament.format === "round_robin_groups") {
    if (teams.length < 4) return "Add at least four teams to make skill groups.";
    // Strongest first by average DUPR when known, otherwise in seed order.
    const { rows: ratings } = await db.query("SELECT LOWER(name) AS name, dupr::float AS dupr FROM tournament_players WHERE tournament_id = $1 AND dupr IS NOT NULL", [id]);
    const duprOf = new Map(ratings.map((row) => [row.name, row.dupr]));
    const rating = (team) => {
      const known = team.players.map((player) => duprOf.get(player.toLowerCase())).filter((value) => value !== undefined);
      return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : -1;
    };
    const ranked = [...teams].sort((x, y) => rating(y) - rating(x) || x.seed - y.seed);
    const groups = formats.skillGroups(ranked, settings.groups ?? 2);
    const schedules = [];
    for (const [index, group] of groups.entries()) {
      await db.query("UPDATE tournament_teams SET group_no = $1 WHERE id = ANY($2::bigint[])", [index + 1, group.map((team) => team.id)]);
      const letter = String.fromCharCode(65 + index);
      schedules.push(formats.circleSchedule(group).map((pairs) => pairs.map((pair) => toMatch(pair, { label: `Group ${letter}` }))));
    }
    const roundCount = Math.max(...schedules.map((schedule) => schedule.length));
    leagueRounds = Array.from({ length: roundCount }, (_, index) => schedules.flatMap((schedule) => schedule[index] ?? []));
  } else if (tournament.format === "mixed_doubles") {
    const men = teams.filter((team) => team.gender === "M");
    const women = teams.filter((team) => team.gender === "F");
    if (men.length !== women.length || men.length < 2) {
      return `Mixed doubles needs the same number of men and women, at least two of each. You have ${men.length} men and ${women.length} women.`;
    }
    const cache = new Map();
    for (const round of formats.mixedRounds(men, women)) {
      const matches = [];
      for (const [left, right] of round) {
        const a = await pairTeam(db, id, [left[0].name, left[1].name], cache);
        const b = right ? await pairTeam(db, id, [right[0].name, right[1].name], cache) : null;
        matches.push({ a, b });
      }
      leagueRounds.push(matches);
    }
  } else if (tournament.format === "team_league") {
    if (teams.some((team) => team.players.length < 4 || team.players.length > 8)) {
      return "Every team in a team league needs 4 to 8 players.";
    }
    const games = settings.gamesPerFixture ?? 3;
    leagueRounds = formats.circleSchedule(teams).map((pairs) => pairs.flatMap(([a, b], fixtureIndex) => {
      if (!a || !b) return [toMatch([a, b], { fixture: fixtureIndex + 1 })];
      return Array.from({ length: games }, (_, game) => toMatch([a, b], { fixture: fixtureIndex + 1, label: `Game ${game + 1} of ${games}` }));
    }));
  } else if (tournament.format === "ladder") {
    for (const team of teams) await db.query("UPDATE tournament_teams SET position = seed WHERE id = $1", [team.id]);
    await addRound(db, id, 1, "Challenges");
    return null;
  } else if (tournament.format === "skills_draw") {
    return null; // Sessions are drawn one at a time, on the night.
  }

  for (const [index, matches] of leagueRounds.entries()) {
    const roundId = await addRound(db, id, index + 1, `Round ${index + 1}`);
    await addMatches(db, id, roundId, matches, index === 0);
  }
  const playoffSize = formats.formatInfo[tournament.format].playoffs
    ? formats.playoffBracketSize(settings.playoffSize ?? 0, teams.length)
    : 0;
  if (playoffSize) await addPlayoffRounds(db, id, leagueRounds.length + 1, playoffSize);
  return null;
}

app.post("/api/tournaments/:tournamentId/finalize", async (request, response, next) => {
  const { tournamentId } = request.params;
  if (!validId(tournamentId)) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }

  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT id::text AS id, format, status, settings FROM tournaments WHERE id = $1 FOR UPDATE",
      [tournamentId]
    );
    const tournament = tournamentRows[0];
    if (!tournament) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (tournament.status !== "draft") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "The draw has already been finalized." });
      return;
    }

    const { rows: teams } = await client.query(
      `SELECT id::text AS id, name, players, gender, seed FROM tournament_teams
       WHERE tournament_id = $1 AND kind = 'entry' ORDER BY seed`,
      [tournamentId]
    );
    if (teams.length < 2) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Add at least two teams before finalizing the draw." });
      return;
    }

    const problem = await buildDraw(client, tournament, teams);
    if (problem) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: problem });
      return;
    }

    await client.query(
      "UPDATE tournaments SET status = 'ready' WHERE id = $1",
      [tournamentId]
    );
    const tournamentDetails = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.status(200).json(tournamentDetails);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.post("/api/tournaments/:tournamentId/start", async (request, response) => {
  const { tournamentId } = request.params;
  // One statement, so the tournament and its first round change together.
  const { rows } = await pool.query(
    `WITH started AS (
       UPDATE tournaments SET status = 'in_progress', started_at = NOW()
       WHERE id = $1 AND status = 'ready' RETURNING id
     ), opened AS (
       UPDATE tournament_rounds SET status = 'active'
       WHERE tournament_id IN (SELECT id FROM started) AND round_number = 1
     )
     SELECT id FROM started`,
    [tournamentId]
  );
  if (!rows[0]) {
    response.status(409).json({ error: "Finalize the draw before starting, or the tournament has already started." });
    return;
  }
  response.json(await getTournamentDetails(pool, tournamentId));
});

app.post("/api/tournaments/:tournamentId/reopen", async (request, response, next) => {
  const { tournamentId } = request.params;
  if (!validId(tournamentId)) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }

  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT status FROM tournaments WHERE id = $1 FOR UPDATE",
      [tournamentId]
    );
    if (!tournamentRows[0]) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (!["ready", "in_progress"].includes(tournamentRows[0].status)) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Only a finalized or started tournament can be reopened." });
      return;
    }
    const { rows: resultRows } = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM tournament_matches
       WHERE tournament_id = $1 AND (status = 'completed' OR score_a > 0 OR score_b > 0)`,
      [tournamentId]
    );
    if (resultRows[0].count > 0) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Teams cannot be added or removed once scoring has started." });
      return;
    }

    await client.query("DELETE FROM tournament_rounds WHERE tournament_id = $1", [tournamentId]);
    await client.query("DELETE FROM tournament_teams WHERE tournament_id = $1 AND kind = 'pair'", [tournamentId]);
    await client.query("UPDATE tournament_teams SET group_no = NULL, position = NULL WHERE tournament_id = $1", [tournamentId]);
    await client.query(
      "UPDATE tournaments SET status = 'draft', started_at = NULL WHERE id = $1",
      [tournamentId]
    );
    const tournament = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json(tournament);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.post("/api/tournaments/:tournamentId/rounds/next", async (request, response, next) => {
  const { tournamentId } = request.params;
  if (!validId(tournamentId)) {
    response.status(400).json({ error: "Tournament ID is invalid." });
    return;
  }

  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT id::text AS id, format, status, settings FROM tournaments WHERE id = $1 FOR UPDATE",
      [tournamentId]
    );
    const tournament = tournamentRows[0];
    if (!tournament) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (tournament.status !== "in_progress") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "This tournament has no round to advance." });
      return;
    }
    const { rows: currentRows } = await client.query(
      `SELECT current_round.id::text AS id, current_round.round_number AS number, current_round.stage
       FROM tournament_rounds current_round
       WHERE current_round.tournament_id = $1
         AND current_round.status IN ('active', 'completed')
         AND EXISTS (
           SELECT 1 FROM tournament_rounds next_round
           WHERE next_round.tournament_id = current_round.tournament_id
             AND next_round.round_number > current_round.round_number
             AND next_round.status = 'waiting'
         )
       ORDER BY current_round.round_number DESC
       LIMIT 1
       FOR UPDATE OF current_round`,
      [tournamentId]
    );
    const currentRound = currentRows[0];
    if (!currentRound) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "There is no completed round ready to advance." });
      return;
    }
    const { rows: unresolvedRows } = await client.query(
      `SELECT COUNT(*)::int AS count FROM tournament_matches
       WHERE round_id = $1 AND status IN ('pending', 'waiting')`,
      [currentRound.id]
    );
    if (unresolvedRows[0].count > 0) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Record a winner for every match in this round first." });
      return;
    }
    await client.query(
      "UPDATE tournament_rounds SET status = 'completed' WHERE id = $1",
      [currentRound.id]
    );

    const { rows: nextRows } = await client.query(
      `SELECT id::text AS id, round_number AS number, stage
       FROM tournament_rounds
       WHERE tournament_id = $1 AND round_number = $2`,
      [tournamentId, currentRound.number + 1]
    );
    const nextRound = nextRows[0];
    if (!nextRound) {
      await client.query(
        "UPDATE tournaments SET status = 'completed', completed_at = NOW() WHERE id = $1",
        [tournamentId]
      );
    } else {
      if (nextRound.stage === "playoff" && currentRound.stage === "league") {
        // The league is over: the best teams meet in the playoffs, 1st against the lowest seed and so on.
        const details = await getTournamentDetails(client, tournamentId);
        const ranking = formats.teamStandings(details.teams, details.rounds, tournament.format === "team_league" ? "team_league" : "round_robin", tournament.settings);
        const { rows: slots } = await client.query(
          "SELECT id::text AS id, match_number AS number FROM tournament_matches WHERE round_id = $1 ORDER BY match_number",
          [nextRound.id]
        );
        const seeds = seedOrder(slots.length * 2);
        for (const slot of slots) {
          const teamAId = ranking[seeds[(slot.number - 1) * 2] - 1]?.teamId ?? null;
          const teamBId = ranking[seeds[(slot.number - 1) * 2 + 1] - 1]?.teamId ?? null;
          await client.query(
            "UPDATE tournament_matches SET team_a_id = $1, team_b_id = $2, status = 'pending' WHERE id = $3",
            [teamAId, teamBId, slot.id]
          );
        }
      } else if (tournament.format === "reseeded_knockout") {
        // Draw the next round again: winners ranked by points difference, best against worst.
        const details = await getTournamentDetails(client, tournamentId);
        const previous = details.rounds.find((round) => round.id === currentRound.id);
        const survivors = previous.matches.map((match) => match.winnerTeamId).filter(Boolean);
        const pairs = formats.reseedPairs(details.teams, details.rounds, survivors);
        const { rows: slots } = await client.query(
          "SELECT id::text AS id, match_number AS number FROM tournament_matches WHERE round_id = $1 ORDER BY match_number",
          [nextRound.id]
        );
        for (const slot of slots) {
          const pair = pairs[slot.number - 1];
          const status = pair ? "pending" : "empty";
          await client.query(
            "UPDATE tournament_matches SET team_a_id = $1, team_b_id = $2, status = $3, label = $4 WHERE id = $5",
            [pair?.a ?? null, pair?.b ?? null, status, pair ? `Rank ${pair.rankA} v Rank ${pair.rankB}` : null, slot.id]
          );
        }
      } else if (tournament.format === "single_elimination" || nextRound.stage === "playoff") {
        const { rows: previousMatches } = await client.query(
          `SELECT match_number AS number, winner_team_id::text AS winner
           FROM tournament_matches WHERE round_id = $1 ORDER BY match_number`,
          [currentRound.id]
        );
        const { rows: nextMatches } = await client.query(
          `SELECT id::text AS id, match_number AS number
           FROM tournament_matches WHERE round_id = $1 ORDER BY match_number`,
          [nextRound.id]
        );
        for (const match of nextMatches) {
          const teamAId = previousMatches[(match.number - 1) * 2]?.winner ?? null;
          const teamBId = previousMatches[(match.number - 1) * 2 + 1]?.winner ?? null;
          const status = teamAId && teamBId ? "pending" : teamAId || teamBId ? "bye" : "empty";
          const winnerTeamId = status === "bye" ? teamAId ?? teamBId : null;
          await client.query(
            `UPDATE tournament_matches
             SET team_a_id = $1, team_b_id = $2, status = $3, winner_team_id = $4
             WHERE id = $5`,
            [teamAId, teamBId, status, winnerTeamId, match.id]
          );
        }
      } else {
        const { rows: nextMatches } = await client.query(
          `SELECT id, team_a_id AS "teamAId", team_b_id AS "teamBId"
           FROM tournament_matches WHERE round_id = $1`,
          [nextRound.id]
        );
        for (const match of nextMatches) {
          const status = match.teamAId && match.teamBId ? "pending" : match.teamAId || match.teamBId ? "bye" : "empty";
          const winnerTeamId = status === "bye" ? match.teamAId ?? match.teamBId : null;
          await client.query(
            "UPDATE tournament_matches SET status = $1, winner_team_id = $2 WHERE id = $3",
            [status, winnerTeamId, match.id]
          );
        }
      }
      await client.query(
        "UPDATE tournament_rounds SET status = 'active' WHERE id = $1",
        [nextRound.id]
      );
      const { rows: nextUnresolved } = await client.query(
        `SELECT COUNT(*)::int AS count FROM tournament_matches
         WHERE round_id = $1 AND status IN ('pending', 'waiting')`,
        [nextRound.id]
      );
      if (nextUnresolved[0].count === 0) {
        await client.query(
          "UPDATE tournament_rounds SET status = 'completed' WHERE id = $1",
          [nextRound.id]
        );
      }
    }

    const tournamentDetails = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json(tournamentDetails);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Live scoring. Changes are applied one step at a time so two scorers cannot overwrite each other.
app.post("/api/tournaments/:tournamentId/matches/:matchId/score", async (request, response) => {
  const { tournamentId, matchId } = request.params;
  const { side, delta, reset, serving } = request.body ?? {};
  const finished = "(GREATEST(m.score_a, m.score_b) >= 11 AND ABS(m.score_a - m.score_b) >= 2)";
  let change;
  let guard = "TRUE";
  const values = [matchId, tournamentId];
  if (reset === true) {
    change = "score_a = 0, score_b = 0, serving = 0";
  } else if (serving === 0 || serving === 1) {
    change = "serving = $3";
    values.push(serving);
  } else if (["a", "b"].includes(side) && [1, -1].includes(delta)) {
    change = `score_${side} = GREATEST(m.score_${side} + $3, 0)`;
    values.push(delta);
    if (delta === 1) guard = `NOT ${finished}`;
  }
  if (!validId(matchId) || matchId.length > 18 || !change) {
    response.status(400).json({ error: "Score change is invalid." });
    return;
  }
  const { rows } = await pool.query(
    `UPDATE tournament_matches m SET ${change}
     FROM tournament_rounds r, tournaments t
     WHERE m.id = $1 AND m.tournament_id = $2 AND r.id = m.round_id AND t.id = m.tournament_id
       AND m.status = 'pending' AND r.status = 'active' AND t.status = 'in_progress' AND ${guard}
     RETURNING m.score_a AS "scoreA", m.score_b AS "scoreB", m.serving`,
    values
  );
  if (!rows[0]) {
    response.status(409).json({ error: "This match cannot be scored right now." });
    return;
  }
  response.json(rows[0]);
});

app.post("/api/tournaments/:tournamentId/matches/:matchId/winner", async (request, response, next) => {
  const { tournamentId, matchId } = request.params;
  const winnerTeamId = request.body?.winnerTeamId;
  if (!validId(tournamentId) || !validId(String(matchId)) || !validId(String(winnerTeamId ?? ""))) {
    response.status(400).json({ error: "Tournament, match, or winning team ID is invalid." });
    return;
  }

  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT status, format FROM tournaments WHERE id = $1 FOR UPDATE",
      [tournamentId]
    );
    if (!tournamentRows[0]) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (tournamentRows[0].status !== "in_progress") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "This tournament is not in progress." });
      return;
    }
    const { rows: matchRows } = await client.query(
      `SELECT m.id::text AS id, m.team_a_id::text AS "teamAId",
              m.team_b_id::text AS "teamBId", m.status, r.id::text AS "roundId",
              r.status AS "roundStatus", r.round_number AS "roundNumber"
       FROM tournament_matches m
       JOIN tournament_rounds r ON r.id = m.round_id
       WHERE m.id = $1 AND m.tournament_id = $2
       FOR UPDATE OF m, r`,
      [matchId, tournamentId]
    );
    const match = matchRows[0];
    if (!match) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament match not found." });
      return;
    }
    if (match.roundStatus !== "active" || match.status !== "pending") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "This match is not ready for a winner." });
      return;
    }
    if (![match.teamAId, match.teamBId].includes(String(winnerTeamId))) {
      await client.query("ROLLBACK");
      response.status(400).json({ error: "The winner must be one of the teams in this match." });
      return;
    }

    await client.query(
      `UPDATE tournament_matches SET winner_team_id = $1, status = 'completed', forfeit = $3,
         score_a = CASE WHEN $3 THEN (CASE WHEN team_a_id = $1 THEN 11 ELSE 0 END) ELSE score_a END,
         score_b = CASE WHEN $3 THEN (CASE WHEN team_b_id = $1 THEN 11 ELSE 0 END) ELSE score_b END
       WHERE id = $2`,
      [winnerTeamId, matchId, request.body?.forfeit === true]
    );
    if (tournamentRows[0].format === "ladder") {
      await moveOnLadder(client, tournamentId, match.teamAId, match.teamBId, String(winnerTeamId) === match.teamAId);
      const tournamentDetails = await getTournamentDetails(client, tournamentId);
      await client.query("COMMIT");
      response.json(tournamentDetails);
      return;
    }
    const { rows: unresolvedRows } = await client.query(
      `SELECT COUNT(*)::int AS count FROM tournament_matches
       WHERE round_id = $1 AND status IN ('pending', 'waiting')`,
      [match.roundId]
    );
    if (unresolvedRows[0].count === 0) {
      await client.query(
        "UPDATE tournament_rounds SET status = 'completed' WHERE id = $1",
        [match.roundId]
      );
      const { rows: laterRows } = await client.query(
        `SELECT COUNT(*)::int AS count FROM tournament_rounds
         WHERE tournament_id = $1 AND round_number > $2`,
        [tournamentId, match.roundNumber]
      );
      if (laterRows[0].count === 0 && !formats.formatInfo[tournamentRows[0].format].openEnded) {
        await client.query(
          "UPDATE tournaments SET status = 'completed', completed_at = NOW() WHERE id = $1",
          [tournamentId]
        );
      }
    }

    const tournamentDetails = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json(tournamentDetails);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Ladder: a challenger who wins takes the challenged player's rung and everyone in between drops one.
// A challenger who loses drops one rung.
async function moveOnLadder(db, tournamentId, challengerId, challengedId, challengerWon) {
  const { rows } = await db.query(
    "SELECT id::text AS id FROM tournament_teams WHERE tournament_id = $1 AND position IS NOT NULL ORDER BY position",
    [tournamentId]
  );
  const order = rows.map((row) => row.id);
  const from = order.indexOf(challengerId);
  const to = order.indexOf(challengedId);
  if (from < 0 || to < 0) return;
  if (challengerWon && to < from) {
    order.splice(from, 1);
    order.splice(to, 0, challengerId);
  } else if (!challengerWon && from < order.length - 1) {
    [order[from], order[from + 1]] = [order[from + 1], order[from]];
  }
  for (const [index, id] of order.entries()) {
    await db.query("UPDATE tournament_teams SET position = $1 WHERE id = $2", [index + 1, id]);
  }
}

// Lets an organizer correct a finished match until the tournament is completed.
// In a knockout, later rounds that have not been played are cleared and filled again from the new winners.
app.post("/api/tournaments/:tournamentId/matches/:matchId/reopen", async (request, response, next) => {
  const { tournamentId, matchId } = request.params;
  if (!validId(tournamentId) || !validId(String(matchId))) {
    response.status(400).json({ error: "Tournament or match ID is invalid." });
    return;
  }
  const client = await pool.connect().catch(next);
  if (!client) return;
  try {
    await client.query("BEGIN");
    const { rows: tournamentRows } = await client.query(
      "SELECT format, status FROM tournaments WHERE id = $1 FOR UPDATE", [tournamentId]
    );
    const tournament = tournamentRows[0];
    if (!tournament) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    if (tournament.status !== "in_progress") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Results cannot be edited once the tournament is completed." });
      return;
    }
    const { rows: matchRows } = await client.query(
      `SELECT m.status, m.forfeit, r.id AS "roundId", r.round_number AS "roundNumber", r.stage
       FROM tournament_matches m JOIN tournament_rounds r ON r.id = m.round_id
       WHERE m.id = $1 AND m.tournament_id = $2 FOR UPDATE OF m, r`,
      [matchId, tournamentId]
    );
    const match = matchRows[0];
    if (!match) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "Tournament match not found." });
      return;
    }
    if (match.status !== "completed") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "This match has no result to edit." });
      return;
    }
    if (tournament.format === "ladder") {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Ladder results move players up and down, so they cannot be edited. Record a new challenge instead." });
      return;
    }
    if (match.stage === "league") {
      const { rows: started } = await client.query(
        "SELECT 1 FROM tournament_rounds WHERE tournament_id = $1 AND stage = 'playoff' AND status <> 'waiting' LIMIT 1",
        [tournamentId]
      );
      if (started.length) {
        await client.query("ROLLBACK");
        response.status(409).json({ error: "The playoffs have started, so league results are locked." });
        return;
      }
    }
    if (tournament.format === "skills_draw") {
      const { rows: later } = await client.query(
        "SELECT 1 FROM tournament_rounds WHERE tournament_id = $1 AND round_number > $2 LIMIT 1",
        [tournamentId, match.roundNumber]
      );
      if (later.length) {
        await client.query("ROLLBACK");
        response.status(409).json({ error: "Only the latest session can be edited." });
        return;
      }
    }
    if (["single_elimination", "reseeded_knockout"].includes(tournament.format) || match.stage === "playoff") {
      // Winners may already have moved up. That is fine until a later match has a result or points.
      const { rows: played } = await client.query(
        `SELECT 1 FROM tournament_matches m JOIN tournament_rounds r ON r.id = m.round_id
         WHERE m.tournament_id = $1 AND r.round_number > $2
           AND (m.status = 'completed' OR m.score_a > 0 OR m.score_b > 0) LIMIT 1`,
        [tournamentId, match.roundNumber]
      );
      if (played.length) {
        await client.query("ROLLBACK");
        response.status(409).json({ error: "A later round already has results. Edit those first." });
        return;
      }
      // Take the unplayed later rounds back to waiting; "Add next round" fills them again from the new winners.
      await client.query(
        `UPDATE tournament_matches SET status = 'waiting', team_a_id = NULL, team_b_id = NULL, winner_team_id = NULL,
           score_a = 0, score_b = 0, serving = 0, forfeit = FALSE
         WHERE round_id IN (SELECT id FROM tournament_rounds WHERE tournament_id = $1 AND round_number > $2)`,
        [tournamentId, match.roundNumber]
      );
      await client.query("UPDATE tournament_rounds SET status = 'waiting' WHERE tournament_id = $1 AND round_number > $2", [tournamentId, match.roundNumber]);
    }
    // A walkover is stored as 11-0; the scores of a played match are kept so they can be adjusted.
    await client.query(
      `UPDATE tournament_matches SET status = 'pending', winner_team_id = NULL, forfeit = FALSE,
         score_a = CASE WHEN $2 THEN 0 ELSE score_a END, score_b = CASE WHEN $2 THEN 0 ELSE score_b END
       WHERE id = $1`,
      [matchId, match.forfeit]
    );
    await client.query("UPDATE tournament_rounds SET status = 'active' WHERE id = $1", [match.roundId]);
    const details = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json(details);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Runs work on a locked, in-progress tournament of the given format and answers with the updated tournament.
async function withOpenEndedTournament(request, response, next, format, work) {
  const { tournamentId } = request.params;
  const client = await pool.connect().catch(next);
  if (!client) return;
  const refuse = async (status, error) => {
    await client.query("ROLLBACK");
    response.status(status).json({ error });
    return false;
  };
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT format, status, settings FROM tournaments WHERE id = $1 FOR UPDATE", [tournamentId]);
    const tournament = rows[0];
    if (!tournament || (format && tournament.format !== format)) {
      await refuse(409, `This only works in a ${formats.formatInfo[format]?.label.toLowerCase() ?? "league"} tournament.`);
      return;
    }
    if (tournament.status !== "in_progress") {
      await refuse(409, "Start the tournament first. It cannot change once completed.");
      return;
    }
    const extra = await work({ client, tournament, refuse });
    if (extra === false) return;
    const details = await getTournamentDetails(client, tournamentId);
    await client.query("COMMIT");
    response.json({ ...details, ...(extra ?? {}) });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
}

// Ladder: challenge someone up to the allowed number of rungs above you.
app.post("/api/tournaments/:tournamentId/ladder/challenges", (request, response, next) => {
  const { challengerId, challengedId } = request.body ?? {};
  if (!validId(String(challengerId ?? "")) || !validId(String(challengedId ?? "")) || String(challengerId) === String(challengedId)) {
    response.status(400).json({ error: "Choose the challenger and the player they are challenging." });
    return;
  }
  withOpenEndedTournament(request, response, next, "ladder", async ({ client, tournament, refuse }) => {
    const { tournamentId } = request.params;
    const { rows: ladder } = await client.query(
      "SELECT id::text AS id, position FROM tournament_teams WHERE tournament_id = $1 AND position IS NOT NULL ORDER BY position",
      [tournamentId]
    );
    const challenger = ladder.find((entry) => entry.id === String(challengerId));
    const challenged = ladder.find((entry) => entry.id === String(challengedId));
    if (!challenger || !challenged) return refuse(404, "That player is not on the ladder.");
    const range = tournament.settings.challengeRange ?? 3;
    const gap = challenger.position - challenged.position;
    if (gap < 1 || gap > range) {
      return refuse(409, `You can only challenge a player 1 to ${range} places above you.`);
    }
    const { rows: busy } = await client.query(
      `SELECT 1 FROM tournament_matches WHERE tournament_id = $1 AND status = 'pending'
         AND (team_a_id IN ($2, $3) OR team_b_id IN ($2, $3)) LIMIT 1`,
      [tournamentId, challenger.id, challenged.id]
    );
    if (busy.length) return refuse(409, "One of them already has a challenge waiting to be played.");
    const { rows: rounds } = await client.query(
      "SELECT id::text AS id FROM tournament_rounds WHERE tournament_id = $1 ORDER BY round_number LIMIT 1", [tournamentId]
    );
    const { rows: next } = await client.query(
      "SELECT COALESCE(MAX(match_number), 0) + 1 AS number FROM tournament_matches WHERE round_id = $1", [rounds[0].id]
    );
    await client.query(
      `INSERT INTO tournament_matches (tournament_id, round_id, match_number, team_a_id, team_b_id, status, label)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6)`,
      [tournamentId, rounds[0].id, next[0].number, challenger.id, challenged.id, `Challenge: #${challenger.position} vs #${challenged.position}`]
    );
  });
});

// Withdraw a challenge that has not been played.
app.delete("/api/tournaments/:tournamentId/ladder/challenges/:matchId", (request, response, next) => {
  if (!validId(request.params.matchId)) {
    response.status(400).json({ error: "Challenge ID is invalid." });
    return;
  }
  withOpenEndedTournament(request, response, next, "ladder", async ({ client, refuse }) => {
    const { rowCount } = await client.query(
      "DELETE FROM tournament_matches WHERE id = $1 AND tournament_id = $2 AND status = 'pending' AND score_a = 0 AND score_b = 0",
      [request.params.matchId, request.params.tournamentId]
    );
    if (!rowCount) return refuse(409, "Only a challenge that has not started can be withdrawn.");
  });
});

// Skills draw: group tonight's players by rating and make the games for the session.
app.post("/api/tournaments/:tournamentId/sessions", (request, response, next) => {
  const requested = request.body?.attendees;
  if (requested !== undefined && (!Array.isArray(requested) || requested.some((id) => !validId(String(id))))) {
    response.status(400).json({ error: "Attendees are invalid." });
    return;
  }
  withOpenEndedTournament(request, response, next, "skills_draw", async ({ client, refuse }) => {
    const { tournamentId } = request.params;
    const { rows: open } = await client.query(
      `SELECT 1 FROM tournament_matches WHERE tournament_id = $1 AND status = 'pending' LIMIT 1`, [tournamentId]
    );
    if (open.length) return refuse(409, "Finish every game of the current session first.");
    const { rows: entries } = await client.query(
      `SELECT t.id::text AS id, t.name, t.players, t.seed, p.dupr::float AS rating
       FROM tournament_teams t LEFT JOIN tournament_players p ON p.tournament_id = t.tournament_id AND LOWER(p.name) = LOWER(t.name)
       WHERE t.tournament_id = $1 AND t.kind = 'entry' ORDER BY t.seed`,
      [tournamentId]
    );
    const chosen = requested ? entries.filter((entry) => requested.map(String).includes(entry.id)) : entries;
    if (chosen.length < 2) return refuse(409, "At least two players are needed for a session.");

    const cache = new Map();
    const { rows: pairs } = await client.query("SELECT id::text AS id, players FROM tournament_teams WHERE tournament_id = $1 AND kind = 'pair'", [tournamentId]);
    for (const pair of pairs) cache.set(pair.players.map((player) => player.toLowerCase()).sort().join("|"), pair.id);

    const { rows: numbers } = await client.query("SELECT COALESCE(MAX(round_number), 0) + 1 AS number FROM tournament_rounds WHERE tournament_id = $1", [tournamentId]);
    const brackets = formats.skillBrackets(chosen);
    const matches = [];
    const sittingOut = [];
    for (const [bracketIndex, bracket] of brackets.entries()) {
      if (bracket.length === 1) sittingOut.push(bracket[0].name);
      for (const [gameIndex, game] of formats.bracketGames(bracket).entries()) {
        const sides = [];
        for (const side of game) {
          sides.push(side.length === 1 ? side[0].id : await pairTeam(client, tournamentId, side.map((entry) => entry.name), cache));
        }
        matches.push({ a: sides[0], b: sides[1], label: `Bracket ${bracketIndex + 1} · Game ${gameIndex + 1}` });
      }
    }
    if (!matches.length) return refuse(409, "Not enough players to make a game.");
    const roundId = await addRound(client, tournamentId, numbers[0].number, `Session ${numbers[0].number}`);
    await addMatches(client, tournamentId, roundId, matches, true);
    await client.query("UPDATE tournament_rounds SET status = 'active' WHERE id = $1", [roundId]);
    return { sittingOut };
  });
});

// Ends a ladder season or a skills draw series.
app.post("/api/tournaments/:tournamentId/complete", (request, response, next) => {
  withOpenEndedTournament(request, response, next, null, async ({ client, tournament, refuse }) => {
    if (!formats.formatInfo[tournament.format].openEnded) return refuse(409, "This format ends by itself when its last round is played.");
    await client.query("UPDATE tournaments SET status = 'completed', completed_at = NOW() WHERE id = $1", [request.params.tournamentId]);
  });
});

app.get("/api/match", async (request, response, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT team_a AS "teamA", team_b AS "teamB",
              score_a AS "scoreA", score_b AS "scoreB", mode, serving, is_saved AS "isSaved"
       FROM matches WHERE id = $1`,
      [String(request.session.clubId)]
    );
    if (rows.length === 0) {
      response.status(503).json({ error: "Match data is missing. Run npm run db:setup." });
      return;
    }
    response.json(rows[0]);
  } catch (error) {
    next(error);
  }
});

app.put("/api/match", async (request, response, next) => {
  const { teamA, teamB, scoreA, scoreB, mode, serving } = request.body ?? {};
  const validTeam = (team) => typeof team === "string" && team.trim().length > 0 && team.trim().length <= 64;
  const validScore = (score) => Number.isSafeInteger(score) && score >= 0;
  if (
    !validTeam(teamA) ||
    !validTeam(teamB) ||
    !validScore(scoreA) ||
    !validScore(scoreB) ||
    !["recreation", "tournament"].includes(mode) ||
    ![0, 1].includes(serving)
  ) {
    response.status(400).json({ error: "Match data is invalid." });
    return;
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO matches (id, team_a, team_b, score_a, score_b, mode, serving, updated_at)
       VALUES ($7, $1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (id) DO UPDATE SET
         team_a = EXCLUDED.team_a,
         team_b = EXCLUDED.team_b,
         score_a = EXCLUDED.score_a,
         score_b = EXCLUDED.score_b,
         mode = EXCLUDED.mode,
         serving = EXCLUDED.serving,
         is_saved = CASE
           WHEN EXCLUDED.score_a = 0 AND EXCLUDED.score_b = 0 THEN FALSE
           ELSE matches.is_saved
         END,
         updated_at = NOW()
       RETURNING team_a AS "teamA", team_b AS "teamB",
                 score_a AS "scoreA", score_b AS "scoreB", mode, serving, is_saved AS "isSaved"`,
      [teamA.trim(), teamB.trim(), scoreA, scoreB, mode, serving, String(request.session.clubId)]
    );
    response.json(rows[0]);
  } catch (error) {
    next(error);
  }
});

app.post("/api/games", async (request, response, next) => {
  const client = await pool.connect().catch(next);
  if (!client) return;

  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT team_a AS "teamA", team_b AS "teamB",
              score_a AS "scoreA", score_b AS "scoreB", mode, is_saved AS "isSaved"
       FROM matches WHERE id = $1 FOR UPDATE`,
      [String(request.session.clubId)]
    );
    const match = rows[0];
    if (!match) {
      await client.query("ROLLBACK");
      response.status(404).json({ error: "There is no active game to save." });
      return;
    }

    const winner = match.scoreA >= 11 && match.scoreA - match.scoreB >= 2
      ? match.teamA
      : match.scoreB >= 11 && match.scoreB - match.scoreA >= 2
        ? match.teamB
        : null;
    if (!winner) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "Finish the game before saving it." });
      return;
    }
    if (match.isSaved) {
      await client.query("ROLLBACK");
      response.status(409).json({ error: "This game has already been saved." });
      return;
    }

    const { rows: savedGames } = await client.query(
      `INSERT INTO saved_games (team_a, team_b, score_a, score_b, mode, club_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, team_a AS "teamA", team_b AS "teamB",
                 score_a AS "scoreA", score_b AS "scoreB", mode, completed_at AS "completedAt"`,
      [match.teamA, match.teamB, match.scoreA, match.scoreB, match.mode, request.session.clubId]
    );
    await client.query("UPDATE matches SET is_saved = TRUE, updated_at = NOW() WHERE id = $1", [String(request.session.clubId)]);
    await client.query("COMMIT");
    response.status(201).json({ ...savedGames[0], winner });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

const publicDir = path.join(__dirname, "public");

// Hosting layers keep styles, scripts and images for a week. So each page names its files with the
// time they last changed (for example /auth.css?v=abc), and a changed file is fetched again at once.
async function sendPage(response, file) {
  let html = await readFile(path.join(publicDir, file), "utf8");
  const versions = new Map();
  for (const [, , link] of html.matchAll(/\b(src|href|srcset)="(\/[^"?#]+\.(?:css|js|jpg|jpeg|png|ico|webmanifest))"/g)) {
    if (versions.has(link)) continue;
    const full = path.join(publicDir, link);
    const stats = full.startsWith(publicDir + path.sep) ? await stat(full).catch(() => null) : null;
    versions.set(link, stats ? Math.floor(stats.mtimeMs).toString(36) : null);
  }
  html = html.replace(/\b(src|href|srcset)="(\/[^"?#]+\.(?:css|js|jpg|jpeg|png|ico|webmanifest))"/g,
    (match, attribute, link) => (versions.get(link) ? `${attribute}="${link}?v=${versions.get(link)}"` : match));
  html = html.replaceAll("__APP_URL__", appUrl);
  response.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }).send(html);
}

app.get(["/", "/index.html"], async (request, response) => {
  // Visitors who are not signed in see the public home page (what search engines index); members go straight to the app.
  if (!(await auth.loadSession(request))) {
    await sendPage(response, "landing.html");
    return;
  }
  await sendPage(response, "index.html");
});
app.get("/login", (_request, response) => sendPage(response, "login.html"));
app.get("/register", (_request, response) => {
  // Keep invite tokens out of the Referer header.
  response.set("Referrer-Policy", "no-referrer");
  return sendPage(response, "register.html");
});
app.get("/contact", (_request, response) => sendPage(response, "contact.html"));
app.get("/forgot", (_request, response) => sendPage(response, "forgot.html"));
app.get("/reset", (_request, response) => {
  // The reset token is in the page address, so keep it out of the Referer header.
  response.set("Referrer-Policy", "no-referrer");
  return sendPage(response, "reset.html");
});
// For search engines: the pages anyone can open, with the address taken from APP_URL.
const publicPages = [["/", "landing.html", "1.0"], ["/login", "login.html", "0.8"], ["/register", "register.html", "0.7"], ["/contact", "contact.html", "0.5"]];
app.get("/sitemap.xml", async (_request, response) => {
  const entries = await Promise.all(publicPages.map(async ([route, file, priority]) => {
    const { mtime } = await stat(path.join(publicDir, file));
    return `  <url>\n    <loc>${appUrl}${route}</loc>\n    <lastmod>${mtime.toISOString().slice(0, 10)}</lastmod>\n    <priority>${priority}</priority>\n  </url>`;
  }));
  response.set({ "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" })
    .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`);
});
app.get("/robots.txt", (_request, response) => {
  response.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /forgot\nDisallow: /reset\n\nSitemap: ${appUrl}/sitemap.xml\n`);
});
app.get("/favicon.ico", (_request, response) => response.sendFile(path.join(publicDir, "images", "dv.ico")));
// The same pages opened by file name (for example /login.html) get the same treatment.
app.get(/^\/(login|register|contact|forgot|reset)\.html$/, (request, response) => sendPage(response, `${request.params[0]}.html`));
app.use(express.static(publicDir));

app.use((error, _request, response, _next) => {
  console.error("Request failed:", error.message);
  if (response.headersSent) return;
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  const message = error.expose === false || status === 500
    ? "The server could not complete the request."
    : error.type ? "Invalid request body." : error.message;
  response.status(status).json({ error: message });
});

const server = app.listen(port, process.env.HOST || "127.0.0.1", () => {
  console.log(`DinkVolley is running at ${appUrl}`);
});

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
