// SQLite data layer. Memakai node:sqlite bawaan Node 22.5+ sehingga tidak
// ada module native yang perlu dikompilasi. Satu file database di data/.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(here, '..', 'data', 'app.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS histories (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  merchant     TEXT NOT NULL DEFAULT '',
  total_amount INTEGER NOT NULL DEFAULT 0,
  payload      TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_histories_user ON histories(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`);

const now = () => Date.now();

// ---------- users ----------

export function createUser({ email, passwordHash, displayName }) {
  const user = {
    id: randomUUID(),
    email,
    passwordHash,
    displayName: displayName || '',
    createdAt: now(),
  };
  db.prepare(
    'INSERT INTO users (id, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(user.id, user.email, user.passwordHash, user.displayName, user.createdAt);
  return user;
}

export function findUserByEmail(email) {
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email);
  return row ? mapUser(row) : null;
}

export function findUserById(id) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? mapUser(row) : null;
}

function mapUser(row) {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

// ---------- sessions ----------

const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

export function createSession(userId) {
  // Bersihkan sesi kedaluwarsa sekali per pembuatan sesi; volume data kecil.
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    now() + SESSION_MS
  );
  return token;
}

export function getSessionWithUser(token) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.display_name
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, now());
  if (!row) return null;
  return { id: row.id, email: row.email, displayName: row.display_name };
}

export function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

// ---------- histories ----------

export function insertHistory({ userId, merchant, totalAmount, payload }) {
  const entry = {
    id: randomUUID(),
    userId,
    merchant: merchant || '',
    totalAmount: Math.max(0, Math.round(Number(totalAmount) || 0)),
    payload,
    createdAt: now(),
  };
  db.prepare(
    'INSERT INTO histories (id, user_id, merchant, total_amount, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(entry.id, entry.userId, entry.merchant, entry.totalAmount, entry.payload, entry.createdAt);
  return entry;
}

export function listHistories(userId) {
  return db
    .prepare(
      'SELECT id, merchant, total_amount, created_at FROM histories WHERE user_id = ? ORDER BY created_at DESC LIMIT 100'
    )
    .all(userId)
    .map((row) => ({
      id: row.id,
      merchant: row.merchant,
      totalAmount: row.total_amount,
      createdAt: row.created_at,
    }));
}

// Selalu difilter user_id: satu-satunya gerbang data riwayat.
export function getHistory(id, userId) {
  const row = db
    .prepare('SELECT id, merchant, total_amount, payload, created_at FROM histories WHERE id = ? AND user_id = ?')
    .get(id, userId);
  if (!row) return null;
  return {
    id: row.id,
    merchant: row.merchant,
    totalAmount: row.total_amount,
    payload: JSON.parse(row.payload),
    createdAt: row.created_at,
  };
}

export function deleteHistory(id, userId) {
  const result = db.prepare('DELETE FROM histories WHERE id = ? AND user_id = ?').run(id, userId);
  return result.changes > 0;
}

export function closeDb() {
  db.close();
}
