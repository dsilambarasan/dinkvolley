const crypto = require("node:crypto");
const { promisify } = require("node:util");
const express = require("express");

const scrypt = promisify(crypto.scrypt);
const SESSION_DAYS = 30;
const INVITE_DAYS = 7;
const RESET_MINUTES = 60;

const randomToken = () => crypto.randomBytes(32).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
const text = (value) => (typeof value === "string" ? value.trim() : "");

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `${salt.toString("base64")}:${key.toString("base64")}`;
}

async function verifyPassword(password, stored) {
  const [salt, key] = String(stored).split(":");
  if (!salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function readCookie(request, name) {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createAuth(pool, { appUrl, googleClientId, googleClientSecret, mailer, emails }) {
  const googleEnabled = Boolean(googleClientId && googleClientSecret);
  const redirectUri = `${appUrl}/auth/google/callback`;
  const cookieOptions = { httpOnly: true, sameSite: "lax", secure: appUrl.startsWith("https:"), path: "/" };

  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createClub(db, userId, name) {
    // The lock makes sure only one club can ever be "the first".
    await db.query("LOCK TABLE clubs IN EXCLUSIVE MODE");
    // Names are compared ignoring case and extra spaces, so "Riverside  PC" and "riverside pc" count as the same club.
    const clean = name.replace(/\s+/g, " ").trim().slice(0, 60);
    const { rows: taken } = await db.query("SELECT 1 FROM clubs WHERE LOWER(btrim(regexp_replace(name, '\\s+', ' ', 'g'))) = LOWER($1)", [clean]);
    if (taken.length) {
      throw new HttpError(409, `A club named "${clean}" already exists. Choose a different name, or ask that club's admin for an invite link.`);
    }
    const { rows: existing } = await db.query("SELECT 1 FROM clubs LIMIT 1");
    const { rows } = await db.query("INSERT INTO clubs (name) VALUES ($1) RETURNING id", [clean]);
    const clubId = rows[0].id;
    await db.query("INSERT INTO club_members (club_id, user_id, role) VALUES ($1, $2, 'admin')", [clubId, userId]);
    if (existing.length === 0) {
      // Data saved before accounts existed goes to the first club.
      for (const table of ["players", "saved_games", "tournaments"]) {
        await db.query(`UPDATE ${table} SET club_id = $1 WHERE club_id IS NULL`, [clubId]);
      }
      await db.query("UPDATE matches SET id = $1 WHERE id = 'current'", [String(clubId)]);
    }
    await db.query(
      "INSERT INTO matches (id, team_a, team_b) VALUES ($1, 'Team one', 'Team two') ON CONFLICT (id) DO NOTHING",
      [String(clubId)]
    );
    return clubId;
  }

  async function findInvite(db, token) {
    if (!token) return null;
    const { rows } = await db.query(
      `SELECT c.id AS "clubId", c.name AS "clubName"
       FROM invites i JOIN clubs c ON c.id = i.club_id
       WHERE i.token_hash = $1 AND i.expires_at > NOW()`,
      [hashToken(token)]
    );
    return rows[0] ?? null;
  }

  async function requireInvite(db, token) {
    const invite = await findInvite(db, token);
    if (!invite) throw new HttpError(410, "This invite link has expired or was turned off.");
    return invite;
  }

  async function joinClub(db, userId, clubId) {
    await db.query(
      "INSERT INTO club_members (club_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [clubId, userId]
    );
    await db.query("DELETE FROM join_requests WHERE club_id = $1 AND user_id = $2", [clubId, userId]);
  }

  // Joins the invited club, or picks the user's first club. A club is only created when named.
  async function chooseClub(db, user, inviteToken, clubName) {
    if (inviteToken) {
      const invite = await requireInvite(db, inviteToken);
      await joinClub(db, user.id, invite.clubId);
      return invite.clubId;
    }
    const { rows } = await db.query(
      "SELECT club_id FROM club_members WHERE user_id = $1 ORDER BY joined_at LIMIT 1",
      [user.id]
    );
    return rows[0]?.club_id ?? (clubName ? createClub(db, user.id, clubName) : null);
  }

  async function startSession(response, userId, clubId) {
    const token = randomToken();
    await pool.query("DELETE FROM sessions WHERE expires_at < NOW()");
    await pool.query(
      `INSERT INTO sessions (token_hash, user_id, club_id, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(days => $4))`,
      [hashToken(token), userId, clubId, SESSION_DAYS]
    );
    response.cookie("rally_session", token, { ...cookieOptions, maxAge: SESSION_DAYS * 86400000 });
  }

  async function loadSession(request) {
    const token = readCookie(request, "rally_session");
    if (!token) return null;
    const { rows } = await pool.query(
      `SELECT u.id AS "userId", u.name, u.email, s.club_id AS "clubId", c.name AS "clubName", m.role, u.is_super AS "isSuper", s.token_hash AS "tokenHash"
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN clubs c ON c.id = s.club_id
       LEFT JOIN memberships m ON m.club_id = s.club_id AND m.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.suspended_at IS NULL AND (s.club_id IS NULL OR m.user_id IS NOT NULL)`,
      [hashToken(token)]
    );
    const session = rows[0] ?? null;
    if (session && session.clubId === null) {
      // Someone approved into a club after signing in starts using it straight away.
      const { rowCount } = await pool.query(
        `UPDATE sessions SET club_id = (SELECT club_id FROM memberships WHERE user_id = $1 ORDER BY joined_at LIMIT 1)
         WHERE token_hash = $2 AND EXISTS (SELECT 1 FROM memberships WHERE user_id = $1)`,
        [session.userId, session.tokenHash]
      );
      if (rowCount) return loadSession(request);
    }
    return session;
  }

  async function requireAuth(request, response, next) {
    request.session = await loadSession(request);
    if (!request.session) {
      response.status(401).json({ error: "Please log in." });
      return;
    }
    next();
  }

  function requireClub(request, response, next) {
    if (!request.session.clubId) {
      response.status(409).json({ error: "Join or create a club first." });
      return;
    }
    next();
  }

  // Simple in-memory limit on password guessing and account creation.
  const attempts = new Map();
  function rateLimit(request, response, next) {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.resetAt < now) attempts.delete(key);
    const key = `${request.path}|${request.ip}`;
    const entry = attempts.get(key) ?? { count: 0, resetAt: now + 15 * 60000 };
    attempts.set(key, entry);
    if (++entry.count > 20) {
      response.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
      return;
    }
    next();
  }

  const router = express.Router();

  router.get("/api/auth/config", async (request, response) => {
    const invite = await findInvite(pool, text(request.query.invite));
    const session = await loadSession(request);
    response.json({
      google: googleEnabled,
      inviteClubName: invite?.clubName ?? null,
      signedInAs: session?.name ?? null
    });
  });

  router.post("/api/auth/register", rateLimit, async (request, response) => {
    const name = text(request.body?.name);
    const email = text(request.body?.email).toLowerCase();
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const inviteToken = text(request.body?.invite);
    const clubName = text(request.body?.clubName);
    if (!name || name.length > 50) throw new HttpError(400, "Enter your name (up to 50 characters).");
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
    if (password.length < 8 || password.length > 128) throw new HttpError(400, "Use a password of 8 to 128 characters.");

    const passwordHash = await hashPassword(password);
    const { userId, clubId } = await transaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING id, name`,
        [name, email, passwordHash]
      );
      if (!rows[0]) throw new HttpError(409, "An account with that email already exists. Log in instead.");
      return { userId: rows[0].id, clubId: await chooseClub(db, rows[0], inviteToken, clubName) };
    });
    await startSession(response, userId, clubId);
    response.status(201).json({ ok: true });
    emails.notify(mailer, email, emails.welcome({ name, appUrl }));
  });

  router.post("/api/auth/login", rateLimit, async (request, response) => {
    const email = text(request.body?.email).toLowerCase();
    const password = typeof request.body?.password === "string" ? request.body.password.slice(0, 128) : "";
    const { rows } = await pool.query("SELECT id, name, password_hash, suspended_at FROM users WHERE LOWER(email) = $1", [email]);
    const user = rows[0];
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      throw new HttpError(401, "Wrong email or password.");
    }
    if (user.suspended_at) throw new HttpError(403, "This account is suspended. Ask a club admin for help.");
    const clubId = await transaction((db) => chooseClub(db, user, text(request.body?.invite)));
    await startSession(response, user.id, clubId);
    response.json({ ok: true });
  });

  // Always answers the same way, so nobody can use this to find out which emails have accounts.
  router.post("/api/auth/forgot", rateLimit, async (request, response) => {
    const email = text(request.body?.email).toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
    let message = null;
    const { rows } = await pool.query("SELECT id, name FROM users WHERE LOWER(email) = $1 AND suspended_at IS NULL", [email]);
    const user = rows[0];
    if (user) {
      await pool.query("DELETE FROM password_resets WHERE expires_at < NOW()");
      // At most one email a minute and five an hour for each account.
      const { rows: recent } = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 minute')::int AS minute,
                COUNT(*)::int AS hour FROM password_resets WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`, [user.id]
      );
      if (recent[0].minute === 0 && recent[0].hour < 5) {
        const token = randomToken();
        await pool.query(
          "INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + make_interval(mins => $3))",
          [hashToken(token), user.id, RESET_MINUTES]
        );
        message = emails.reset({ name: user.name, link: `${appUrl}/reset#${token}`, appUrl });
      }
    }
    response.json({ ok: true });
    // After answering, so the reply takes the same time whether or not an email goes out.
    if (message) emails.notify(mailer, email, message);
  });

  router.post("/api/auth/reset", rateLimit, async (request, response) => {
    const token = text(request.body?.token);
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    if (password.length < 8 || password.length > 128) throw new HttpError(400, "Use a password of 8 to 128 characters.");
    const passwordHash = await hashPassword(password);
    const done = await transaction(async (db) => {
      const { rows } = await db.query(
        `DELETE FROM password_resets r USING users u
         WHERE r.token_hash = $1 AND r.expires_at > NOW() AND u.id = r.user_id AND u.suspended_at IS NULL
         RETURNING r.user_id`,
        [hashToken(token)]
      );
      if (!rows[0]) return false;
      const { rows: person } = await db.query("UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING name, email", [passwordHash, rows[0].user_id]);
      // Whoever may have had the old password loses access, and any other links stop working.
      await db.query("DELETE FROM sessions WHERE user_id = $1", [rows[0].user_id]);
      await db.query("DELETE FROM password_resets WHERE user_id = $1", [rows[0].user_id]);
      return person[0];
    });
    if (!done) throw new HttpError(410, "This link has expired or was already used. Ask for a new one.");
    response.json({ ok: true });
    emails.notify(mailer, done.email, emails.passwordChanged({ name: done.name, appUrl }));
  });

  router.post("/api/auth/logout", async (request, response) => {
    const token = readCookie(request, "rally_session");
    if (token) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    response.clearCookie("rally_session", cookieOptions).json({ ok: true });
  });

  router.get("/api/me", requireAuth, async (request, response) => {
    const { userId, name, email, clubId, clubName, role } = request.session;
    const { rows: clubs } = await pool.query(
      `SELECT c.id::text AS id, c.name FROM memberships m JOIN clubs c ON c.id = m.club_id
       WHERE m.user_id = $1 ORDER BY m.joined_at`,
      [userId]
    );
    const { rows: members } = await pool.query(
      `SELECT u.id::text AS id, u.name, m.role FROM club_members m JOIN users u ON u.id = m.user_id
       WHERE m.club_id = $1 ORDER BY m.joined_at`,
      [clubId]
    );
    const { rows: pending } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM join_requests WHERE club_id = $1",
      [role === "admin" ? clubId : null]
    );
    const { rows: photo } = await pool.query("SELECT (avatar IS NOT NULL) AS has, avatar_version AS version FROM users WHERE id = $1", [userId]);
    response.json({ avatar: photo[0].has ? photo[0].version : null, hasPassword: Boolean((await pool.query("SELECT 1 FROM users WHERE id = $1 AND password_hash IS NOT NULL", [userId])).rowCount), isSuper: request.session.isSuper, pendingRequests: pending[0].count, userId: String(userId), name, email, role, clubId: clubId === null ? null : String(clubId), clubName, clubs, members });
  });

  router.post("/api/me/club", requireAuth, async (request, response) => {
    const clubId = text(request.body?.clubId);
    if (!/^\d{1,18}$/.test(clubId)) throw new HttpError(400, "Club ID is invalid.");
    const { rowCount } = await pool.query(
      `UPDATE sessions SET club_id = $1 WHERE token_hash = $2
       AND EXISTS (SELECT 1 FROM memberships WHERE club_id = $1 AND user_id = $3)`,
      [clubId, request.session.tokenHash, request.session.userId]
    );
    if (!rowCount) throw new HttpError(404, "Club not found.");
    response.json({ ok: true });
  });

  router.post("/api/clubs", requireAuth, async (request, response) => {
    const name = text(request.body?.name);
    if (!name || name.length > 60) throw new HttpError(400, "Enter a club name (up to 60 characters).");
    await transaction(async (db) => {
      const clubId = await createClub(db, request.session.userId, name);
      await db.query("UPDATE sessions SET club_id = $1 WHERE token_hash = $2", [clubId, request.session.tokenHash]);
    });
    response.status(201).json({ ok: true });
  });

  router.get("/api/clubs/search", requireAuth, async (request, response) => {
    const query = text(request.query.q);
    if (query.length < 2 || query.length > 60) throw new HttpError(400, "Type at least 2 letters of the club name.");
    const { rows } = await pool.query(
      `SELECT c.id::text AS id, c.name,
         (SELECT COUNT(*)::int FROM club_members m WHERE m.club_id = c.id) AS members,
         CASE
           WHEN EXISTS (SELECT 1 FROM club_members m WHERE m.club_id = c.id AND m.user_id = $2) THEN 'member'
           WHEN EXISTS (SELECT 1 FROM join_requests r WHERE r.club_id = c.id AND r.user_id = $2) THEN 'requested'
           ELSE 'none'
         END AS status
       FROM clubs c WHERE c.name ILIKE $1 ORDER BY LOWER(c.name), c.id LIMIT 20`,
      [`%${query.replace(/[\\%_]/g, "\\$&")}%`, request.session.userId]
    );
    response.json(rows);
  });

  const clubIdParam = (request) => {
    if (!/^\d{1,18}$/.test(request.params.clubId)) throw new HttpError(400, "Club ID is invalid.");
    return request.params.clubId;
  };

  router.post("/api/clubs/:clubId/request", requireAuth, async (request, response) => {
    const clubId = clubIdParam(request);
    const { rowCount } = await pool.query(
      `INSERT INTO join_requests (club_id, user_id)
       SELECT c.id, $2 FROM clubs c WHERE c.id = $1
         AND NOT EXISTS (SELECT 1 FROM club_members m WHERE m.club_id = c.id AND m.user_id = $2)
       ON CONFLICT DO NOTHING`,
      [clubId, request.session.userId]
    );
    response.json({ ok: true });
    if (!rowCount) return; // already asked, or already a member: no second email
    // Tell the club's admins, who can approve or reject under Members.
    const { rows: admins } = await pool.query(
      `SELECT u.name, u.email, c.name AS "clubName" FROM club_members m
       JOIN users u ON u.id = m.user_id JOIN clubs c ON c.id = m.club_id
       WHERE m.club_id = $1 AND m.role = 'admin' AND u.suspended_at IS NULL`,
      [clubId]
    );
    for (const admin of admins) {
      emails.notify(mailer, admin.email, emails.joinRequest({
        adminName: admin.name, requesterName: request.session.name, requesterEmail: request.session.email,
        clubName: admin.clubName, appUrl
      }));
    }
  });

  router.delete("/api/clubs/:clubId/request", requireAuth, async (request, response) => {
    await pool.query("DELETE FROM join_requests WHERE club_id = $1 AND user_id = $2",
      [clubIdParam(request), request.session.userId]);
    response.json({ ok: true });
  });

  router.post("/api/invites", requireAuth, requireClub, async (request, response) => {
    const token = randomToken();
    await pool.query(
      `INSERT INTO invites (token_hash, club_id, created_by, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(days => $4))`,
      [hashToken(token), request.session.clubId, request.session.userId, INVITE_DAYS]
    );
    response.status(201).json({ url: `${appUrl}/register?invite=${token}`, days: INVITE_DAYS });
  });

  router.delete("/api/invites", requireAuth, requireClub, async (request, response) => {
    await pool.query("DELETE FROM invites WHERE club_id = $1", [request.session.clubId]);
    response.json({ ok: true });
  });

  router.post("/api/invites/accept", requireAuth, async (request, response) => {
    const invite = await requireInvite(pool, text(request.body?.invite));
    await joinClub(pool, request.session.userId, invite.clubId);
    await pool.query("UPDATE sessions SET club_id = $1 WHERE token_hash = $2", [invite.clubId, request.session.tokenHash]);
    response.json({ ok: true });
  });

  router.get("/auth/google", (request, response) => {
    if (!googleEnabled) {
      response.redirect("/login?error=google");
      return;
    }
    const state = randomToken();
    const invite = text(request.query.invite);
    response.cookie("rally_oauth", `${state}.${/^[\w-]*$/.test(invite) ? invite : ""}`, { ...cookieOptions, maxAge: 600000 });
    const params = new URLSearchParams({
      client_id: googleClientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      prompt: "select_account"
    });
    response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
  });

  router.get("/auth/google/callback", async (request, response) => {
    const [state, invite] = (readCookie(request, "rally_oauth") ?? "").split(".");
    response.clearCookie("rally_oauth", cookieOptions);
    try {
      const code = text(request.query.code);
      if (!googleEnabled || !code || !state || request.query.state !== state) throw new Error("Invalid sign-in response.");
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({
          code,
          client_id: googleClientId,
          client_secret: googleClientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      });
      const tokens = await tokenResponse.json();
      if (!tokenResponse.ok) throw new Error(tokens.error_description || tokens.error);
      // The ID token came straight from Google over HTTPS, so its claims are checked without re-verifying the signature.
      const claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8"));
      if (
        claims.aud !== googleClientId ||
        !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
        claims.exp * 1000 < Date.now() ||
        claims.email_verified !== true
      ) throw new Error("Google account could not be verified.");

      const email = claims.email.toLowerCase();
      const name = (text(claims.name) || email.split("@")[0]).slice(0, 50);
      let created = false;
      const { userId, clubId } = await transaction(async (db) => {
        let { rows } = await db.query("SELECT id, name FROM users WHERE google_sub = $1", [claims.sub]);
        if (!rows[0]) {
          // Same email as a password account: Google has proven ownership, the password signup never did.
          // Remove that password and its sessions so whoever set it loses access.
          ({ rows } = await db.query(
            `UPDATE users SET google_sub = $1, password_hash = NULL
             WHERE LOWER(email) = $2 AND google_sub IS NULL RETURNING id, name`,
            [claims.sub, email]
          ));
          if (rows[0]) await db.query("DELETE FROM sessions WHERE user_id = $1", [rows[0].id]);
        }
        if (!rows[0]) {
          ({ rows } = await db.query(
            "INSERT INTO users (name, email, google_sub) VALUES ($1, $2, $3) RETURNING id, name",
            [name, email, claims.sub]
          ));
          created = true;
        }
        // An expired invite should not block signing in.
        const usableInvite = (await findInvite(db, invite)) ? invite : "";
        return { userId: rows[0].id, clubId: await chooseClub(db, rows[0], usableInvite) };
      });
      const { rows: standing } = await pool.query("SELECT suspended_at FROM users WHERE id = $1", [userId]);
      if (standing[0]?.suspended_at) {
        response.redirect("/login?error=suspended");
        return;
      }
      await startSession(response, userId, clubId);
      if (created) emails.notify(mailer, email, emails.welcome({ name, appUrl }));
      response.redirect("/");
    } catch (error) {
      console.error("Google sign-in failed:", error.message);
      response.redirect("/login?error=google");
    }
  });

  return { router, requireAuth, requireClub, loadSession };
}

module.exports = { createAuth, hashPassword, verifyPassword, HttpError };
