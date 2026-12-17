CREATE TABLE IF NOT EXISTS players (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 32),
  skill_level TEXT NOT NULL DEFAULT 'New player',
  rating NUMERIC(2, 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saved_games (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  score_a INTEGER NOT NULL CHECK (score_a >= 0),
  score_b INTEGER NOT NULL CHECK (score_b >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('recreation', 'tournament')),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tournaments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  format TEXT NOT NULL CHECK (format IN ('single_elimination', 'round_robin')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_progress', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tournament_teams (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tournament_id BIGINT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 50),
  players TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  seed INTEGER NOT NULL CHECK (seed > 0),
  UNIQUE (tournament_id, seed)
);

CREATE UNIQUE INDEX IF NOT EXISTS tournament_teams_name_unique
  ON tournament_teams (tournament_id, LOWER(name));

CREATE TABLE IF NOT EXISTS tournament_rounds (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tournament_id BIGINT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_number INTEGER NOT NULL CHECK (round_number > 0),
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'active', 'completed')),
  UNIQUE (tournament_id, round_number)
);

CREATE TABLE IF NOT EXISTS tournament_matches (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tournament_id BIGINT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_id BIGINT NOT NULL REFERENCES tournament_rounds(id) ON DELETE CASCADE,
  match_number INTEGER NOT NULL CHECK (match_number > 0),
  team_a_id BIGINT REFERENCES tournament_teams(id),
  team_b_id BIGINT REFERENCES tournament_teams(id),
  winner_team_id BIGINT REFERENCES tournament_teams(id),
  status TEXT NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'pending', 'bye', 'empty', 'completed')),
  CHECK (winner_team_id IS NULL OR winner_team_id IN (team_a_id, team_b_id)),
  UNIQUE (round_id, match_number)
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  score_a INTEGER NOT NULL DEFAULT 0 CHECK (score_a >= 0),
  score_b INTEGER NOT NULL DEFAULT 0 CHECK (score_b >= 0),
  mode TEXT NOT NULL DEFAULT 'recreation' CHECK (mode IN ('recreation', 'tournament')),
  serving SMALLINT NOT NULL DEFAULT 0 CHECK (serving IN (0, 1)),
  is_saved BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS is_saved BOOLEAN NOT NULL DEFAULT FALSE;

-- Accounts, clubs and invitations
CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 50),
  email TEXT NOT NULL,
  password_hash TEXT,
  google_sub TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (LOWER(email));

CREATE TABLE IF NOT EXISTS clubs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS club_members (
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (club_id, user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE players ADD COLUMN IF NOT EXISTS club_id BIGINT REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE saved_games ADD COLUMN IF NOT EXISTS club_id BIGINT REFERENCES clubs(id) ON DELETE CASCADE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS club_id BIGINT REFERENCES clubs(id) ON DELETE CASCADE;

-- Player names are unique within a club, not across the whole app.
DROP INDEX IF EXISTS players_name_lower_unique;
CREATE UNIQUE INDEX IF NOT EXISTS players_club_name_unique ON players (club_id, LOWER(name));

-- Users may have no club yet.
ALTER TABLE sessions ALTER COLUMN club_id DROP NOT NULL;

-- Opt-in public listing so people nearby can follow a tournament.
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS venue TEXT;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

-- Planned dates (separate from started_at / completed_at, which record what happened).
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS start_date DATE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS end_date DATE;

-- Players entered in a tournament, whether or not they are on a team yet.
CREATE TABLE IF NOT EXISTS tournament_players (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tournament_id BIGINT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 32)
);
CREATE UNIQUE INDEX IF NOT EXISTS tournament_players_name_unique
  ON tournament_players (tournament_id, LOWER(name));
INSERT INTO tournament_players (tournament_id, name)
  SELECT tournament_id, unnest(players) FROM tournament_teams
  ON CONFLICT DO NOTHING;

-- Live score of each tournament match.
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS score_a INTEGER NOT NULL DEFAULT 0 CHECK (score_a >= 0);
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS score_b INTEGER NOT NULL DEFAULT 0 CHECK (score_b >= 0);
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS serving SMALLINT NOT NULL DEFAULT 0 CHECK (serving IN (0, 1));

-- Regular (non-tournament) games. A club can have several going at once.
CREATE TABLE IF NOT EXISTS casual_games (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  team_a TEXT[] NOT NULL,
  team_b TEXT[] NOT NULL,
  score_a INTEGER NOT NULL DEFAULT 0 CHECK (score_a >= 0),
  score_b INTEGER NOT NULL DEFAULT 0 CHECK (score_b >= 0),
  serving SMALLINT NOT NULL DEFAULT 0 CHECK (serving IN (0, 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

-- Games a user kept in their profile. A copy, so it survives if the game is deleted.
CREATE TABLE IF NOT EXISTS profile_games (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id BIGINT NOT NULL,
  team_a TEXT[] NOT NULL,
  team_b TEXT[] NOT NULL,
  score_a INTEGER NOT NULL,
  score_b INTEGER NOT NULL,
  played_at TIMESTAMPTZ NOT NULL,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, game_id)
);

-- "ready": the draw is finalized and visible, but play has not started.
ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_status_check;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_status_check
  CHECK (status IN ('draft', 'ready', 'in_progress', 'completed'));

-- Roles: each club has admins; each tournament has organizers.
-- The backfill runs only once, so later removals are not undone by running setup again.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'club_members' AND column_name = 'role') THEN
    ALTER TABLE club_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
    UPDATE club_members m SET role = 'admin'
      WHERE m.user_id = (SELECT user_id FROM club_members f WHERE f.club_id = m.club_id ORDER BY joined_at, user_id LIMIT 1);
    INSERT INTO players (club_id, name)
      SELECT t.club_id, p.name FROM tournament_players p JOIN tournaments t ON t.id = p.tournament_id
      WHERE t.club_id IS NOT NULL
      ON CONFLICT DO NOTHING;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS tournament_organizers (
  tournament_id BIGINT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (tournament_id, user_id)
);

ALTER TABLE casual_games ADD COLUMN IF NOT EXISTS created_by BIGINT REFERENCES users(id) ON DELETE SET NULL;

-- Recreational or competitive. Empty only for tournaments created before this was asked.
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS category TEXT CHECK (category IN ('recreational', 'competitive'));

-- Optional DUPR rating a player entered for one tournament (self-reported, not verified by DUPR).
ALTER TABLE tournament_players ADD COLUMN IF NOT EXISTS dupr NUMERIC(4, 3) CHECK (dupr BETWEEN 2 AND 8);

-- Requests to join a club, waiting for one of its admins.
CREATE TABLE IF NOT EXISTS join_requests (
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (club_id, user_id)
);

-- King of the Court: a club poll, then rounds on numbered courts where winners move up and losers move down.
ALTER TABLE club_members ADD COLUMN IF NOT EXISTS advanced BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS polls (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  play_date DATE NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  advanced_only BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  playing BOOLEAN NOT NULL,
  PRIMARY KEY (poll_id, user_id)
);

CREATE TABLE IF NOT EXISTS ladder_games (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  round INTEGER NOT NULL CHECK (round > 0),
  court INTEGER NOT NULL CHECK (court > 0),
  team_a TEXT[] NOT NULL,
  team_b TEXT[] NOT NULL,
  score_a INTEGER CHECK (score_a BETWEEN 0 AND 99),
  score_b INTEGER CHECK (score_b BETWEEN 0 AND 99),
  UNIQUE (poll_id, round, court)
);

-- Super admin: sees and manages every club. Granted only with "npm run super-admin".
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_super BOOLEAN NOT NULL DEFAULT FALSE;

-- Who may act in which club. Permission checks use this; member lists use club_members.
CREATE OR REPLACE VIEW memberships AS
  SELECT m.club_id, m.user_id, m.role, m.joined_at FROM club_members m
    JOIN users u ON u.id = m.user_id WHERE NOT u.is_super
  UNION ALL
  SELECT c.id, u.id, 'admin', COALESCE(m.joined_at, NOW())
    FROM users u CROSS JOIN clubs c LEFT JOIN club_members m ON m.club_id = c.id AND m.user_id = u.id
    WHERE u.is_super;

-- Player names may be as long as account names (50).
ALTER TABLE players DROP CONSTRAINT IF EXISTS players_name_check;
ALTER TABLE players ADD CONSTRAINT players_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 50);
ALTER TABLE tournament_players DROP CONSTRAINT IF EXISTS tournament_players_name_check;
ALTER TABLE tournament_players ADD CONSTRAINT tournament_players_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 50);

-- Walkover / forfeit: the result was awarded rather than played. Recorded as 11-0 to the winner.
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS forfeit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE casual_games ADD COLUMN IF NOT EXISTS forfeit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE profile_games ADD COLUMN IF NOT EXISTS forfeit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ladder_games ADD COLUMN IF NOT EXISTS forfeit BOOLEAN NOT NULL DEFAULT FALSE;

-- A King of the Court session can be marked completed (with or without results).
ALTER TABLE polls ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Members who ask for priority next time, listed on the session they signed up after.
CREATE TABLE IF NOT EXISTS priority_requests (
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (poll_id, user_id)
);

-- The court each player ended a completed King of the Court session on.
CREATE TABLE IF NOT EXISTS court_finishes (
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  court INTEGER NOT NULL CHECK (court > 0),
  PRIMARY KEY (poll_id, name)
);

-- Entering a finishing court also puts the player on the priority list, in the order entered.
ALTER TABLE court_finishes ADD COLUMN IF NOT EXISTS entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- A small profile photo (JPEG) kept with the account; the version changes whenever it does.
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_version INTEGER NOT NULL DEFAULT 0;

-- A suspended account cannot sign in or use the app. Nothing it owns is removed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;

-- Links emailed to people who forgot their password. Only a hash is kept; each works once.
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS password_resets_user_idx ON password_resets (user_id);

-- The club message board: posts, and replies under them.
CREATE TABLE IF NOT EXISTS board_posts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id BIGINT REFERENCES board_posts(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS board_posts_club_idx ON board_posts (club_id, id DESC);
CREATE INDEX IF NOT EXISTS board_posts_parent_idx ON board_posts (parent_id);

-- A post can belong to one tournament's discussion instead of the club board.
ALTER TABLE board_posts ADD COLUMN IF NOT EXISTS tournament_id BIGINT REFERENCES tournaments(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS board_posts_tournament_idx ON board_posts (tournament_id, id DESC);

-- League formats. A tournament's format decides how its rounds are built and how it is ranked.
ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_format_check;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_format_check CHECK (format IN (
  'single_elimination', 'round_robin', 'round_robin_groups', 'mixed_doubles',
  'ladder', 'team_league', 'skills_draw'
));
-- Per-format options (number of groups, playoff size, games per fixture, challenge range).
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;

-- group_no: skill group. position: ladder rank. gender: M or F for mixed doubles.
-- kind 'pair' rows are partnerships made by the app for rotating-partner formats; they are not shown as teams.
ALTER TABLE tournament_teams ADD COLUMN IF NOT EXISTS group_no INTEGER;
ALTER TABLE tournament_teams ADD COLUMN IF NOT EXISTS position INTEGER;
ALTER TABLE tournament_teams ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('M', 'F'));
ALTER TABLE tournament_teams ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'entry' CHECK (kind IN ('entry', 'pair'));

-- stage: league games first, then playoffs. fixture_no groups the games of one team-league fixture.
ALTER TABLE tournament_rounds ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'league' CHECK (stage IN ('league', 'playoff'));
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS fixture_no INTEGER;
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS label TEXT;

-- Team league: the players chosen for one game (up to two per side). Empty means not chosen yet.
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS players_a TEXT[];
ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS players_b TEXT[];

-- Re-seeded knockout: each round is drawn again from the winners, ranked by points difference.
ALTER TABLE tournaments DROP CONSTRAINT IF EXISTS tournaments_format_check;
ALTER TABLE tournaments ADD CONSTRAINT tournaments_format_check CHECK (format IN (
  'single_elimination', 'reseeded_knockout', 'round_robin', 'round_robin_groups', 'mixed_doubles',
  'ladder', 'team_league', 'skills_draw'
));

-- Club names are unique ignoring case. Skipped (with a notice) if existing clubs already share a name; rename those, then run again.
DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS clubs_name_lower_unique ON clubs (LOWER(btrim(name)));
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'Duplicate club names exist; clubs_name_lower_unique not created.';
END $$;
