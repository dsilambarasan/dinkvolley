const express = require("express");

const isId = (value) => /^\d{1,18}$/.test(value);
const PAGE = 20;

// A message board for each club, and a discussion for each tournament. Members post, reply and delete
// their own posts. Club admins can delete any, and so can the organizers of a tournament in its discussion.
function createBoardRouter(pool) {
  const router = express.Router();
  const refuse = (response, status, error) => response.status(status).json({ error });

  // The tournament named in a request, if any. It must belong to the member's own club.
  async function scope(request, response, value) {
    if (value == null || value === "") return { tournamentId: null };
    const id = String(value);
    if (!isId(id)) {
      refuse(response, 400, "Request is invalid.");
      return null;
    }
    const { rowCount } = await pool.query("SELECT 1 FROM tournaments WHERE id = $1 AND club_id = $2", [id, request.session.clubId]);
    if (!rowCount) {
      refuse(response, 404, "Tournament not found.");
      return null;
    }
    return { tournamentId: id };
  }

  router.get("/", async (request, response) => {
    const { clubId, userId, role } = request.session;
    const where = await scope(request, response, request.query.tournamentId);
    if (!where) return;
    const before = typeof request.query.before === "string" && isId(request.query.before) ? request.query.before : null;
    const columns = `p.id::text AS id, p.parent_id::text AS "parentId", p.body, p.created_at AS "createdAt",
      u.id::text AS "userId", u.name, CASE WHEN u.avatar IS NULL THEN NULL ELSE u.avatar_version END AS avatar`;
    const { rows: top } = await pool.query(
      `SELECT ${columns} FROM board_posts p JOIN users u ON u.id = p.user_id
       WHERE p.club_id = $1 AND p.parent_id IS NULL AND p.tournament_id IS NOT DISTINCT FROM $3::bigint
         AND ($2::bigint IS NULL OR p.id < $2::bigint)
       ORDER BY p.id DESC LIMIT ${PAGE + 1}`,
      [clubId, before, where.tournamentId]
    );
    // Organizers of this tournament look after its discussion.
    const organizer = where.tournamentId !== null && (await pool.query(
      "SELECT 1 FROM tournament_organizers WHERE tournament_id = $1 AND user_id = $2", [where.tournamentId, userId]
    )).rowCount > 0;
    const hasMore = top.length > PAGE;
    const posts = top.slice(0, PAGE);
    const { rows: replies } = posts.length
      ? await pool.query(
          `SELECT ${columns} FROM board_posts p JOIN users u ON u.id = p.user_id
           WHERE p.club_id = $1 AND p.parent_id = ANY($2::bigint[]) ORDER BY p.id`,
          [clubId, posts.map((post) => post.id)]
        )
      : { rows: [] };
    const mark = (post) => ({ ...post, canDelete: role === "admin" || organizer || post.userId === String(userId) });
    response.json({
      hasMore,
      posts: posts.map((post) => ({ ...mark(post), replies: replies.filter((reply) => reply.parentId === post.id).map(mark) }))
    });
  });

  router.post("/", async (request, response) => {
    const { clubId, userId } = request.session;
    const body = typeof request.body?.body === "string" ? request.body.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim() : "";
    const where = await scope(request, response, request.body?.tournamentId);
    if (!where) return;
    const parentId = request.body?.parentId == null ? null : String(request.body.parentId);
    if (!body || body.length > 1000) return refuse(response, 400, "Write a message of up to 1000 characters.");
    if (parentId !== null && !isId(parentId)) return refuse(response, 400, "Request is invalid.");
    const { rows: recent } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM board_posts WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 minute'", [userId]
    );
    if (recent[0].count >= 6) return refuse(response, 429, "You are posting very fast. Please wait a minute.");
    // A reply goes under a post of this club (replies to replies are not used).
    const { rowCount } = await pool.query(
      `INSERT INTO board_posts (club_id, user_id, parent_id, body, tournament_id)
       SELECT $1, $2, $3::bigint, $4, $5::bigint WHERE $3::bigint IS NULL
          OR EXISTS (SELECT 1 FROM board_posts WHERE id = $3::bigint AND club_id = $1 AND parent_id IS NULL
                     AND tournament_id IS NOT DISTINCT FROM $5::bigint)`,
      [clubId, userId, parentId, body, where.tournamentId]
    );
    if (!rowCount) return refuse(response, 404, "That post is no longer there.");
    response.status(201).json({ ok: true });
  });

  router.delete("/:postId", async (request, response) => {
    const { clubId, userId, role } = request.session;
    if (!isId(request.params.postId)) return refuse(response, 400, "Request is invalid.");
    const { rowCount } = await pool.query(
      `DELETE FROM board_posts p WHERE p.id = $1 AND p.club_id = $2 AND ($3 OR p.user_id = $4 OR EXISTS (
         SELECT 1 FROM tournament_organizers o WHERE o.tournament_id = p.tournament_id AND o.user_id = $4))`,
      [request.params.postId, clubId, role === "admin", userId]
    );
    if (!rowCount) return refuse(response, 404, "That post is not there, or you cannot delete it.");
    response.json({ ok: true });
  });

  return router;
}

module.exports = { createBoardRouter };
