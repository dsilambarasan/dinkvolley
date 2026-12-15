const express = require("express");

const MAX_COURTS = 20;
const isId = (value) => /^\d{1,18}$/.test(value);
const text = (value) => (typeof value === "string" ? value.trim() : "");

// Winners go up a court and losers go down; the top winners and bottom losers stay.
// Returns who is on each court next; partners are chosen again on the court.
function nextRound(games) {
  const arriving = games.map(() => []);
  games.forEach((game, index) => {
    const aWon = game.scoreA > game.scoreB;
    arriving[Math.max(index - 1, 0)].push(...(aWon ? game.teamA : game.teamB));
    arriving[Math.min(index + 1, games.length - 1)].push(...(aWon ? game.teamB : game.teamA));
  });
  return arriving;
}

// Checks courts sent by the admin: 4 players each (doubles) or 2 each (singles), nobody twice.
function readCourts(courts) {
  if (!Array.isArray(courts) || courts.length < 1 || courts.length > MAX_COURTS) return null;
  const size = courts[0]?.players?.length;
  if (size !== 2 && size !== 4) return null;
  const seen = new Set();
  const result = [];
  for (const court of courts) {
    if (!Array.isArray(court?.players) || court.players.length !== size) return null;
    for (const player of court.players) {
      const name = text(player);
      if (!name || name.length > 50 || seen.has(name.toLowerCase())) return null;
      seen.add(name.toLowerCase());
    }
    result.push(court.players.map(text));
  }
  return result;
}

function createLadderRouter(pool) {
  const router = express.Router();
  const GAME = `id::text AS id, poll_id::text AS "pollId", round, court, team_a AS "teamA", team_b AS "teamB",
    score_a AS "scoreA", score_b AS "scoreB", forfeit`;

  const adminOnly = (request, response, next) => {
    if (request.session.role !== "admin") {
      response.status(403).json({ error: "Only a club admin can do this." });
      return;
    }
    next();
  };

  // Runs work with the poll locked; work returns [status, message] to refuse.
  async function withPoll(request, response, work) {
    const { pollId } = request.params;
    if (!isId(pollId)) {
      response.status(400).json({ error: "Poll ID is invalid." });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT id, advanced_only AS "advancedOnly", closes_at <= NOW() AS closed, completed_at IS NOT NULL AS completed
         FROM polls WHERE id = $1 AND club_id = $2 FOR UPDATE`,
        [pollId, request.session.clubId]
      );
      const refusal = rows[0] ? await work(client, rows[0]) : [404, "Poll not found."];
      await client.query(refusal ? "ROLLBACK" : "COMMIT");
      if (refusal) response.status(refusal[0]).json({ error: refusal[1] });
      else response.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const gamesOf = async (db, pollId) =>
    (await db.query(`SELECT ${GAME} FROM ladder_games WHERE poll_id = $1 ORDER BY round, court`, [pollId])).rows;

  async function insertRound(db, pollId, round, courts) {
    for (const [index, players] of courts.entries()) {
      // Until partners are chosen, a doubles court keeps all four players in team_a.
      const [teamA, teamB] = players.length === 2 ? [[players[0]], [players[1]]] : [players, []];
      await db.query(
        "INSERT INTO ladder_games (poll_id, round, court, team_a, team_b) VALUES ($1, $2, $3, $4, $5)",
        [pollId, round, index + 1, teamA, teamB]
      );
    }
  }

  router.get("/", async (request, response) => {
    const { clubId, userId, role } = request.session;
    const { rows: members } = await pool.query(
      `SELECT u.id::text AS id, u.name, m.advanced FROM club_members m JOIN users u ON u.id = m.user_id
       WHERE m.club_id = $1 ORDER BY LOWER(u.name)`,
      [clubId]
    );
    const { rows: polls } = await pool.query(
      `SELECT id::text AS id, title, play_date::text AS "playDate", closes_at AS "closesAt",
              closes_at <= NOW() AS closed, advanced_only AS "advancedOnly",
              completed_at IS NOT NULL AS completed
       FROM polls WHERE club_id = $1 ORDER BY play_date DESC, id DESC LIMIT 10`,
      [clubId]
    );
    const ids = polls.map((poll) => poll.id);
    const { rows: votes } = await pool.query(
      `SELECT v.poll_id::text AS "pollId", v.user_id::text AS "userId", u.name, v.playing
       FROM poll_votes v JOIN users u ON u.id = v.user_id
       JOIN polls p ON p.id = v.poll_id
       JOIN club_members m ON m.club_id = p.club_id AND m.user_id = v.user_id
       WHERE v.poll_id = ANY($1) ORDER BY LOWER(u.name)`,
      [ids]
    );
    const { rows: games } = await pool.query(
      `SELECT ${GAME} FROM ladder_games WHERE poll_id = ANY($1) ORDER BY round, court`, [ids]
    );
    const { rows: profiles } = await pool.query("SELECT name FROM players WHERE club_id = $1 ORDER BY LOWER(name)", [clubId]);
    const me = members.find((member) => member.id === String(userId));
    const { rows: finishes } = await pool.query(
      `SELECT poll_id::text AS "pollId", name, court FROM court_finishes WHERE poll_id = ANY($1) ORDER BY entered_at, LOWER(name)`, [ids]
    );
    // Whoever is on the list of the club's most recently completed session goes first next time.
    const { rows: nextFirst } = await pool.query(
      `SELECT f.name, f.court, p.title FROM court_finishes f JOIN polls p ON p.id = f.poll_id WHERE f.poll_id = (SELECT id FROM polls WHERE club_id = $1 AND completed_at IS NOT NULL
         ORDER BY completed_at DESC LIMIT 1) ORDER BY f.entered_at, LOWER(f.name)`,
      [clubId]
    );
    response.json({
      isAdmin: role === "admin",
      myName: me?.name ?? null,
      priority: nextFirst,
      members,
      playerNames: profiles.map((profile) => profile.name),
      polls: polls.map((poll) => {
        const own = votes.filter((vote) => vote.pollId === poll.id);
        const rounds = [];
        for (const game of games.filter((entry) => entry.pollId === poll.id)) (rounds[game.round - 1] ??= []).push(game);
        return {
          ...poll,
          playing: own.filter((vote) => vote.playing).map((vote) => vote.name),
          notPlaying: own.filter((vote) => !vote.playing).map((vote) => vote.name),
          myVote: own.find((vote) => vote.userId === String(userId))?.playing ?? null,
          eligible: Boolean(me) && (!poll.advancedOnly || me.advanced),
          rounds,
          players: [...new Set(rounds.flat().flatMap((game) => [...game.teamA, ...game.teamB]))],
          courtCount: rounds[0]?.length ?? 0,
          finishes: finishes.filter((entry) => entry.pollId === poll.id).map(({ name, court }) => ({ name, court }))
        };
      })
    });
  });

  router.put("/advanced/:userId", adminOnly, async (request, response) => {
    const { userId } = request.params;
    const advanced = request.body?.advanced;
    if (!isId(userId) || typeof advanced !== "boolean") {
      response.status(400).json({ error: "Request is invalid." });
      return;
    }
    const { rowCount } = await pool.query(
      "UPDATE club_members SET advanced = $1 WHERE club_id = $2 AND user_id = $3",
      [advanced, request.session.clubId, userId]
    );
    if (!rowCount) {
      response.status(404).json({ error: "Member not found." });
      return;
    }
    response.json({ ok: true });
  });

  router.post("/polls", adminOnly, async (request, response) => {
    const title = text(request.body?.title);
    const playDate = text(request.body?.playDate);
    const closesAt = new Date(text(request.body?.closesAt));
    const validDate = /^20\d\d-\d\d-\d\d$/.test(playDate) && !Number.isNaN(Date.parse(playDate)) &&
      new Date(playDate).toISOString().startsWith(playDate);
    if (!title || title.length > 80 || !validDate || Number.isNaN(closesAt.getTime())) {
      response.status(400).json({ error: "Enter a title, a play date and when voting ends." });
      return;
    }
    if (closesAt <= new Date()) {
      response.status(400).json({ error: "Voting must end in the future." });
      return;
    }
    await pool.query(
      "INSERT INTO polls (club_id, title, play_date, closes_at, advanced_only) VALUES ($1, $2, $3, $4, $5)",
      [request.session.clubId, title, playDate, closesAt, request.body?.advancedOnly === true]
    );
    response.status(201).json({ ok: true });
  });

  router.post("/polls/:pollId/vote", async (request, response) => {
    const playing = request.body?.playing;
    if (typeof playing !== "boolean") {
      response.status(400).json({ error: "Vote is invalid." });
      return;
    }
    await withPoll(request, response, async (db, poll) => {
      if (poll.closed) return [409, "Voting has ended."];
      if (poll.advancedOnly) {
        const { rowCount } = await db.query(
          "SELECT 1 FROM club_members WHERE club_id = $1 AND user_id = $2 AND advanced",
          [request.session.clubId, request.session.userId]
        );
        if (!rowCount) return [403, "This poll is for advanced players."];
      }
      await db.query(
        `INSERT INTO poll_votes (poll_id, user_id, playing) VALUES ($1, $2, $3)
         ON CONFLICT (poll_id, user_id) DO UPDATE SET playing = EXCLUDED.playing`,
        [poll.id, request.session.userId, playing]
      );
    });
  });

  router.post("/polls/:pollId/close", adminOnly, async (request, response) => {
    await withPoll(request, response, async (db, poll) => {
      await db.query("UPDATE polls SET closes_at = LEAST(closes_at, NOW()) WHERE id = $1", [poll.id]);
    });
  });

  router.delete("/polls/:pollId", adminOnly, async (request, response) => {
    await withPoll(request, response, async (db, poll) => {
      await db.query("DELETE FROM polls WHERE id = $1", [poll.id]);
    });
  });

  router.post("/polls/:pollId/courts", adminOnly, async (request, response) => {
    const courts = readCourts(request.body?.courts);
    if (!courts) {
      response.status(400).json({ error: "Fill every place on every court, using each player once." });
      return;
    }
    await withPoll(request, response, async (db, poll) => {
      if (!poll.closed) return [409, "Courts can be assigned after voting ends."];
      if ((await gamesOf(db, poll.id)).length) return [409, "Courts are already assigned."];
      await insertRound(db, poll.id, 1, courts);
    });
  });

  router.delete("/polls/:pollId/courts", adminOnly, async (request, response) => {
    await withPoll(request, response, async (db, poll) => {
      if (poll.completed) return [409, "This session is completed. Reopen it to make changes."];
      if ((await gamesOf(db, poll.id)).some((game) => game.scoreA !== null)) {
        return [409, "Courts cannot be redone once a result is entered."];
      }
      await db.query("DELETE FROM ladder_games WHERE poll_id = $1", [poll.id]);
      await db.query("DELETE FROM court_finishes WHERE poll_id = $1", [poll.id]);
    });
  });

  router.post("/polls/:pollId/complete", adminOnly, async (request, response) => {
    await withPoll(request, response, async (db, poll) => {
      if (!(await gamesOf(db, poll.id)).length) return [409, "Assign players to courts first."];
      await db.query("UPDATE polls SET completed_at = COALESCE(completed_at, NOW()) WHERE id = $1", [poll.id]);
    });
  });

  router.delete("/polls/:pollId/complete", adminOnly, async (request, response) => {
    await withPoll(request, response, async (db, poll) => {
      await db.query("UPDATE polls SET completed_at = NULL WHERE id = $1", [poll.id]);
    });
  });

  // Players record the court they ended on; the admin can also do it for anyone who played.
  router.put("/polls/:pollId/finish", async (request, response) => {
    const court = request.body?.court;
    const other = text(request.body?.name);
    if (court !== null && !(Number.isInteger(court) && court >= 1 && court <= MAX_COURTS)) {
      response.status(400).json({ error: "Choose a court." });
      return;
    }
    await withPoll(request, response, async (db, poll) => {
      if (!poll.completed) return [409, "Finishing courts can be entered once the session is completed."];
      const { rows: user } = await db.query("SELECT name FROM users WHERE id = $1", [request.session.userId]);
      const wanted = (other || user[0].name).toLowerCase();
      if (wanted !== user[0].name.toLowerCase() && request.session.role !== "admin") {
        return [403, "You can only enter your own finishing court."];
      }
      const games = await gamesOf(db, poll.id);
      const name = games.flatMap((game) => [...game.teamA, ...game.teamB]).find((entry) => entry.toLowerCase() === wanted);
      if (!name) return [404, "That player was not on a court in this session."];
      if (court === null) {
        await db.query("DELETE FROM court_finishes WHERE poll_id = $1 AND name = $2", [poll.id, name]);
        return;
      }
      if (court > games.filter((game) => game.round === 1).length) return [400, "That court was not used."];
      await db.query(
        `INSERT INTO court_finishes (poll_id, name, court) VALUES ($1, $2, $3)
         ON CONFLICT (poll_id, name) DO UPDATE SET court = EXCLUDED.court`,
        [poll.id, name, court]
      );
    });
  });

  // The admin, or a player on the court, picks who partners whom before the game.
  router.put("/polls/:pollId/games/:gameId/partners", async (request, response) => {
    const partners = Array.isArray(request.body?.partners) ? request.body.partners.map(text) : [];
    if (!isId(request.params.gameId) || partners.length !== 2 || partners[0] === partners[1]) {
      response.status(400).json({ error: "Choose two partners." });
      return;
    }
    await withPoll(request, response, async (db, poll) => {
      if (poll.completed) return [409, "This session is completed. Reopen it to make changes."];
      const { rows } = await db.query(
        `SELECT team_a || team_b AS players, score_a FROM ladder_games
         WHERE id = $1 AND poll_id = $2 AND round = (SELECT MAX(round) FROM ladder_games WHERE poll_id = $2)`,
        [request.params.gameId, poll.id]
      );
      const court = rows[0];
      if (!court || court.players.length !== 4) return [409, "Partners cannot be changed for this court."];
      if (court.score_a !== null) return [409, "The result is already entered."];
      if (!partners.every((name) => court.players.includes(name))) return [400, "Those players are not on this court."];
      if (request.session.role !== "admin") {
        const { rows: user } = await db.query("SELECT name FROM users WHERE id = $1", [request.session.userId]);
        if (!court.players.some((name) => name.toLowerCase() === user[0].name.toLowerCase())) {
          return [403, "Only the admin or a player on this court can choose partners."];
        }
      }
      await db.query("UPDATE ladder_games SET team_a = $1, team_b = $2 WHERE id = $3",
        [partners, court.players.filter((name) => !partners.includes(name)), request.params.gameId]);
    });
  });

  // Results can be corrected until the next round is made.
  router.put("/polls/:pollId/games/:gameId", adminOnly, async (request, response) => {
    // A walkover is stored as 11-0 so the courts move the same way as for a played game.
    const walkover = request.body?.forfeitWinner;
    const forfeit = walkover === "a" || walkover === "b";
    const { scoreA, scoreB } = forfeit
      ? { scoreA: walkover === "a" ? 11 : 0, scoreB: walkover === "b" ? 11 : 0 }
      : request.body ?? {};
    const valid = (score) => Number.isInteger(score) && score >= 0 && score <= 99;
    if (!isId(request.params.gameId) || !valid(scoreA) || !valid(scoreB) || scoreA === scoreB) {
      response.status(400).json({ error: "Enter two different scores from 0 to 99." });
      return;
    }
    await withPoll(request, response, async (db, poll) => {
      if (poll.completed) return [409, "This session is completed. Reopen it to make changes."];
      const { rowCount } = await db.query(
        `UPDATE ladder_games SET score_a = $1, score_b = $2, forfeit = $5 WHERE id = $3 AND poll_id = $4
         AND CARDINALITY(team_b) > 0 AND round = (SELECT MAX(round) FROM ladder_games WHERE poll_id = $4)`,
        [scoreA, scoreB, request.params.gameId, poll.id, forfeit]
      );
      if (!rowCount) return [409, "Choose partners first. Only the current round's results can be changed."];
    });
  });

  router.post("/polls/:pollId/next", adminOnly, async (request, response) => {
    const expected = request.body?.round;
    await withPoll(request, response, async (db, poll) => {
      if (poll.completed) return [409, "This session is completed. Reopen it to make changes."];
      const games = await gamesOf(db, poll.id);
      const round = games.at(-1)?.round;
      // A second click must not create two rounds.
      if (!round || round !== expected) return [409, "The next round was already created. Reopen the page."];
      const current = games.filter((game) => game.round === round);
      if (current.some((game) => game.scoreA === null)) return [409, "Enter the result for every court first."];
      await insertRound(db, poll.id, round + 1, nextRound(current));
    });
  });

  return router;
}

module.exports = { createLadderRouter, nextRound };
