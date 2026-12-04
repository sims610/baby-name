import mysql from 'mysql2/promise';
import type { Pool, PoolOptions, RowDataPacket } from 'mysql2/promise';

// Persistent storage for everything the app saves, in MySQL.
//
// Locally, MySQL runs in Docker (`docker compose up -d` from the repo root) and
// DATABASE_URL in server/.env points at it. On AWS it points at the RDS instance;
// set DATABASE_SSL=true there so the connection is encrypted.
//
// Tests never touch the app's data: each Jest worker gets its own database
// (littleroots_test_1, littleroots_test_2, ...) on TEST_DATABASE_URL's server.

// Matches compose.yaml, so a fresh clone works without a .env file.
const LOCAL_SERVER_URL = 'mysql://littleroots:devpass@localhost:3306';
const isTest = process.env.NODE_ENV === 'test';

function connectionOptions(): PoolOptions {
  if (isTest) {
    const url = new URL(process.env.TEST_DATABASE_URL ?? LOCAL_SERVER_URL);
    url.pathname = `/littleroots_test_${process.env.JEST_WORKER_ID ?? '1'}`;
    return { uri: url.toString() };
  }
  const uri = process.env.DATABASE_URL;
  if (!uri) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('DATABASE_URL is not set');
    }
    return { uri: `${LOCAL_SERVER_URL}/littleroots` };
  }
  // RDS certificates aren't in Node's default trust list; mysql2 includes them in this profile.
  return { uri, ...(process.env.DATABASE_SSL === 'true' ? { ssl: 'Amazon RDS' } : {}) };
}

const options = connectionOptions();

export const db: Pool = mysql.createPool({ ...options, connectionLimit: 10 });

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id            CHAR(36)     NOT NULL PRIMARY KEY,
    name          VARCHAR(100) NOT NULL,
    email         VARCHAR(254) COLLATE utf8mb4_bin NOT NULL UNIQUE, -- stored lowercased; binary so accents stay distinct
    password_hash VARCHAR(255) NOT NULL,
    created_at    BIGINT       NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Only a SHA-256 hash of each token is kept. Deleting a user deletes their sessions.
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    user_id    CHAR(36) NOT NULL,
    expires_at BIGINT   NOT NULL,
    INDEX sessions_user_id (user_id),
    INDEX sessions_expires_at (expires_at),
    CONSTRAINT sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // One-time "forgot password" links. Like sessions, only a hash of the token is kept.
  `CREATE TABLE IF NOT EXISTS password_resets (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    user_id    CHAR(36) NOT NULL,
    expires_at BIGINT   NOT NULL,
    INDEX password_resets_user_id (user_id),
    CONSTRAINT password_resets_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Saved names, oldest first (by id). The name is unique per user ignoring case
  // (as_ci: "zoe" and "Zoe" are the same, "Zoë" is not). shortlist_rank is 1-3 for
  // the user's top picks and NULL otherwise, so removing a favorite also frees its spot.
  `CREATE TABLE IF NOT EXISTS favorites (
    id             BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id        CHAR(36)     NOT NULL,
    name           VARCHAR(50)  COLLATE utf8mb4_0900_as_ci NOT NULL,
    gender         ENUM('boy', 'girl') NULL,
    shortlist_rank TINYINT      NULL,
    variant_of     VARCHAR(50)  NULL, -- the name this one modernizes, if it was saved as a modern take
    UNIQUE KEY favorites_user_name (user_id, name),
    UNIQUE KEY favorites_user_rank (user_id, shortlist_rank),
    CONSTRAINT favorites_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // One row per side of a link, so each user finds their partner by primary key.
  // The UNIQUE partner_id means nobody can be linked to two people.
  `CREATE TABLE IF NOT EXISTS partners (
    user_id    CHAR(36) NOT NULL PRIMARY KEY,
    partner_id CHAR(36) NOT NULL UNIQUE,
    CONSTRAINT partners_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT partners_partner FOREIGN KEY (partner_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // The code a user shares so their partner can link to them. Deleted once used.
  `CREATE TABLE IF NOT EXISTS invite_codes (
    code    CHAR(6)  COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id CHAR(36) NOT NULL UNIQUE,
    CONSTRAINT invite_codes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // The secret in a user's "anyone with the link" favorites page. The page only
  // works while the user's favorites_visibility is 'public'. Replaced to revoke old links.
  `CREATE TABLE IF NOT EXISTS share_links (
    token   CHAR(22) COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id CHAR(36) NOT NULL UNIQUE,
    CONSTRAINT share_links_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Names the user swiped left on in Discover, so later rounds skip them (liked
  // names are skipped through favorites). Same collation as favorites.name.
  `CREATE TABLE IF NOT EXISTS passed_names (
    user_id   CHAR(36)    NOT NULL,
    name      VARCHAR(50) COLLATE utf8mb4_0900_as_ci NOT NULL,
    passed_at BIGINT      NOT NULL,
    PRIMARY KEY (user_id, name),
    CONSTRAINT passed_names_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Per-user settings. No row means the defaults.
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id              CHAR(36) NOT NULL PRIMARY KEY,
    favorites_visibility ENUM('private', 'partner', 'public') NOT NULL DEFAULT 'partner',
    CONSTRAINT user_settings_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // The user's WikiTree sign-in (the cookies are a credential: server-side only).
  // names/names_fetched_at are no longer used (see wikitree_names); older databases may still have them.
  `CREATE TABLE IF NOT EXISTS wikitree_sessions (
    user_id           CHAR(36)     NOT NULL PRIMARY KEY,
    wikitree_user_id  INT          NOT NULL,
    wikitree_username VARCHAR(255) NOT NULL,
    cookies           TEXT         NOT NULL,
    CONSTRAINT wikitree_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // The names last pulled from each user's tree. Kept after the WikiTree sign-in
  // expires, so a linked partner can still match on them; fetched_at says when to refresh.
  `CREATE TABLE IF NOT EXISTS wikitree_names (
    user_id    CHAR(36) NOT NULL PRIMARY KEY,
    names      JSON     NOT NULL,
    fetched_at BIGINT   NOT NULL,
    CONSTRAINT wikitree_names_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // A family tree the user imported from a GEDCOM file instead of signing in to
  // WikiTree. Its names live in wikitree_names like WikiTree's; this row says
  // where they came from (and that there's nothing to refetch).
  `CREATE TABLE IF NOT EXISTS gedcom_imports (
    user_id     CHAR(36)     NOT NULL PRIMARY KEY,
    file_name   VARCHAR(255) NOT NULL,
    name_count  INT          NOT NULL,
    imported_at BIGINT       NOT NULL,
    CONSTRAINT gedcom_imports_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Browsers that asked for push notifications (Web Push). One row per browser: the
  // endpoint is unique, so signing in as someone else on that browser moves it to them.
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint   VARCHAR(1000) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id    CHAR(36)      NOT NULL,
    p256dh     VARCHAR(255)  NOT NULL,
    auth       VARCHAR(255)  NOT NULL,
    created_at BIGINT        NOT NULL,
    INDEX push_subscriptions_user (user_id),
    CONSTRAINT push_subscriptions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // How a user reacted to a name in their partner's favorites. One reaction per name;
  // cleared when the couple unlinks. notified_reaction (the strongest one the partner
  // was told about) stays when a reaction is taken back, so flipping back and forth
  // doesn't send the same notification again.
  `CREATE TABLE IF NOT EXISTS name_reactions (
    user_id           CHAR(36)    NOT NULL,
    name              VARCHAR(50) COLLATE utf8mb4_0900_as_ci NOT NULL,
    reaction          ENUM('love', 'cute', 'maybe') NULL, -- NULL once taken back
    notified_reaction ENUM('love', 'cute', 'maybe') NULL,
    reacted_at        BIGINT      NOT NULL,
    PRIMARY KEY (user_id, name),
    CONSTRAINT name_reactions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Which partner notifications the user wants. No row means all on.
  `CREATE TABLE IF NOT EXISTS notification_settings (
    user_id       CHAR(36)   NOT NULL PRIMARY KEY,
    reactions     TINYINT(1) NOT NULL DEFAULT 1,
    partner_likes TINYINT(1) NOT NULL DEFAULT 1,
    CONSTRAINT notification_settings_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Likes not yet summarized for the liker's partner. A row appears with the first
  // new like; the summary goes out once the liker has been quiet for a while, and
  // notified_through (a favorites.id) marks where the next summary starts.
  `CREATE TABLE IF NOT EXISTS like_digests (
    user_id          CHAR(36) NOT NULL PRIMARY KEY,
    first_like_at    BIGINT   NULL,
    last_like_at     BIGINT   NULL,
    notified_through BIGINT   NOT NULL DEFAULT 0,
    INDEX like_digests_last_like_at (last_like_at),
    CONSTRAINT like_digests_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Origin and meaning of first names that aren't in the built-in list (nameInfo.ts),
  // looked up once with Gemini and kept for everyone. Not tied to a user.
  `CREATE TABLE IF NOT EXISTS name_meanings (
    name       VARCHAR(50)  COLLATE utf8mb4_0900_as_ci NOT NULL PRIMARY KEY,
    origin     VARCHAR(255) NOT NULL,
    meaning    VARCHAR(500) NOT NULL,
    created_at BIGINT       NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Modern versions of first names, asked of Claude once and kept for everyone (see
  // nameModernizations.ts). A JSON list of { name, reason }. Not tied to a user.
  `CREATE TABLE IF NOT EXISTS name_modernizations (
    name           VARCHAR(50) COLLATE utf8mb4_0900_as_ci NOT NULL PRIMARY KEY,
    modernizations JSON        NOT NULL,
    created_at     BIGINT      NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,

  // Messages from the Contact form. Kept if the sender's account is deleted.
  `CREATE TABLE IF NOT EXISTS contact_messages (
    id          CHAR(36)      NOT NULL PRIMARY KEY,
    user_id     CHAR(36)      NULL,
    name        VARCHAR(100)  NOT NULL,
    email       VARCHAR(254)  NOT NULL,
    phone       VARCHAR(30)   NULL,
    message     VARCHAR(5000) NOT NULL,
    received_at BIGINT        NOT NULL,
    INDEX contact_messages_received_at (received_at),
    CONSTRAINT contact_messages_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
];

/**
 * Creates the database and its tables if they don't exist yet, so a first run on
 * an empty server works. Call once before serving requests.
 */
export async function initDatabase(): Promise<void> {
  const url = new URL(options.uri!);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database) {
    throw new Error('The database URL must end with a database name, like .../littleroots');
  }
  // Connect without choosing a database, since it may not exist yet.
  url.pathname = '/';
  const admin = await mysql.createConnection({ ...options, uri: url.toString() });
  try {
    await admin.query(`CREATE DATABASE IF NOT EXISTS ${admin.escapeId(database)}`);
  } finally {
    await admin.end();
  }
  for (const statement of SCHEMA) {
    await db.query(statement);
  }
  await addMissingColumns();
}

/**
 * Columns added after a table was first created. CREATE TABLE IF NOT EXISTS leaves
 * existing tables alone, so databases from before a column existed get it here.
 */
const ADDED_COLUMNS = [{ table: 'favorites', column: 'variant_of', definition: 'VARCHAR(50) NULL' }];

async function addMissingColumns(): Promise<void> {
  for (const { table, column, definition } of ADDED_COLUMNS) {
    const [rows] = await db.query<RowDataPacket[]>(
      'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [table, column],
    );
    if (rows.length === 0) {
      await db.query(`ALTER TABLE ${db.escapeId(table)} ADD COLUMN ${db.escapeId(column)} ${definition}`);
    }
  }
}

/** Empties every table. Tests only: refuses to run against the app's database. */
export async function resetDatabase(): Promise<void> {
  if (!isTest) {
    throw new Error('resetDatabase is only for tests');
  }
  // Deleting users cascades to every table that belongs to a user.
  await db.query('DELETE FROM contact_messages');
  await db.query('DELETE FROM name_meanings');
  await db.query('DELETE FROM name_modernizations');
  await db.query('DELETE FROM users');
}

/** Closes the connection pool (tests, and graceful shutdown). */
export async function closeDatabase(): Promise<void> {
  await db.end();
}
