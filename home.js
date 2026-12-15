const express = require("express");
const { COLUMNS: GAME_COLUMNS } = require("./casual");

const NEARBY_MILES = 50;

// "Live" means started and not finished; "on court" counts matches awaiting a result.
const SUMMARY = `
  t.id::text AS id, t.name, t.status, t.venue, t.category,
  t.start_date::text AS "startDate", t.end_date::text AS "endDate",
  (SELECT COUNT(*)::int FROM tournament_teams x WHERE x.tournament_id = t.id) AS "teamCount",
  (SELECT COUNT(*)::int FROM tournament_matches m JOIN tournament_rounds r ON r.id = m.round_id
    WHERE m.tournament_id = t.id AND r.status = 'active' AND m.status = 'pending') AS "liveMatches"`;
const STATUS_ORDER = "CASE t.status WHEN 'in_progress' THEN 0 WHEN 'ready' THEN 1 WHEN 'draft' THEN 1 ELSE 2 END";

function createHomeRouter(pool, getTournamentDetails) {
  const router = express.Router();

  router.get("/", async (request, response) => {
    const { rows: clubs } = await pool.query(
      `SELECT c.id::text AS id, c.name FROM memberships m JOIN clubs c ON c.id = m.club_id
       WHERE m.user_id = $1 ORDER BY c.name`,
      [request.session.userId]
    );
    const { rows: tournaments } = await pool.query(
      `SELECT t.club_id::text AS "clubId", ${SUMMARY}
       FROM tournaments t JOIN memberships cm ON cm.club_id = t.club_id AND cm.user_id = $1
       ORDER BY ${STATUS_ORDER}, t.start_date, t.created_at DESC`,
      [request.session.userId]
    );
    // Games in progress, plus the five most recent results of each club.
    const { rows: games } = await pool.query(
      `SELECT * FROM (
         SELECT ${GAME_COLUMNS},
           ROW_NUMBER() OVER (PARTITION BY g.club_id, g.finished_at IS NULL ORDER BY g.created_at DESC) AS position
         FROM casual_games g JOIN memberships cm ON cm.club_id = g.club_id AND cm.user_id = $1
       ) g
       WHERE NOT finished OR position <= 5
       ORDER BY finished, "createdAt" DESC`,
      [request.session.userId]
    );
    // Name suggestions for starting a game: members, saved players and past players.
    const { rows: names } = await pool.query(
      `SELECT DISTINCT known."clubId", known.name FROM (
         SELECT m.club_id::text AS "clubId", u.name FROM club_members m JOIN users u ON u.id = m.user_id
         UNION SELECT club_id::text, name FROM players
         UNION SELECT club_id::text, unnest(team_a || team_b) FROM casual_games
       ) known JOIN memberships mine ON mine.club_id::text = known."clubId" AND mine.user_id = $1
       ORDER BY known.name`,
      [request.session.userId]
    );
    const result = clubs.map((club) => {
      const own = tournaments.filter((tournament) => tournament.clubId === club.id);
      return {
        ...club,
        games: games.filter((game) => game.clubId === club.id),
        playerNames: names.filter((entry) => entry.clubId === club.id).map((entry) => entry.name),
        liveMatches: games.filter((game) => game.clubId === club.id && !game.finished).length +
          own.reduce((total, tournament) => total + (tournament.status === "in_progress" ? tournament.liveMatches : 0), 0),
        liveTournaments: own.filter((tournament) => tournament.status === "in_progress").length,
        tournaments: own
      };
    });
    // Clubs with something live come first; the sort keeps names in order otherwise.
    result.sort((a, b) => b.liveMatches - a.liveMatches || b.liveTournaments - a.liveTournaments);
    response.json({ clubs: result });
  });

  router.get("/nearby", async (request, response) => {
    const latitude = Number(request.query.lat);
    const longitude = Number(request.query.lng);
    if (!request.query.lat || !request.query.lng || !(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180)) {
      response.status(400).json({ error: "Location is invalid." });
      return;
    }
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT ${SUMMARY}, c.name AS "clubName", t.created_at AS "createdAt",
           3959 * 2 * ASIN(LEAST(1, SQRT(
             POWER(SIN(RADIANS(t.latitude - $1) / 2), 2) +
             COS(RADIANS($1)) * COS(RADIANS(t.latitude)) * POWER(SIN(RADIANS(t.longitude - $2) / 2), 2)
           ))) AS "distanceMiles"
         FROM tournaments t JOIN clubs c ON c.id = t.club_id
         WHERE t.is_public AND t.status <> 'completed'
       ) t
       WHERE "distanceMiles" <= $3
       ORDER BY ${STATUS_ORDER}, "distanceMiles" LIMIT 50`,
      [latitude, longitude, NEARBY_MILES]
    );
    response.json({ radiusMiles: NEARBY_MILES, tournaments: rows });
  });

  // Read-only view for club members, or anyone when the tournament is public.
  router.get("/tournaments/:tournamentId", async (request, response) => {
    const { tournamentId } = request.params;
    const { rows } = /^\d{1,18}$/.test(tournamentId)
      ? await pool.query(
        `SELECT t.club_id::text AS "clubId",
                EXISTS (SELECT 1 FROM memberships m WHERE m.club_id = t.club_id AND m.user_id = $2) AS "isMember",
                EXISTS (SELECT 1 FROM memberships m WHERE m.club_id = t.club_id AND m.user_id = $2 AND (m.role = 'admin'
                  OR EXISTS (SELECT 1 FROM tournament_organizers o WHERE o.tournament_id = t.id AND o.user_id = $2))) AS "canManage"
         FROM tournaments t
         WHERE t.id = $1 AND (t.is_public OR EXISTS (
           SELECT 1 FROM memberships m WHERE m.club_id = t.club_id AND m.user_id = $2))`,
        [tournamentId, request.session.userId]
      )
      : { rows: [] };
    if (!rows[0]) {
      response.status(404).json({ error: "Tournament not found." });
      return;
    }
    const { latitude, longitude, organizers, ...tournament } = await getTournamentDetails(pool, tournamentId);
    if (!rows[0].isMember) tournament.roster = tournament.roster.map(({ dupr, ...player }) => player);
    response.json({ ...tournament, ...(rows[0].isMember && { organizers }), ...rows[0] });
  });

  return router;
}

module.exports = { createHomeRouter };
