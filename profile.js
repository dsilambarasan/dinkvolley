const express = require("express");

const text = (value) => (typeof value === "string" ? value.trim() : "");
const MAX_PHOTO = 300 * 1024;

// A person's own profile: display name, photo and password.
function createProfileRouter(pool, { hashPassword, verifyPassword, mailer, emails, appUrl }) {
  const router = express.Router();
  const refuse = (response, status, error) => response.status(status).json({ error });

  // Photos are small JPEGs (the page shrinks them first), kept in the database.
  router.get("/avatar/:userId", async (request, response) => {
    const { userId } = request.params;
    if (!/^\d{1,18}$/.test(userId)) return refuse(response, 404, "Not found.");
    // Yourself, a super admin, or someone who shares a club with you.
    const { rows } = await pool.query(
      `SELECT u.avatar FROM users u
       WHERE u.id = $1 AND u.avatar IS NOT NULL AND ($1::bigint = $2::bigint OR $3::boolean
         OR EXISTS (SELECT 1 FROM club_members a JOIN club_members b ON b.club_id = a.club_id WHERE a.user_id = $1 AND b.user_id = $2))`,
      [userId, request.session.userId, request.session.isSuper]
    );
    if (!rows[0]) return refuse(response, 404, "Not found.");
    response.set({ "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" }).send(rows[0].avatar);
  });

  router.put("/avatar", express.raw({ type: "image/jpeg", limit: MAX_PHOTO }), async (request, response) => {
    const image = request.body;
    const valid = Buffer.isBuffer(image) && image.length > 200 && image.length <= MAX_PHOTO &&
      image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff && image.at(-2) === 0xff && image.at(-1) === 0xd9;
    if (!valid) return refuse(response, 400, "Choose a JPEG, PNG or WebP photo under 300 KB after resizing.");
    const { rows } = await pool.query(
      "UPDATE users SET avatar = $2, avatar_version = avatar_version + 1 WHERE id = $1 RETURNING avatar_version AS version",
      [request.session.userId, image]
    );
    response.json({ version: rows[0].version });
  });

  router.delete("/avatar", async (request, response) => {
    await pool.query("UPDATE users SET avatar = NULL, avatar_version = avatar_version + 1 WHERE id = $1", [request.session.userId]);
    response.json({ ok: true });
  });

  // A new name is carried into the clubs' players, tournaments, teams and King of the Court lists, so nobody appears twice.
  router.put("/", async (request, response) => {
    const name = text(request.body?.name);
    if (!name || name.length > 50) return refuse(response, 400, "Enter a name of up to 50 characters.");
    const { userId } = request.session;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT name FROM users WHERE id = $1 FOR UPDATE", [userId]);
      const oldName = rows[0].name;
      if (oldName !== name) {
        await client.query("UPDATE users SET name = $1 WHERE id = $2", [name, userId]);
        const clubs = "(SELECT club_id FROM club_members WHERE user_id = $3)";
        const swap = (column) => `ARRAY(SELECT CASE WHEN LOWER(p) = LOWER($2) THEN $1 ELSE p END FROM unnest(${column}) WITH ORDINALITY AS x(p, i) ORDER BY i)`;
        const args = [name, oldName, userId];
        await client.query(`UPDATE players SET name = $1 WHERE LOWER(name) = LOWER($2) AND club_id IN ${clubs}`, args);
        await client.query(`UPDATE tournament_players SET name = $1 WHERE LOWER(name) = LOWER($2)
                            AND tournament_id IN (SELECT id FROM tournaments WHERE club_id IN ${clubs})`, args);
        await client.query(`UPDATE tournament_teams SET players = ${swap("players")}
                            WHERE tournament_id IN (SELECT id FROM tournaments WHERE club_id IN ${clubs})`, args);
        await client.query(`UPDATE casual_games SET team_a = ${swap("team_a")}, team_b = ${swap("team_b")} WHERE club_id IN ${clubs}`, args);
        await client.query(`UPDATE ladder_games SET team_a = ${swap("team_a")}, team_b = ${swap("team_b")}
                            WHERE poll_id IN (SELECT id FROM polls WHERE club_id IN ${clubs})`, args);
        await client.query(`UPDATE court_finishes SET name = $1 WHERE LOWER(name) = LOWER($2)
                            AND poll_id IN (SELECT id FROM polls WHERE club_id IN ${clubs})`, args);
      }
      await client.query("COMMIT");
      response.json({ name });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") return refuse(response, 409, "Someone in your club already uses that name.");
      throw error;
    } finally {
      client.release();
    }
  });

  router.put("/password", async (request, response) => {
    const current = typeof request.body?.current === "string" ? request.body.current : "";
    const next = typeof request.body?.password === "string" ? request.body.password : "";
    if (next.length < 8 || next.length > 128) return refuse(response, 400, "Use a password of 8 to 128 characters.");
    const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [request.session.userId]);
    // Accounts that only use Google have no password yet, so they can set one without a current password.
    if (rows[0].password_hash && !(await verifyPassword(current, rows[0].password_hash))) {
      return refuse(response, 403, "Your current password is not right.");
    }
    await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await hashPassword(next), request.session.userId]);
    await pool.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [request.session.userId, request.session.tokenHash]);
    response.json({ ok: true });
    emails.notify(mailer, request.session.email, emails.passwordChanged({ name: request.session.name, appUrl }));
  });

  return router;
}

module.exports = { createProfileRouter };
