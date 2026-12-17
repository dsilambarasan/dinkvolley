const express = require("express");

const text = (value) => (typeof value === "string" ? value.trim() : "");
const isId = (value) => /^\d{1,18}$/.test(value);

// Portal-wide tools for super admins: accounts, clubs, memberships and tournaments.
function createSuperRouter(pool, hashPassword, { mailer, emails, appUrl }) {
  const router = express.Router();

  router.use((request, response, next) => {
    if (!request.session.isSuper) {
      response.status(403).json({ error: "Only a super admin can do this." });
      return;
    }
    for (const value of Object.values(request.body ?? {})) {
      if (value !== null && typeof value === "object") {
        response.status(400).json({ error: "Request is invalid." });
        return;
      }
    }
    next();
  });

  const refuse = (response, status, error) => response.status(status).json({ error });
  const done = (response, result) => (result.rowCount ? response.json({ ok: true }) : refuse(response, 404, "Not found."));

  router.get("/overview", async (_request, response) => {
    const [users, memberships, clubs, tournaments, players] = await Promise.all([
      pool.query(`SELECT id::text AS id, name, email, is_super AS "isSuper", (suspended_at IS NOT NULL) AS suspended,
                         CASE WHEN avatar IS NULL THEN NULL ELSE avatar_version END AS avatar FROM users ORDER BY LOWER(name)`),
      pool.query(`SELECT m.user_id::text AS "userId", c.id::text AS "clubId", c.name, m.role
                  FROM club_members m JOIN clubs c ON c.id = m.club_id ORDER BY LOWER(c.name)`),
      pool.query(`SELECT c.id::text AS id, c.name, (SELECT COUNT(*)::int FROM club_members m WHERE m.club_id = c.id) AS members
                  FROM clubs c ORDER BY LOWER(c.name)`),
      pool.query(`SELECT t.id::text AS id, t.name, t.status, c.name AS "clubName"
                  FROM tournaments t JOIN clubs c ON c.id = t.club_id ORDER BY LOWER(c.name), t.created_at DESC`),
      // Players without accounts are matched across clubs by name.
      pool.query(`SELECT MIN(p.name) AS name, ARRAY_AGG(c.name ORDER BY LOWER(c.name)) AS clubs
                  FROM players p JOIN clubs c ON c.id = p.club_id GROUP BY LOWER(p.name) ORDER BY LOWER(p.name)`)
    ]);
    response.json({
      users: users.rows.map((user) => ({ ...user, clubs: memberships.rows.filter((m) => m.userId === user.id) })),
      clubs: clubs.rows,
      tournaments: tournaments.rows,
      players: players.rows
    });
  });

  router.put("/users/:userId", async (request, response) => {
    const { userId } = request.params;
    const name = text(request.body?.name);
    const email = text(request.body?.email).toLowerCase();
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    if (!isId(userId) || !name || name.length > 50 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return refuse(response, 400, "Enter a name and a valid email.");
    }
    if (password && (password.length < 8 || password.length > 128)) {
      return refuse(response, 400, "Use a password of 8 to 128 characters, or leave it empty.");
    }
    const passwordHash = password ? await hashPassword(password) : null;
    try {
      const { rows } = await pool.query(
        `UPDATE users u SET name = $1, email = $2, password_hash = COALESCE($3, u.password_hash)
         FROM (SELECT id, email FROM users WHERE id = $4 FOR UPDATE) old
         WHERE u.id = old.id RETURNING LOWER(old.email) <> $2 AS "emailChanged"`,
        [name, email, passwordHash, userId]
      );
      if (!rows[0]) return refuse(response, 404, "Not found.");
      // A new password or email signs that person out everywhere (except your own current session).
      if (passwordHash || rows[0].emailChanged) {
        await pool.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [userId, request.session.tokenHash]);
      }
      response.json({ ok: true });
      if (passwordHash) emails.notify(mailer, email, emails.passwordChanged({ name, appUrl, by: "admin" }));
    } catch (error) {
      if (error.code === "23505") return refuse(response, 409, "Another account uses that email.");
      throw error;
    }
  });

  // Creates an account for someone, optionally placing them in a club.
  router.post("/users", async (request, response) => {
    const name = text(request.body?.name);
    const email = text(request.body?.email).toLowerCase();
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const clubId = text(request.body?.clubId);
    const role = request.body?.role === "admin" ? "admin" : "member";
    if (!name || name.length > 50 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return refuse(response, 400, "Enter a name and a valid email.");
    }
    if (password.length < 8 || password.length > 128) return refuse(response, 400, "Use a temporary password of 8 to 128 characters.");
    if (clubId && !isId(clubId)) return refuse(response, 400, "Request is invalid.");
    const passwordHash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id::text AS id",
        [name, email, passwordHash]
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return refuse(response, 409, "An account with that email already exists.");
      }
      if (clubId) {
        const added = await client.query(
          "INSERT INTO club_members (club_id, user_id, role) SELECT id, $2, $3 FROM clubs WHERE id = $1", [clubId, rows[0].id, role]
        );
        if (!added.rowCount) {
          await client.query("ROLLBACK");
          return refuse(response, 404, "That club was not found.");
        }
      }
      await client.query("COMMIT");
      response.status(201).json({ id: rows[0].id });
      emails.notify(mailer, email, emails.welcome({ name, appUrl, byAdmin: true }));
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });

  // Suspending blocks sign-in and signs the person out everywhere. Their clubs, games and results stay as they are.
  router.put("/users/:userId/suspend", async (request, response) => {
    const { userId } = request.params;
    const suspended = request.body?.suspended;
    if (!isId(userId) || typeof suspended !== "boolean") return refuse(response, 400, "Request is invalid.");
    if (suspended && userId === String(request.session.userId)) return refuse(response, 409, "You cannot suspend your own account.");
    const result = await pool.query(
      `UPDATE users SET suspended_at = CASE WHEN $2 THEN COALESCE(suspended_at, NOW()) ELSE NULL END
       WHERE id = $1 AND (NOT $2 OR NOT is_super)`, [userId, suspended]
    );
    if (!result.rowCount) {
      const exists = await pool.query("SELECT 1 FROM users WHERE id = $1", [userId]);
      return exists.rowCount ? refuse(response, 409, "Remove super admin from this account before suspending it.") : refuse(response, 404, "Not found.");
    }
    if (suspended) await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
    response.json({ ok: true });
  });

  // For photos that should not be shown.
  router.delete("/users/:userId/avatar", async (request, response) => {
    if (!isId(request.params.userId)) return refuse(response, 400, "Request is invalid.");
    done(response, await pool.query("UPDATE users SET avatar = NULL, avatar_version = avatar_version + 1 WHERE id = $1", [request.params.userId]));
  });

  // Makes someone a super admin, or takes it away. You cannot remove your own, so one always remains.
  router.put("/users/:userId/super", async (request, response) => {
    const { userId } = request.params;
    const isSuper = request.body?.isSuper;
    if (!isId(userId) || typeof isSuper !== "boolean") return refuse(response, 400, "Request is invalid.");
    if (!isSuper && userId === String(request.session.userId)) {
      return refuse(response, 409, "You cannot remove your own super admin role. Ask another super admin to do it.");
    }
    const result = await pool.query("UPDATE users SET is_super = $2 WHERE id = $1", [userId, isSuper]);
    if (result.rowCount && !isSuper) {
      // Anyone now outside the club they were viewing as a super admin is moved out of it.
      await pool.query(
        `UPDATE sessions SET club_id = NULL WHERE user_id = $1
         AND club_id NOT IN (SELECT club_id FROM club_members WHERE user_id = $1)`, [userId]
      );
    }
    done(response, result);
  });

  // Adds a user to a club, or changes their role there.
  router.put("/clubs/:clubId/members/:userId", async (request, response) => {
    const { clubId, userId } = request.params;
    const role = request.body?.role;
    if (!isId(clubId) || !isId(userId) || !["admin", "member"].includes(role)) return refuse(response, 400, "Request is invalid.");
    done(response, await pool.query(
      `INSERT INTO club_members (club_id, user_id, role)
       SELECT c.id, u.id, $3 FROM clubs c, users u WHERE c.id = $1 AND u.id = $2
       ON CONFLICT (club_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [clubId, userId, role]
    ));
  });

  router.delete("/clubs/:clubId/members/:userId", async (request, response) => {
    const { clubId, userId } = request.params;
    if (!isId(clubId) || !isId(userId)) return refuse(response, 400, "Request is invalid.");
    const result = await pool.query("DELETE FROM club_members WHERE club_id = $1 AND user_id = $2", [clubId, userId]);
    await pool.query(
      `DELETE FROM tournament_organizers WHERE user_id = $2
       AND tournament_id IN (SELECT id FROM tournaments WHERE club_id = $1)`,
      [clubId, userId]
    );
    await pool.query("DELETE FROM invites WHERE club_id = $1 AND created_by = $2", [clubId, userId]);
    await pool.query(
      "DELETE FROM sessions s WHERE s.club_id = $1 AND s.user_id = $2 AND EXISTS (SELECT 1 FROM users u WHERE u.id = $2 AND NOT u.is_super)",
      [clubId, userId]
    );
    done(response, result);
  });

  for (const [path, table, limit] of [["clubs", "clubs", 60], ["tournaments", "tournaments", 80]]) {
    router.put(`/${path}/:id`, async (request, response) => {
      const name = text(request.body?.name);
      if (!isId(request.params.id) || !name || name.length > limit) return refuse(response, 400, `Enter a name of up to ${limit} characters.`);
      done(response, await pool.query(`UPDATE ${table} SET name = $1 WHERE id = $2`, [name, request.params.id]));
    });
  }

  router.delete("/tournaments/:id", async (request, response) => {
    if (!isId(request.params.id)) return refuse(response, 400, "Request is invalid.");
    done(response, await pool.query("DELETE FROM tournaments WHERE id = $1", [request.params.id]));
  });

  router.delete("/clubs/:id", async (request, response) => {
    const { id } = request.params;
    if (!isId(id)) return refuse(response, 400, "Request is invalid.");
    // Keep people signed in; they simply stop being in this club.
    await pool.query("UPDATE sessions SET club_id = NULL WHERE club_id = $1", [id]);
    done(response, await pool.query("DELETE FROM clubs WHERE id = $1", [id]));
  });

  return router;
}

module.exports = { createSuperRouter };
