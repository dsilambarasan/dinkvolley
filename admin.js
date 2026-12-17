const express = require("express");

const text = (value) => (typeof value === "string" ? value.trim() : "");
const isId = (value) => /^\d{1,18}$/.test(value);

// Club admin tools: member roles and player profiles of the club the admin is currently in.
function createAdminRouter(pool, { mailer, appUrl, emails } = {}) {
  const router = express.Router();

  router.use((request, response, next) => {
    if (request.session.role !== "admin") {
      response.status(403).json({ error: "Only a club admin can do this." });
      return;
    }
    next();
  });

  // Runs work in a transaction; work returns [status, message] to refuse.
  async function change(response, work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const refusal = await work(client);
      await client.query(refusal ? "ROLLBACK" : "COMMIT");
      if (refusal) response.status(refusal[0]).json({ error: refusal[1] });
      else response.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") {
        response.status(409).json({ error: "That name is already used by another player." });
        return;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  // Locking the club keeps two admins from removing each other at the same moment.
  async function findMember(db, clubId, userId) {
    await db.query("SELECT 1 FROM clubs WHERE id = $1 FOR UPDATE", [clubId]);
    const { rows } = await db.query(
      `SELECT role, (SELECT COUNT(*)::int FROM club_members WHERE club_id = $1 AND role = 'admin') AS admins
       FROM club_members WHERE club_id = $1 AND user_id = $2`,
      [clubId, userId]
    );
    return rows[0];
  }
  const lastAdmin = (member) => member.role === "admin" && member.admins === 1;

  router.get("/requests", async (request, response) => {
    const { rows } = await pool.query(
      `SELECT u.id::text AS "userId", u.name, u.email FROM join_requests r JOIN users u ON u.id = r.user_id
       WHERE r.club_id = $1 ORDER BY r.created_at`,
      [request.session.clubId]
    );
    response.json(rows);
  });

  router.post("/requests/:userId", async (request, response) => {
    const { userId } = request.params;
    const approve = request.body?.approve;
    const { clubId } = request.session;
    if (!isId(userId) || typeof approve !== "boolean") {
      response.status(400).json({ error: "Request is invalid." });
      return;
    }
    await change(response, async (db) => {
      const { rowCount } = await db.query("DELETE FROM join_requests WHERE club_id = $1 AND user_id = $2", [clubId, userId]);
      if (!rowCount) return [404, "That request is no longer waiting."];
      if (approve) {
        await db.query("INSERT INTO club_members (club_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [clubId, userId]);
      }
      const { rows } = await db.query(
        `SELECT u.name, u.email, c.name AS "clubName" FROM users u, clubs c WHERE u.id = $1 AND c.id = $2`,
        [userId, clubId]
      );
      if (rows[0] && emails) {
        emails.notify(mailer, rows[0].email, emails.joinDecision({ name: rows[0].name, clubName: rows[0].clubName, approved: approve, appUrl }));
      }
    });
  });

  router.put("/members/:userId", async (request, response) => {
    const { userId } = request.params;
    const role = request.body?.role;
    const { clubId } = request.session;
    if (!isId(userId) || !["admin", "member"].includes(role)) {
      response.status(400).json({ error: "Member or role is invalid." });
      return;
    }
    await change(response, async (db) => {
      const member = await findMember(db, clubId, userId);
      if (!member) return [404, "Member not found."];
      if (role === "member" && lastAdmin(member)) return [409, "A club needs at least one admin."];
      await db.query("UPDATE club_members SET role = $1 WHERE club_id = $2 AND user_id = $3", [role, clubId, userId]);
    });
  });

  router.delete("/members/:userId", async (request, response) => {
    const { userId } = request.params;
    const { clubId } = request.session;
    if (!isId(userId)) {
      response.status(400).json({ error: "Member ID is invalid." });
      return;
    }
    await change(response, async (db) => {
      const member = await findMember(db, clubId, userId);
      if (!member) return [404, "Member not found."];
      if (lastAdmin(member)) return [409, "A club needs at least one admin."];
      const values = [clubId, userId];
      await db.query("DELETE FROM club_members WHERE club_id = $1 AND user_id = $2", values);
      await db.query(
        `DELETE FROM tournament_organizers WHERE user_id = $2
         AND tournament_id IN (SELECT id FROM tournaments WHERE club_id = $1)`,
        values
      );
      await db.query("DELETE FROM sessions WHERE club_id = $1 AND user_id = $2", values);
      await db.query("DELETE FROM invites WHERE club_id = $1 AND created_by = $2", values);
    });
  });

  function readProfile(body) {
    const name = text(body?.name);
    const skillLevel = text(body?.skillLevel) || "New player";
    // Commas separate players in the team form, so a name cannot contain one.
    if (!name || name.length > 50 || name.includes(",") || skillLevel.length > 40) return null;
    return { name, skillLevel };
  }
  const badProfile = { error: "Enter a name (up to 50 characters, no commas) and a level up to 40 characters." };

  router.post("/players", async (request, response) => {
    const profile = readProfile(request.body);
    if (!profile) {
      response.status(400).json(badProfile);
      return;
    }
    await change(response, async (db) => {
      await db.query("INSERT INTO players (name, skill_level, club_id) VALUES ($1, $2, $3)",
        [profile.name, profile.skillLevel, request.session.clubId]);
    });
  });

  // Renaming also updates the club's tournaments, so the player is not listed twice.
  router.put("/players/:playerId", async (request, response) => {
    const { playerId } = request.params;
    const { clubId } = request.session;
    const profile = readProfile(request.body);
    if (!isId(playerId) || !profile) {
      response.status(400).json(badProfile);
      return;
    }
    await change(response, async (db) => {
      const { rows } = await db.query("SELECT name FROM players WHERE id = $1 AND club_id = $2 FOR UPDATE", [playerId, clubId]);
      if (!rows[0]) return [404, "Player not found."];
      const oldName = rows[0].name;
      await db.query("UPDATE players SET name = $1, skill_level = $2 WHERE id = $3", [profile.name, profile.skillLevel, playerId]);
      if (oldName === profile.name) return;
      await db.query(
        `UPDATE tournament_players SET name = $1 WHERE LOWER(name) = LOWER($2)
         AND tournament_id IN (SELECT id FROM tournaments WHERE club_id = $3)`,
        [profile.name, oldName, clubId]
      );
      await db.query(
        `UPDATE tournament_teams SET players =
           ARRAY(SELECT CASE WHEN LOWER(p) = LOWER($2) THEN $1 ELSE p END FROM unnest(players) WITH ORDINALITY AS x(p, i) ORDER BY i)
         WHERE tournament_id IN (SELECT id FROM tournaments WHERE club_id = $3)`,
        [profile.name, oldName, clubId]
      );
    });
  });

  router.delete("/players/:playerId", async (request, response) => {
    if (!isId(request.params.playerId)) {
      response.status(400).json({ error: "Player ID is invalid." });
      return;
    }
    await change(response, async (db) => {
      await db.query("DELETE FROM players WHERE id = $1 AND club_id = $2", [request.params.playerId, request.session.clubId]);
    });
  });

  return router;
}

module.exports = { createAdminRouter };
