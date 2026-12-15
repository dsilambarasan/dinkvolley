const express = require("express");

const SAVE_LIMIT = 15;

const COLUMNS = `g.id::text AS id, g.club_id::text AS "clubId", g.team_a AS "teamA", g.team_b AS "teamB",
  g.score_a AS "scoreA", g.score_b AS "scoreB", g.serving, g.forfeit, g.created_at AS "createdAt",
  g.finished_at IS NOT NULL AS finished`;
const WON = "(GREATEST(g.score_a, g.score_b) >= 11 AND ABS(g.score_a - g.score_b) >= 2)";
// Every query is limited to games of clubs the signed-in user belongs to.
const MEMBER = "EXISTS (SELECT 1 FROM memberships m WHERE m.club_id = g.club_id AND m.user_id = $2)";

function readSide(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null;
  if (value.some((name) => typeof name !== "string" || !name.trim() || name.trim().length > 50)) return null;
  return value.map((name) => name.trim());
}

function createCasualRouter(pool) {
  const router = express.Router();

  router.post("/", async (request, response) => {
    const clubId = String(request.body?.clubId ?? "");
    const teamA = readSide(request.body?.teamA);
    const teamB = readSide(request.body?.teamB);
    if (!/^\d{1,18}$/.test(clubId) || !teamA || !teamB) {
      response.status(400).json({ error: "Enter one or two player names for each side." });
      return;
    }
    const names = [...teamA, ...teamB].map((name) => name.toLowerCase());
    if (new Set(names).size !== names.length) {
      response.status(400).json({ error: "A player can only be in the game once." });
      return;
    }
    const { rows } = await pool.query(
      `INSERT INTO casual_games (club_id, team_a, team_b, created_by)
       SELECT $1, $2, $3, $4 WHERE EXISTS (SELECT 1 FROM memberships WHERE club_id = $1 AND user_id = $4)
       RETURNING id::text AS id`,
      [clubId, teamA, teamB, request.session.userId]
    );
    if (!rows[0]) {
      response.status(404).json({ error: "Club not found." });
      return;
    }
    response.status(201).json(rows[0]);
  });

  // The signed-in user's own saved games. Registered before "/:gameId" so "saved" is not read as an ID.
  router.get("/saved", async (request, response) => {
    const { rows } = await pool.query(
      `SELECT game_id::text AS id, team_a AS "teamA", team_b AS "teamB", score_a AS "scoreA",
              score_b AS "scoreB", forfeit, played_at AS "playedAt"
       FROM profile_games WHERE user_id = $1 ORDER BY played_at DESC, game_id DESC`,
      [request.session.userId]
    );
    response.json({ limit: SAVE_LIMIT, games: rows });
  });

  router.delete("/saved/:gameId", async (request, response) => {
    if (!/^\d{1,18}$/.test(request.params.gameId)) {
      response.status(400).json({ error: "Game ID is invalid." });
      return;
    }
    await pool.query("DELETE FROM profile_games WHERE user_id = $1 AND game_id = $2",
      [request.session.userId, request.params.gameId]);
    response.json({ ok: true });
  });

  router.use("/:gameId", (request, response, next) => {
    if (!/^\d{1,18}$/.test(request.params.gameId)) {
      response.status(400).json({ error: "Game ID is invalid." });
      return;
    }
    next();
  });

  router.get("/:gameId", async (request, response) => {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS},
         EXISTS (SELECT 1 FROM profile_games p WHERE p.game_id = g.id AND p.user_id = $2) AS saved,
         COALESCE(g.created_by = $2, FALSE) OR EXISTS (SELECT 1 FROM memberships m
           WHERE m.club_id = g.club_id AND m.user_id = $2 AND m.role = 'admin') AS "canDelete"
       FROM casual_games g WHERE g.id = $1 AND ${MEMBER}`,
      [request.params.gameId, request.session.userId]
    );
    if (!rows[0]) {
      response.status(404).json({ error: "Game not found." });
      return;
    }
    response.json(rows[0]);
  });

  // One step at a time, so two scorers cannot overwrite each other.
  router.post("/:gameId/score", async (request, response) => {
    const { side, delta, reset, serving } = request.body ?? {};
    const values = [request.params.gameId, request.session.userId];
    let change;
    let guard = "TRUE";
    if (reset === true) {
      change = "score_a = 0, score_b = 0, serving = 0";
    } else if (serving === 0 || serving === 1) {
      change = "serving = $3";
      values.push(serving);
    } else if (["a", "b"].includes(side) && [1, -1].includes(delta)) {
      change = `score_${side} = GREATEST(g.score_${side} + $3, 0)`;
      values.push(delta);
      if (delta === 1) guard = `NOT ${WON}`;
    } else {
      response.status(400).json({ error: "Score change is invalid." });
      return;
    }
    const { rows } = await pool.query(
      `UPDATE casual_games g SET ${change}
       WHERE g.id = $1 AND ${MEMBER} AND g.finished_at IS NULL AND ${guard}
       RETURNING g.score_a AS "scoreA", g.score_b AS "scoreB", g.serving`,
      values
    );
    if (!rows[0]) {
      response.status(409).json({ error: "This game cannot be scored right now." });
      return;
    }
    response.json(rows[0]);
  });

  router.post("/:gameId/finish", async (request, response) => {
    // A walkover names the winning side and ends the game whatever the score was.
    const walkover = request.body?.forfeitWinner;
    if (walkover !== undefined) {
      if (!["a", "b"].includes(walkover)) {
        response.status(400).json({ error: "Choose the winning side." });
        return;
      }
      const { rowCount } = await pool.query(
        `UPDATE casual_games g SET finished_at = NOW(), forfeit = TRUE,
           score_a = CASE WHEN $3 = 'a' THEN 11 ELSE 0 END, score_b = CASE WHEN $3 = 'b' THEN 11 ELSE 0 END
         WHERE g.id = $1 AND ${MEMBER} AND g.finished_at IS NULL`,
        [request.params.gameId, request.session.userId, walkover]
      );
      if (!rowCount) response.status(409).json({ error: "This game is already finished." });
      else response.json({ ok: true });
      return;
    }
    const { rowCount } = await pool.query(
      `UPDATE casual_games g SET finished_at = NOW()
       WHERE g.id = $1 AND ${MEMBER} AND g.finished_at IS NULL AND ${WON}`,
      [request.params.gameId, request.session.userId]
    );
    if (!rowCount) {
      response.status(409).json({ error: "Play to 11 with a 2-point lead before finishing." });
      return;
    }
    response.json({ ok: true });
  });

  router.post("/:gameId/save", async (request, response) => {
    const { gameId } = request.params;
    const { userId } = request.session;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Locking the user stops two quick saves from both slipping past the limit.
      await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      const { rows: saved } = await client.query(
        "SELECT game_id::text AS id FROM profile_games WHERE user_id = $1", [userId]
      );
      let error = null;
      if (!saved.some((entry) => entry.id === gameId)) {
        if (saved.length >= SAVE_LIMIT) {
          error = `Your profile holds ${SAVE_LIMIT} games. Remove one before saving another.`;
        } else {
          const { rowCount } = await client.query(
            `INSERT INTO profile_games (user_id, game_id, team_a, team_b, score_a, score_b, forfeit, played_at)
             SELECT $2, g.id, g.team_a, g.team_b, g.score_a, g.score_b, g.forfeit, g.created_at
             FROM casual_games g WHERE g.id = $1 AND ${MEMBER} AND g.finished_at IS NOT NULL`,
            [gameId, userId]
          );
          if (!rowCount) error = "Only a finished game can be saved.";
        }
      }
      await client.query(error ? "ROLLBACK" : "COMMIT");
      if (error) response.status(409).json({ error });
      else response.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });

  router.delete("/:gameId", async (request, response) => {
    const { rowCount } = await pool.query(
      `DELETE FROM casual_games g WHERE g.id = $1 AND EXISTS (SELECT 1 FROM memberships m
         WHERE m.club_id = g.club_id AND m.user_id = $2 AND (m.role = 'admin' OR g.created_by = $2))`,
      [request.params.gameId, request.session.userId]
    );
    if (!rowCount) {
      response.status(403).json({ error: "Only the person who started this game or a club admin can delete it." });
      return;
    }
    response.json({ ok: true });
  });

  return router;
}

module.exports = { createCasualRouter, COLUMNS };
