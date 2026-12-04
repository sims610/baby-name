import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import type {
  BabyName,
  ContactMessageInput,
  FavoriteName,
  FavoritesVisibility,
  GedcomImport,
  NameGender,
  NameInfo,
  NameModernization,
  NameReaction,
  NotificationPreferences,
  Partner,
  PartnerMatches,
  SharedFavorites,
  User,
} from 'shared';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { db } from './db.ts';
import { nameInfo } from './nameInfo.ts';
import type { NameCandidate } from '../names.ts';
import type { WikiTreeSession } from '../wikitree.ts';

// ---- Accounts and sessions (persisted in MySQL, see db.ts) ----

interface UserRow extends RowDataPacket {
  id: string;
  name: string;
  email: string;
  password_hash: string;
}

// Sessions end after a week even if the browser keeps the token ("remember me").
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function toPublicUser({ id, name, email }: { id: string; name: string; email: string }): User {
  return { id, name, email };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Only a hash of each session token is stored, so someone who reads the database
 * can't use what they find to log in. The client still holds the real token.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Runs `work` in a transaction: all of its changes happen, or none do. */
async function inTransaction<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Clears out sessions and reset links that expired while the server was stopped. Run at startup. */
export async function deleteExpiredRecords(): Promise<void> {
  const now = Date.now();
  await db.execute('DELETE FROM sessions WHERE expires_at < ?', [now]);
  await db.execute('DELETE FROM password_resets WHERE expires_at < ?', [now]);
}

async function findUserRowByEmail(email: string): Promise<UserRow | undefined> {
  const [rows] = await db.execute<UserRow[]>('SELECT id, name, email, password_hash FROM users WHERE email = ?', [
    normalizeEmail(email),
  ]);
  return rows[0];
}

export async function addUser(name: string, email: string, password: string): Promise<User | null> {
  const key = normalizeEmail(email);
  if (await findUserRowByEmail(key)) {
    return null;
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const user: User = { id: randomUUID(), name, email: key };
  // IGNORE covers two sign-ups with the same email racing past the check above:
  // the UNIQUE email column turns the second insert into a no-op.
  const [result] = await db.execute<ResultSetHeader>(
    'INSERT IGNORE INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    [user.id, user.name, user.email, passwordHash, Date.now()],
  );
  return result.affectedRows === 1 ? user : null;
}

export async function verifyUser(email: string, password: string): Promise<User | null> {
  const user = await findUserRowByEmail(email);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return null;
  }
  return toPublicUser(user);
}

/** Looks up an account by email (forgot password, and the demo seed). */
export async function getUserByEmail(email: string): Promise<User | null> {
  const user = await findUserRowByEmail(email);
  return user ? toPublicUser(user) : null;
}

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await db.execute('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [
    hashToken(token),
    userId,
    Date.now() + SESSION_TTL_MS,
  ]);
  return token;
}

async function findUserById(userId: string): Promise<User | null> {
  const [rows] = await db.execute<(User & RowDataPacket)[]>('SELECT id, name, email FROM users WHERE id = ?', [userId]);
  return rows[0] ? toPublicUser(rows[0]) : null;
}

export async function getUserByToken(token: string): Promise<User | null> {
  const tokenHash = hashToken(token);
  const [rows] = await db.execute<(User & { expires_at: number } & RowDataPacket)[]>(
    `SELECT users.id, users.name, users.email, sessions.expires_at
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ?`,
    [tokenHash],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  if (Number(row.expires_at) < Date.now()) {
    await db.execute('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
    return null;
  }
  return toPublicUser(row);
}

export async function deleteSession(token: string): Promise<void> {
  await db.execute('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
}

// ---- Passwords ----

/** How long a "forgot password" link works. */
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

/** Checks a signed-in user's current password (for changing it). */
export async function verifyPasswordById(userId: string, password: string): Promise<boolean> {
  const [rows] = await db.execute<({ password_hash: string } & RowDataPacket)[]>(
    'SELECT password_hash FROM users WHERE id = ?',
    [userId],
  );
  return rows[0] ? bcrypt.compare(password, rows[0].password_hash) : false;
}

/**
 * Sets a new password and signs the account out everywhere, except the session in
 * `keepToken` (the device that made the change, if it was signed in).
 */
export async function setPassword(userId: string, password: string, keepToken?: string): Promise<void> {
  const passwordHash = await bcrypt.hash(password, 10);
  await inTransaction(async (connection) => {
    await connection.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
    if (keepToken) {
      await connection.execute('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [
        userId,
        hashToken(keepToken),
      ]);
    } else {
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [userId]);
    }
    // Any outstanding reset links are for the old password; they shouldn't still work.
    await connection.execute('DELETE FROM password_resets WHERE user_id = ?', [userId]);
  });
}

/** Creates a one-time reset token. Any earlier link for the same account stops working. */
export async function createPasswordResetToken(userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await inTransaction(async (connection) => {
    await connection.execute('DELETE FROM password_resets WHERE user_id = ?', [userId]);
    await connection.execute('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [
      hashToken(token),
      userId,
      Date.now() + PASSWORD_RESET_TTL_MS,
    ]);
  });
  return token;
}

/**
 * Whether a reset token can still be used: it exists (not used or replaced by a
 * newer link) and hasn't expired. Unlike consumePasswordResetToken, it leaves the
 * token in place, so the reset page can check the link when it opens.
 */
export async function isPasswordResetTokenValid(token: string): Promise<boolean> {
  const [rows] = await db.execute<({ expires_at: number } & RowDataPacket)[]>(
    'SELECT expires_at FROM password_resets WHERE token_hash = ?',
    [hashToken(token)],
  );
  return rows[0] !== undefined && Number(rows[0].expires_at) >= Date.now();
}

/**
 * Uses up a reset token: returns its user id if it was valid and unexpired.
 * The token is deleted either way, so a link can never be used twice. The row is
 * locked while it is read and deleted, so two requests can't both use it.
 */
export async function consumePasswordResetToken(token: string): Promise<string | null> {
  const tokenHash = hashToken(token);
  const row = await inTransaction(async (connection) => {
    const [rows] = await connection.execute<({ user_id: string; expires_at: number } & RowDataPacket)[]>(
      'SELECT user_id, expires_at FROM password_resets WHERE token_hash = ? FOR UPDATE',
      [tokenHash],
    );
    await connection.execute('DELETE FROM password_resets WHERE token_hash = ?', [tokenHash]);
    return rows[0];
  });
  if (!row || Number(row.expires_at) < Date.now()) {
    return null;
  }
  return row.user_id;
}

type NameTree = NonNullable<BabyName['tree']>;

/**
 * For each first name that appears in the partner's tree: 'partner' if only there,
 * 'both' if it's in the user's tree too. Names only in the user's tree aren't listed.
 */
function partnerTrees(candidates: NameCandidate[]): Map<string, NameTree> {
  const yours = new Set<string>();
  const theirs = new Set<string>();
  for (const c of candidates) {
    (c.fromPartner ? theirs : yours).add(c.name);
  }
  return new Map([...theirs].map((name) => [name, yours.has(name) ? 'both' : 'partner']));
}

function toBabyName({ name, gender }: NameCandidate, trees?: Map<string, NameTree>): BabyName {
  const info = nameInfo[name] ?? { origin: 'Unknown', meaning: 'Unknown' };
  const tree = trees?.get(name);
  return { name, gender, ...info, ...(tree ? { tree } : {}) };
}

function candidatesMatching(candidates: NameCandidate[], gender?: NameGender): NameCandidate[] {
  return gender ? candidates.filter((c) => c.gender === gender) : candidates;
}

export function getRandomName(candidates: NameCandidate[], gender?: NameGender): BabyName | null {
  const matches = candidatesMatching(candidates, gender);
  if (matches.length === 0) {
    return null;
  }
  return toBabyName(matches[Math.floor(Math.random() * matches.length)]);
}

/** A repeatable random number generator (mulberry32): the same seed gives the same numbers in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Every matching name once, in random order, with duplicate first names removed.
 * With a `seed` the order is repeatable, so Discover can fetch a session's rounds
 * one page at a time and keep the same order throughout.
 */
export function listNames(candidates: NameCandidate[], gender?: NameGender, { seed }: { seed?: number } = {}): BabyName[] {
  const seen = new Set<string>();
  const matches = candidatesMatching(candidates, gender);
  const trees = partnerTrees(matches);
  const names = matches
    .map((c) => toBabyName(c, trees))
    .filter((n) => !seen.has(n.name) && seen.add(n.name));
  // A seeded shuffle has to start from the same order every time.
  if (seed !== undefined) {
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const random = seed === undefined ? Math.random : seededRandom(seed);
  // Fisher-Yates shuffle so each visit to Discover starts somewhere different.
  for (let i = names.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [names[i], names[j]] = [names[j], names[i]];
  }
  return names;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** MySQL's error for a row that breaks a PRIMARY KEY or UNIQUE rule. */
function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ER_DUP_ENTRY';
}

/** Two transactions waited on each other and MySQL cancelled one; trying again usually works. */
function isDeadlock(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ER_LOCK_DEADLOCK';
}

// ---- Favorites and the shortlist ----

interface FavoriteRow extends RowDataPacket {
  name: string;
  gender: NameGender | null;
  variant_of: string | null;
}

function toFavorite({ name, gender, variant_of }: FavoriteRow): FavoriteName {
  return { name, ...(gender ? { gender } : {}), ...(variant_of ? { variantOf: variant_of } : {}) };
}

/** Saves a favorite. Returns all favorites, or null if the name was already saved (ignoring case). */
export async function addFavorite(userId: string, favorite: FavoriteName): Promise<FavoriteName[] | null> {
  try {
    await db.execute('INSERT INTO favorites (user_id, name, gender, variant_of) VALUES (?, ?, ?, ?)', [
      userId,
      favorite.name,
      favorite.gender ?? null,
      favorite.variantOf ?? null,
    ]);
  } catch (error) {
    if (isDuplicateKey(error)) {
      return null;
    }
    throw error;
  }
  return listFavorites(userId);
}

/** The user's favorites, oldest first. */
export async function listFavorites(userId: string): Promise<FavoriteName[]> {
  const [rows] = await db.execute<FavoriteRow[]>('SELECT name, gender, variant_of FROM favorites WHERE user_id = ? ORDER BY id', [
    userId,
  ]);
  return rows.map(toFavorite);
}

/** Removes a favorite (and its shortlist spot). Returns the remaining favorites, or null if it wasn't saved. */
export async function removeFavorite(userId: string, name: string): Promise<FavoriteName[] | null> {
  const [result] = await db.execute<ResultSetHeader>('DELETE FROM favorites WHERE user_id = ? AND name = ?', [
    userId,
    name,
  ]);
  return result.affectedRows === 0 ? null : listFavorites(userId);
}

// The user's final picks: up to three favorites, best first.
export const SHORTLIST_SIZE = 3;

export async function getShortlist(userId: string): Promise<string[]> {
  const [rows] = await db.execute<FavoriteRow[]>(
    'SELECT name FROM favorites WHERE user_id = ? AND shortlist_rank IS NOT NULL ORDER BY shortlist_rank',
    [userId],
  );
  return rows.map((row) => row.name);
}

/**
 * Replaces the shortlist. Names must be distinct favorites, at most SHORTLIST_SIZE.
 * Returns the saved list (with each favorite's spelling), or an error message.
 */
export async function setShortlist(userId: string, names: string[]): Promise<string[] | { error: string }> {
  if (names.length > SHORTLIST_SIZE) {
    return { error: `pick at most ${SHORTLIST_SIZE} names` };
  }
  return inTransaction(async (connection) => {
    // Locks the user's favorites so a favorite can't be removed while it is being picked.
    const [favorites] = await connection.execute<FavoriteRow[]>(
      'SELECT name, gender FROM favorites WHERE user_id = ? ORDER BY id FOR UPDATE',
      [userId],
    );
    const picks: string[] = [];
    for (const name of names) {
      const favorite = favorites.find((f) => sameName(f.name, name));
      if (!favorite) {
        return { error: `${name} is not in your favorites` };
      }
      if (picks.some((p) => sameName(p, name))) {
        return { error: `${name} is listed twice` };
      }
      picks.push(favorite.name);
    }
    await connection.execute('UPDATE favorites SET shortlist_rank = NULL WHERE user_id = ?', [userId]);
    for (const [index, name] of picks.entries()) {
      await connection.execute('UPDATE favorites SET shortlist_rank = ? WHERE user_id = ? AND name = ?', [
        index + 1,
        userId,
        name,
      ]);
    }
    return picks;
  });
}

// ---- Partners ----

// No 0/O or 1/I, so codes are easy to read aloud and type.
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_LENGTH = 6;

function newInviteCode(): string {
  return Array.from(randomBytes(INVITE_LENGTH), (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');
}

/** The code a user shares so their partner can link to them. Made on first use. */
export async function getInviteCode(userId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [rows] = await db.execute<({ code: string } & RowDataPacket)[]>(
      'SELECT code FROM invite_codes WHERE user_id = ?',
      [userId],
    );
    if (rows[0]) {
      return rows[0].code;
    }
    // IGNORE: if the code is already someone else's, or another request just made
    // this user's code, nothing is inserted and the next pass looks again.
    await db.execute('INSERT IGNORE INTO invite_codes (code, user_id) VALUES (?, ?)', [newInviteCode(), userId]);
  }
  throw new Error(`Could not create an invite code for user ${userId}`);
}

function toPartner(user: { name: string; email: string }): Partner {
  return { name: user.name, email: user.email };
}

async function findPartnerId(userId: string): Promise<string | null> {
  const [rows] = await db.execute<({ partner_id: string } & RowDataPacket)[]>(
    'SELECT partner_id FROM partners WHERE user_id = ?',
    [userId],
  );
  return rows[0]?.partner_id ?? null;
}

export async function getPartner(userId: string): Promise<Partner | null> {
  const [rows] = await db.execute<({ name: string; email: string } & RowDataPacket)[]>(
    `SELECT users.name, users.email
     FROM partners JOIN users ON users.id = partners.partner_id
     WHERE partners.user_id = ?`,
    [userId],
  );
  return rows[0] ? toPartner(rows[0]) : null;
}

const LINK_CONFLICT = { error: 'One of you was just linked with someone else. Please refresh and try again.', status: 409 } as const;

/** Links two accounts using the partner's invite code. */
export async function linkPartner(
  userId: string,
  code: string,
): Promise<{ partner: Partner } | { error: string; status: 400 | 409 }> {
  const normalized = code.trim().toUpperCase();
  try {
    return await inTransaction(async (connection) => {
      // Locks the code, so two people can't use it at once.
      const [codes] = await connection.execute<({ user_id: string } & RowDataPacket)[]>(
        'SELECT user_id FROM invite_codes WHERE code = ? FOR UPDATE',
        [normalized],
      );
      const partnerId = codes[0]?.user_id;
      const partner = partnerId ? await findUserById(partnerId) : null;
      if (!partnerId || !partner) {
        return { error: 'That invite code is not valid', status: 400 } as const;
      }
      if (partnerId === userId) {
        return { error: "That's your own invite code", status: 400 } as const;
      }
      const [linked] = await connection.execute<({ user_id: string } & RowDataPacket)[]>(
        'SELECT user_id FROM partners WHERE user_id IN (?, ?) FOR UPDATE',
        [userId, partnerId],
      );
      if (linked.some((row) => row.user_id === userId)) {
        return { error: 'You are already linked with a partner', status: 409 } as const;
      }
      if (linked.some((row) => row.user_id === partnerId)) {
        return { error: 'That person is already linked with someone else', status: 409 } as const;
      }
      await connection.execute('INSERT INTO partners (user_id, partner_id) VALUES (?, ?), (?, ?)', [
        userId,
        partnerId,
        partnerId,
        userId,
      ]);
      // A used code can't be reused by a third person later.
      await connection.execute('DELETE FROM invite_codes WHERE code = ?', [normalized]);
      return { partner: toPartner(partner) };
    });
  } catch (error) {
    // Someone else linked with one of these two accounts at the same moment.
    if (isDuplicateKey(error) || isDeadlock(error)) {
      return LINK_CONFLICT;
    }
    throw error;
  }
}

/** Unlinks the user and their partner. Returns false if they had no partner. */
export async function unlinkPartner(userId: string): Promise<boolean> {
  return inTransaction(async (connection) => {
    const [rows] = await connection.execute<({ partner_id: string } & RowDataPacket)[]>(
      'SELECT partner_id FROM partners WHERE user_id = ? FOR UPDATE',
      [userId],
    );
    const partnerId = rows[0]?.partner_id;
    if (!partnerId) {
      return false;
    }
    await connection.execute('DELETE FROM partners WHERE user_id IN (?, ?)', [userId, partnerId]);
    // Reactions were meant for this partner; a future partner starts fresh.
    await connection.execute('DELETE FROM name_reactions WHERE user_id IN (?, ?)', [userId, partnerId]);
    return true;
  });
}

export async function getVisibility(userId: string): Promise<FavoritesVisibility> {
  const [rows] = await db.execute<({ favorites_visibility: FavoritesVisibility } & RowDataPacket)[]>(
    'SELECT favorites_visibility FROM user_settings WHERE user_id = ?',
    [userId],
  );
  return rows[0]?.favorites_visibility ?? 'partner';
}

export async function setVisibility(userId: string, visibility: FavoritesVisibility): Promise<void> {
  await db.execute(
    `INSERT INTO user_settings (user_id, favorites_visibility) VALUES (?, ?) AS new
     ON DUPLICATE KEY UPDATE favorites_visibility = new.favorites_visibility`,
    [userId, visibility],
  );
}

// ---- Share links ("anyone with the link") ----

/** 16 random bytes as base64url: 22 characters, too many to guess. */
function newShareToken(): string {
  return randomBytes(16).toString('base64url');
}

/** The token in the user's share link. Made on first use. */
export async function getShareToken(userId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [rows] = await db.execute<({ token: string } & RowDataPacket)[]>(
      'SELECT token FROM share_links WHERE user_id = ?',
      [userId],
    );
    if (rows[0]) {
      return rows[0].token;
    }
    // IGNORE: if another request just made this user's token, the next pass finds it.
    await db.execute('INSERT IGNORE INTO share_links (token, user_id) VALUES (?, ?)', [newShareToken(), userId]);
  }
  throw new Error(`Could not create a share link for user ${userId}`);
}

/** Replaces the user's share token, so links sent before stop working. */
export async function resetShareToken(userId: string): Promise<string> {
  const token = newShareToken();
  await db.execute(
    `INSERT INTO share_links (token, user_id) VALUES (?, ?) AS new
     ON DUPLICATE KEY UPDATE token = new.token`,
    [token, userId],
  );
  return token;
}

/** What a share link shows, or null if the token is unknown or its owner no longer shares publicly. */
export async function getSharedFavorites(token: string): Promise<SharedFavorites | null> {
  const [rows] = await db.execute<({ user_id: string; name: string } & RowDataPacket)[]>(
    `SELECT share_links.user_id, users.name
     FROM share_links JOIN users ON users.id = share_links.user_id
     WHERE share_links.token = ?`,
    [token],
  );
  const owner = rows[0];
  if (!owner || (await getVisibility(owner.user_id)) !== 'public') {
    return null;
  }
  const [favorites, shortlist] = await Promise.all([listFavorites(owner.user_id), getShortlist(owner.user_id)]);
  return { name: owner.name.trim().split(/\s+/)[0] ?? '', favorites, shortlist };
}

/** The user's favorites compared with their partner's, or null without a partner. */
export async function comparePartnerFavorites(userId: string): Promise<PartnerMatches | null> {
  const partnerId = await findPartnerId(userId);
  const partner = partnerId ? await findUserById(partnerId) : null;
  if (!partnerId || !partner) {
    return null;
  }
  if ((await getVisibility(partnerId)) === 'private') {
    return {
      partner: toPartner(partner),
      shared: false,
      matches: [],
      onlyYou: [],
      onlyPartner: [],
      reactions: { yours: {}, theirs: {} },
    };
  }
  const [yours, theirs, yourReactions, theirReactions] = await Promise.all([
    listFavorites(userId),
    listFavorites(partnerId),
    listReactions(userId),
    listReactions(partnerId),
  ]);
  const inTheirs = (f: FavoriteName) => theirs.some((t) => sameName(t.name, f.name));
  const inYours = (f: FavoriteName) => yours.some((y) => sameName(y.name, f.name));
  const onlyYou = yours.filter((f) => !inTheirs(f));
  const onlyPartner = theirs.filter((f) => !inYours(f));
  return {
    partner: toPartner(partner),
    shared: true,
    matches: yours.filter(inTheirs),
    onlyYou,
    onlyPartner,
    // Only reactions to names still waiting on the other person (a match needs none).
    reactions: { yours: reactionsFor(onlyPartner, yourReactions), theirs: reactionsFor(onlyYou, theirReactions) },
  };
}

// ---- Push notifications (Web Push subscriptions) ----

export interface StoredPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Saves the browser's subscription for the user, taking it over if another user had it. */
export async function savePushSubscription(userId: string, subscription: StoredPushSubscription): Promise<void> {
  await db.execute(
    `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE user_id = new.user_id, p256dh = new.p256dh, auth = new.auth, created_at = new.created_at`,
    [subscription.endpoint, userId, subscription.keys.p256dh, subscription.keys.auth, Date.now()],
  );
}

/** Forgets a subscription. With a userId, only if it belongs to that user. */
export async function deletePushSubscription(endpoint: string, userId?: string): Promise<void> {
  if (userId) {
    await db.execute('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', [endpoint, userId]);
  } else {
    await db.execute('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
  }
}

export async function listPushSubscriptions(userId: string): Promise<StoredPushSubscription[]> {
  const [rows] = await db.execute<({ endpoint: string; p256dh: string; auth: string } & RowDataPacket)[]>(
    'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?',
    [userId],
  );
  return rows.map((row) => ({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }));
}

// ---- Reactions to a partner's favorites ----

interface ReactionRow extends RowDataPacket {
  name: string;
  reaction: NameReaction | null;
  notified_reaction: NameReaction | null;
}

// How strong each reaction is. Only cute and love are worth a notification.
const REACTION_STRENGTH: Record<NameReaction, number> = { maybe: 0, cute: 1, love: 2 };
const NOTIFY_STRENGTH = REACTION_STRENGTH.cute;

/** The user's current reactions, by name as saved. */
async function listReactions(userId: string): Promise<Map<string, NameReaction>> {
  const [rows] = await db.execute<ReactionRow[]>(
    'SELECT name, reaction FROM name_reactions WHERE user_id = ? AND reaction IS NOT NULL',
    [userId],
  );
  return new Map(rows.map((row) => [row.name.toLowerCase(), row.reaction!]));
}

function reactionsFor(names: FavoriteName[], reactions: Map<string, NameReaction>): Record<string, NameReaction> {
  return Object.fromEntries(
    names.flatMap((f) => {
      const reaction = reactions.get(f.name.toLowerCase());
      return reaction ? [[f.name, reaction]] : [];
    }),
  );
}

type ReactionResult =
  | { name: string; reaction: NameReaction | null; partnerId: string; notify: boolean }
  | { error: string; status: 403 | 404 | 409 };

/**
 * Sets (or with null, takes back) the user's reaction to a name in their partner's
 * favorites. `notify` says whether the partner should hear about it: only for cute
 * or love, and only when it's stronger than anything they were already told.
 */
export async function setReaction(userId: string, name: string, reaction: NameReaction | null): Promise<ReactionResult> {
  const partnerId = await findPartnerId(userId);
  if (!partnerId) {
    return { error: 'Link with your partner first', status: 409 };
  }
  if ((await getVisibility(partnerId)) === 'private') {
    return { error: 'Your partner keeps their favorites private', status: 403 };
  }
  // The name column ignores case; use the partner's spelling from here on.
  const [favorites] = await db.execute<({ name: string } & RowDataPacket)[]>(
    'SELECT name FROM favorites WHERE user_id = ? AND name = ?',
    [partnerId, name],
  );
  const saved = favorites[0]?.name;
  if (!saved) {
    return { error: "That name isn't in your partner's favorites", status: 404 };
  }
  return inTransaction(async (connection) => {
    const [rows] = await connection.execute<ReactionRow[]>(
      'SELECT notified_reaction FROM name_reactions WHERE user_id = ? AND name = ? FOR UPDATE',
      [userId, saved],
    );
    const notified = rows[0]?.notified_reaction ?? null;
    const notify =
      reaction !== null &&
      REACTION_STRENGTH[reaction] >= NOTIFY_STRENGTH &&
      (notified === null || REACTION_STRENGTH[reaction] > REACTION_STRENGTH[notified]);
    await connection.execute(
      `INSERT INTO name_reactions (user_id, name, reaction, notified_reaction, reacted_at) VALUES (?, ?, ?, ?, ?) AS new
       ON DUPLICATE KEY UPDATE reaction = new.reaction, notified_reaction = new.notified_reaction, reacted_at = new.reacted_at`,
      [userId, saved, reaction, notify ? reaction : notified, Date.now()],
    );
    return { name: saved, reaction, partnerId, notify };
  });
}

// ---- Notification preferences ----

const DEFAULT_NOTIFICATIONS: NotificationPreferences = { reactions: true, partnerLikes: true };

export async function getNotificationPreferences(userId: string): Promise<NotificationPreferences> {
  const [rows] = await db.execute<({ reactions: number; partner_likes: number } & RowDataPacket)[]>(
    'SELECT reactions, partner_likes FROM notification_settings WHERE user_id = ?',
    [userId],
  );
  const row = rows[0];
  return row ? { reactions: Boolean(row.reactions), partnerLikes: Boolean(row.partner_likes) } : DEFAULT_NOTIFICATIONS;
}

export async function setNotificationPreferences(userId: string, prefs: NotificationPreferences): Promise<void> {
  await db.execute(
    `INSERT INTO notification_settings (user_id, reactions, partner_likes) VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE reactions = new.reactions, partner_likes = new.partner_likes`,
    [userId, prefs.reactions, prefs.partnerLikes],
  );
}

// ---- Like summaries for the partner ----

/** Notes that the user just liked `name`, so their partner gets a summary later. */
export async function recordLike(userId: string, name: string): Promise<void> {
  const [rows] = await db.execute<({ id: number } & RowDataPacket)[]>(
    'SELECT id FROM favorites WHERE user_id = ? AND name = ?',
    [userId, name],
  );
  const id = rows[0]?.id;
  if (id === undefined) {
    return;
  }
  const now = Date.now();
  // A new row starts just before this like, so likes from before summaries existed aren't counted.
  await db.execute(
    `INSERT INTO like_digests (user_id, first_like_at, last_like_at, notified_through) VALUES (?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE
       first_like_at = COALESCE(like_digests.first_like_at, new.first_like_at),
       last_like_at = new.last_like_at`,
    [userId, now, now, Number(id) - 1],
  );
}

/** A summary ready to go out: what the liker liked since the last one. */
export interface DueDigest {
  liker: User;
  partnerId: string;
  /** New likes, oldest first. */
  liked: string[];
  /** The new likes the partner already liked too. */
  matches: string[];
}

/**
 * Claims the summaries that are due: the liker has been quiet for `quietMs`, or has
 * kept liking for `maxWaitMs`. Each is claimed once (safe with several servers).
 * Summaries nobody should get (no partner, private favorites, turned off) are
 * claimed and dropped.
 */
export async function claimDueDigests(now: number, quietMs: number, maxWaitMs: number): Promise<DueDigest[]> {
  const [due] = await db.execute<({ user_id: string; last_like_at: number; notified_through: number } & RowDataPacket)[]>(
    `SELECT user_id, last_like_at, notified_through FROM like_digests
     WHERE last_like_at IS NOT NULL AND (last_like_at <= ? OR first_like_at <= ?)`,
    [now - quietMs, now - maxWaitMs],
  );
  const digests: DueDigest[] = [];
  for (const row of due) {
    const [likes] = await db.execute<({ id: number; name: string } & RowDataPacket)[]>(
      'SELECT id, name FROM favorites WHERE user_id = ? AND id > ? ORDER BY id',
      [row.user_id, row.notified_through],
    );
    const through = likes.reduce((max, like) => Math.max(max, Number(like.id)), Number(row.notified_through));
    // Only if no new like came in since we looked; otherwise the next round picks it up.
    const [claimed] = await db.execute<ResultSetHeader>(
      `UPDATE like_digests SET first_like_at = NULL, last_like_at = NULL, notified_through = ?
       WHERE user_id = ? AND last_like_at = ?`,
      [through, row.user_id, row.last_like_at],
    );
    if (claimed.affectedRows === 0 || likes.length === 0) {
      continue;
    }
    const partnerId = await findPartnerId(row.user_id);
    const liker = await findUserById(row.user_id);
    if (!partnerId || !liker || (await getVisibility(row.user_id)) === 'private') {
      continue;
    }
    if (!(await getNotificationPreferences(partnerId)).partnerLikes) {
      continue;
    }
    const partnerFavorites = await listFavorites(partnerId);
    const liked = likes.map((like) => like.name);
    digests.push({
      liker,
      partnerId,
      liked,
      matches: liked.filter((name) => partnerFavorites.some((f) => sameName(f.name, name))),
    });
  }
  return digests;
}

// ---- Names swiped in Discover ----

/** Remembers that the user passed on a name in Discover. Passing again is harmless. */
export async function addPassedName(userId: string, name: string): Promise<void> {
  await db.execute(
    `INSERT INTO passed_names (user_id, name, passed_at) VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE passed_at = new.passed_at`,
    [userId, name, Date.now()],
  );
}

/** Forgets every pass, so those names come back in Discover ("Start over"). */
export async function clearPassedNames(userId: string): Promise<void> {
  await db.execute('DELETE FROM passed_names WHERE user_id = ?', [userId]);
}

/** Lowercased names the user already swiped on: passed, or saved as favorites. */
export async function swipedNames(userId: string): Promise<Set<string>> {
  const [rows] = await db.execute<({ name: string } & RowDataPacket)[]>(
    'SELECT name FROM passed_names WHERE user_id = ? UNION SELECT name FROM favorites WHERE user_id = ?',
    [userId, userId],
  );
  return new Set(rows.map((row) => row.name.toLowerCase()));
}

/** Origin and meaning of a first name, or null if we don't know it yet. */
export function getNameInfo(name: string): NameInfo | null {
  const key = Object.keys(nameInfo).find((n) => sameName(n, name));
  return key ? { name: key, ...nameInfo[key] } : null;
}

// ---- Name meanings looked up with Gemini (see nameMeaning.ts) ----

interface NameMeaningRow extends RowDataPacket {
  name: string;
  origin: string;
  meaning: string;
}

/** Saved meanings for these names, keyed by lowercased name. One query, however many names. */
export async function getCachedMeanings(names: string[]): Promise<Map<string, NameInfo>> {
  const unique = [...new Set(names.map((n) => n.toLowerCase()))];
  const found = new Map<string, NameInfo>();
  if (unique.length === 0) {
    return found;
  }
  const [rows] = await db.query<NameMeaningRow[]>('SELECT name, origin, meaning FROM name_meanings WHERE name IN (?)', [
    unique,
  ]);
  for (const { name, origin, meaning } of rows) {
    found.set(name.toLowerCase(), { name, origin, meaning });
  }
  return found;
}

/** Saves a looked-up meaning. If another request saved the same name first, theirs is kept. */
export async function saveMeaning({ name, origin, meaning }: NameInfo): Promise<void> {
  await db.execute('INSERT IGNORE INTO name_meanings (name, origin, meaning, created_at) VALUES (?, ?, ?, ?)', [
    name,
    origin,
    meaning,
    Date.now(),
  ]);
}

/**
 * Fills in origin and meaning for names that show "Unknown" but have a saved meaning.
 * Only reads what's already saved: it never calls Gemini, so lists stay fast.
 */
export async function withCachedMeanings<T extends BabyName>(names: T[]): Promise<T[]> {
  const unknown = names.filter((n) => n.origin === 'Unknown' && n.meaning === 'Unknown');
  if (unknown.length === 0) {
    return names;
  }
  const meanings = await getCachedMeanings(unknown.map((n) => n.name));
  return names.map((n) => {
    const info = n.origin === 'Unknown' && n.meaning === 'Unknown' ? meanings.get(n.name.toLowerCase()) : undefined;
    return info && info.origin !== 'Unknown' ? { ...n, origin: info.origin, meaning: info.meaning } : n;
  });
}

// ---- Modern versions of names, asked of Claude (see nameModernizations.ts) ----

interface NameModernizationRow extends RowDataPacket {
  modernizations: NameModernization[] | string;
}

/** Saved modern versions of a name, or null if it hasn't been modernized yet. */
export async function getCachedModernizations(name: string): Promise<NameModernization[] | null> {
  const [rows] = await db.execute<NameModernizationRow[]>(
    'SELECT modernizations FROM name_modernizations WHERE name = ?',
    [name],
  );
  if (rows.length === 0) {
    return null;
  }
  const value = rows[0].modernizations;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Saves modern versions of a name. If another request saved the same name first, theirs is kept. */
export async function saveModernizations(name: string, modernizations: NameModernization[]): Promise<void> {
  await db.execute('INSERT IGNORE INTO name_modernizations (name, modernizations, created_at) VALUES (?, ?, ?)', [
    name,
    JSON.stringify(modernizations),
    Date.now(),
  ]);
}

const SEARCH_LIMIT = 30;

/**
 * Names containing `query`, those starting with it first, then alphabetical.
 * `treeCandidates` (the real family trees, without sample names) decides which
 * results are marked as coming from the partner's tree.
 */
export function searchNames(
  candidates: NameCandidate[],
  query: string,
  treeCandidates: NameCandidate[] = candidates,
): BabyName[] {
  const q = query.trim().toLowerCase();
  const trees = partnerTrees(treeCandidates);
  const seen = new Set<string>();
  return candidates
    .filter((c) => c.name.toLowerCase().includes(q) && !seen.has(c.name) && seen.add(c.name))
    .sort((a, b) => {
      const aStarts = a.name.toLowerCase().startsWith(q);
      const bStarts = b.name.toLowerCase().startsWith(q);
      return aStarts === bStarts ? a.name.localeCompare(b.name) : aStarts ? -1 : 1;
    })
    .slice(0, SEARCH_LIMIT)
    .map((c) => toBabyName(c, trees));
}

// ---- WikiTree ----

interface WikiTreeRow extends RowDataPacket {
  wikitree_user_id: number;
  wikitree_username: string;
  cookies: string;
}

interface WikiTreeNamesRow extends RowDataPacket {
  names: NameCandidate[] | string;
  fetched_at: number;
}

// Names pulled from a user's tree are kept for good (WikiTree sign-ins expire, but a
// partner still needs the names to match on). After this long, Discover refetches
// them the next time the user is signed in to WikiTree.
const WIKITREE_NAMES_REFRESH_MS = 60 * 60 * 1000;

/** Saves the user's WikiTree sign-in, replacing any earlier one. Their saved names are refetched on next use. */
export async function setWikiTreeSession(userId: string, session: WikiTreeSession): Promise<void> {
  await db.execute(
    `INSERT INTO wikitree_sessions (user_id, wikitree_user_id, wikitree_username, cookies) VALUES (?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE
       wikitree_user_id = new.wikitree_user_id,
       wikitree_username = new.wikitree_username,
       cookies = new.cookies`,
    [userId, session.userId, session.userName, session.cookies],
  );
  // The sign-in may be a different WikiTree member, so don't trust the saved names as fresh.
  await db.execute('UPDATE wikitree_names SET fetched_at = 0 WHERE user_id = ?', [userId]);
  // WikiTree takes over from an imported GEDCOM file; its names are replaced on the next fetch.
  await db.execute('DELETE FROM gedcom_imports WHERE user_id = ?', [userId]);
}

export async function getWikiTreeSession(userId: string): Promise<WikiTreeSession | null> {
  const [rows] = await db.execute<WikiTreeRow[]>(
    'SELECT wikitree_user_id, wikitree_username, cookies FROM wikitree_sessions WHERE user_id = ?',
    [userId],
  );
  const row = rows[0];
  return row ? { userId: row.wikitree_user_id, userName: row.wikitree_username, cookies: row.cookies } : null;
}

/**
 * Forgets the user's WikiTree sign-in. The names from their tree stay, so a partner
 * can keep matching on them, unless `forgetNames` is set (the user chose to sign out).
 */
export async function deleteWikiTreeSession(userId: string, { forgetNames = false } = {}): Promise<void> {
  await db.execute('DELETE FROM wikitree_sessions WHERE user_id = ?', [userId]);
  if (forgetNames) {
    await db.execute('DELETE FROM wikitree_names WHERE user_id = ?', [userId]);
  }
}

function parseNames(names: NameCandidate[] | string): NameCandidate[] {
  return typeof names === 'string' ? (JSON.parse(names) as NameCandidate[]) : names;
}

/** The names saved from the user's tree (however old), or null if none were ever fetched. */
export async function getWikiTreeNames(userId: string): Promise<NameCandidate[] | null> {
  const [rows] = await db.execute<WikiTreeNamesRow[]>('SELECT names FROM wikitree_names WHERE user_id = ?', [userId]);
  return rows[0] ? parseNames(rows[0].names) : null;
}

/** True when the user's saved names are missing or old enough to fetch again. */
export async function wikiTreeNamesNeedRefresh(userId: string): Promise<boolean> {
  const [rows] = await db.execute<WikiTreeNamesRow[]>('SELECT fetched_at FROM wikitree_names WHERE user_id = ?', [
    userId,
  ]);
  return !rows[0] || Date.now() - Number(rows[0].fetched_at) > WIKITREE_NAMES_REFRESH_MS;
}

/** Saves the names pulled from the user's tree, replacing any earlier ones. */
export async function setWikiTreeNames(userId: string, candidates: NameCandidate[]): Promise<void> {
  await db.execute(
    `INSERT INTO wikitree_names (user_id, names, fetched_at) VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE names = new.names, fetched_at = new.fetched_at`,
    [userId, JSON.stringify(candidates), Date.now()],
  );
}

/** The names saved from the linked partner's tree, marked as theirs. Empty without a partner. */
export async function getPartnerWikiTreeNames(userId: string): Promise<NameCandidate[]> {
  const [rows] = await db.execute<WikiTreeNamesRow[]>(
    `SELECT wikitree_names.names
     FROM partners JOIN wikitree_names ON wikitree_names.user_id = partners.partner_id
     WHERE partners.user_id = ?`,
    [userId],
  );
  return rows[0] ? parseNames(rows[0].names).map((c) => ({ ...c, fromPartner: true })) : [];
}

// ---- GEDCOM imports ----

interface GedcomImportRow extends RowDataPacket {
  file_name: string;
  name_count: number;
  imported_at: number;
}

/**
 * Saves the names from an imported GEDCOM file as the user's tree, replacing a
 * WikiTree sign-in or an earlier import. The names stay until the user removes them.
 */
export async function setGedcomImport(userId: string, fileName: string, candidates: NameCandidate[]): Promise<GedcomImport> {
  const info: GedcomImport = {
    fileName,
    nameCount: new Set(candidates.map((c) => c.name)).size,
    importedAt: Date.now(),
  };
  await db.execute('DELETE FROM wikitree_sessions WHERE user_id = ?', [userId]);
  await setWikiTreeNames(userId, candidates);
  await db.execute(
    `INSERT INTO gedcom_imports (user_id, file_name, name_count, imported_at) VALUES (?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE file_name = new.file_name, name_count = new.name_count, imported_at = new.imported_at`,
    [userId, info.fileName, info.nameCount, info.importedAt],
  );
  return info;
}

export async function getGedcomImport(userId: string): Promise<GedcomImport | null> {
  const [rows] = await db.execute<GedcomImportRow[]>(
    'SELECT file_name, name_count, imported_at FROM gedcom_imports WHERE user_id = ?',
    [userId],
  );
  const row = rows[0];
  return row ? { fileName: row.file_name, nameCount: row.name_count, importedAt: Number(row.imported_at) } : null;
}

/** Removes the imported tree and its names. Does nothing to a WikiTree sign-in. */
export async function deleteGedcomImport(userId: string): Promise<void> {
  const [result] = await db.execute<ResultSetHeader>('DELETE FROM gedcom_imports WHERE user_id = ?', [userId]);
  if (result.affectedRows > 0) {
    await db.execute('DELETE FROM wikitree_names WHERE user_id = ?', [userId]);
  }
}

// ---- Contact messages ----

interface StoredContactMessage extends ContactMessageInput {
  id: string;
  userId?: string; // set when the sender was signed in
  receivedAt: string;
}

interface ContactMessageRow extends RowDataPacket {
  id: string;
  user_id: string | null;
  name: string;
  email: string;
  phone: string | null;
  message: string;
  received_at: number;
}

export async function addContactMessage(input: ContactMessageInput, userId?: string): Promise<StoredContactMessage> {
  const receivedAt = Date.now();
  const stored: StoredContactMessage = {
    ...input,
    id: randomUUID(),
    ...(userId ? { userId } : {}),
    receivedAt: new Date(receivedAt).toISOString(),
  };
  await db.execute(
    'INSERT INTO contact_messages (id, user_id, name, email, phone, message, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [stored.id, userId ?? null, input.name, input.email, input.phone ?? null, input.message, receivedAt],
  );
  return stored;
}

/** Every contact message, oldest first. */
export async function listContactMessages(): Promise<StoredContactMessage[]> {
  const [rows] = await db.execute<ContactMessageRow[]>(
    'SELECT id, user_id, name, email, phone, message, received_at FROM contact_messages ORDER BY received_at, id',
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    ...(row.phone ? { phone: row.phone } : {}),
    message: row.message,
    ...(row.user_id ? { userId: row.user_id } : {}),
    receivedAt: new Date(Number(row.received_at)).toISOString(),
  }));
}
