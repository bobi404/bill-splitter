// Data layer: PostgreSQL (lokal atau Neon), via driver postgres.js.
// Dua koneksi:
//   - adminSql (DATABASE_URL, role admin): hanya DDL, role setup, dan maintenance.
//   - sql      (DATABASE_APP_URL, role aplikasi non-owner): semua query runtime,
//              tunduk pada Row Level Security di tabel histories.
// RLS: tiap operasi riwayat berjalan dalam transaksi withUser(userId, fn)
// yang menyetel app.user_id secara transaction-local, sehingga kebocoran
// lintas user diblokir di level database, bukan hanya di kode.
import postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import './env.js'; // Muat .env lebih dulu; ESM mengevaluasi import sebelum kode modul.

const DATABASE_URL = cleanEnvValue(process.env.DATABASE_URL);
if (!DATABASE_URL) {
  throw new Error(
    'DATABASE_URL belum diatur. Isi di .env (contoh: postgresql://user:pass@host/db?sslmode=require).'
  );
}
const DATABASE_APP_URL = cleanEnvValue(process.env.DATABASE_APP_URL) || DATABASE_URL;
if (!process.env.DATABASE_APP_URL) {
  console.warn(
    '[db] DATABASE_APP_URL tidak diatur: runtime memakai role admin. ' +
      'RLS tidak berlaku jika role ini superuser/owner tanpa FORCE.'
  );
}

// CLI Neon menulis nilai dengan tanda kutip ganda; docker --env-file tidak
// menghapusnya, jadi bersihkan di sini sebagai lapisan pertama.
function cleanEnvValue(value) {
  if (!value) return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const url = new URL(DATABASE_APP_URL);
const LOCAL_HOSTS = ['localhost', '127.0.0.1', 'pg', 'postgres'];
const sslEnv = process.env.DATABASE_SSL;
// Neon wajib SSL; database lokal (localhost / container jaringan) biasanya tanpa SSL.
const ssl =
  sslEnv === 'false'
    ? false
    : sslEnv === 'true'
      ? 'require'
      : LOCAL_HOSTS.includes(url.hostname)
        ? false
        : 'require';
// Pooler mode transaction (Neon) tidak kompatibel dengan named prepared statements.
const pooled = url.hostname.includes('pooler');

export const sql = postgres(DATABASE_APP_URL, {
  ssl,
  max: 10,
  idle_timeout: 20,
  prepare: pooled ? false : undefined,
});
export const adminSql = postgres(DATABASE_URL, { ssl, max: 1 });

const DB_APP_ROLE = process.env.DB_APP_ROLE || 'bill_app';
const DB_APP_PASSWORD = process.env.DB_APP_PASSWORD || 'bill_app';

export async function ensureSchema() {
  await adminSql`CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name  TEXT NOT NULL DEFAULT '',
    created_at    BIGINT NOT NULL
  )`;
  await adminSql`CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  )`;
  await adminSql`CREATE TABLE IF NOT EXISTS histories (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    merchant     TEXT NOT NULL DEFAULT '',
    total_amount BIGINT NOT NULL DEFAULT 0,
    payload      TEXT NOT NULL,
    created_at   BIGINT NOT NULL
  )`;
  await adminSql`CREATE INDEX IF NOT EXISTS idx_histories_user ON histories(user_id, created_at DESC)`;
  await adminSql`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`;

  // Role aplikasi non-owner: satu-satunya jalur query runtime.
  const roles = await adminSql`SELECT 1 FROM pg_roles WHERE rolname = ${DB_APP_ROLE}`;
  if (roles.length === 0) {
    await adminSql.unsafe(`CREATE ROLE ${DB_APP_ROLE} LOGIN PASSWORD '${DB_APP_PASSWORD.replace(/'/g, "''")}'`);
  } else {
    await adminSql.unsafe(
      `ALTER ROLE ${DB_APP_ROLE} WITH LOGIN PASSWORD '${DB_APP_PASSWORD.replace(/'/g, "''")}'`
    );
  }
  await adminSql.unsafe(`GRANT USAGE ON SCHEMA public TO ${DB_APP_ROLE}`);
  await adminSql.unsafe(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON users, sessions, histories TO ${DB_APP_ROLE}`
  );

  // Row Level Security: baris histories hanya terlihat/dapat ditulis
  // oleh koneksi yang menyetel app.user_id = user_id baris tersebut.
  await adminSql`ALTER TABLE histories ENABLE ROW LEVEL SECURITY`;
  await adminSql`ALTER TABLE histories FORCE ROW LEVEL SECURITY`;
  await adminSql`DROP POLICY IF EXISTS hist_owner_isolation ON histories`;
  await adminSql`
    CREATE POLICY hist_owner_isolation ON histories
    USING (user_id = current_setting('app.user_id', true))
    WITH CHECK (user_id = current_setting('app.user_id', true))
  `;
}

const now = () => Date.now();

// Jalankan fn di dalam transaksi yang terikat pada satu user.
// RLS di tabel histories membaca app.user_id yang diset di sini.
export async function withUser(userId, fn) {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${userId}, true)`;
    return fn(tx);
  });
}

// ---------- users ----------
// Tabel users tanpa RLS: login butuh lookup email sebelum identitas diketahui,
// dan tabel ini dikelola penuh oleh kode server terpercaya.

export async function createUser({ email, passwordHash, displayName }) {
  const user = {
    id: randomUUID(),
    email,
    passwordHash,
    displayName: displayName || '',
    createdAt: now(),
  };
  await sql`
    INSERT INTO users (id, email, password_hash, display_name, created_at)
    VALUES (${user.id}, ${user.email}, ${user.passwordHash}, ${user.displayName}, ${user.createdAt})
  `;
  return user;
}

async function mapUser(rows) {
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

export async function findUserByEmail(email) {
  return mapUser(await sql`SELECT * FROM users WHERE email = ${email}`);
}

export async function findUserById(id) {
  return mapUser(await sql`SELECT * FROM users WHERE id = ${id}`);
}

// ---------- sessions ----------

const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

export async function createSession(userId) {
  // Bersihkan sesi kedaluwarsa sekali per pembuatan sesi.
  await sql`DELETE FROM sessions WHERE expires_at < ${now()}`;
  const token = randomBytes(32).toString('hex');
  await sql`
    INSERT INTO sessions (token, user_id, expires_at)
    VALUES (${token}, ${userId}, ${now() + SESSION_MS})
  `;
  return token;
}

export async function getSessionWithUser(token) {
  if (!token) return null;
  const rows = await sql`
    SELECT u.id, u.email, u.display_name
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > ${now()}
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  return { id: rows[0].id, email: rows[0].email, displayName: rows[0].display_name };
}

export async function deleteSession(token) {
  await sql`DELETE FROM sessions WHERE token = ${token}`;
}

// ---------- histories ----------
// Helper menerima executor (tx dari withUser) sebagai argumen pertama agar
// setiap operasi berjalan di dalam transaksi ber-RLS.

export async function insertHistory(tx, { userId, merchant, totalAmount, payload }) {
  const id = randomUUID();
  const createdAt = now();
  const rows = await tx`
    INSERT INTO histories (id, user_id, merchant, total_amount, payload, created_at)
    VALUES (${id}, ${userId}, ${merchant || ''}, ${Math.max(0, Math.round(Number(totalAmount) || 0))}, ${payload}, ${createdAt})
    RETURNING id, created_at
  `;
  return { id: rows[0].id, createdAt: Number(rows[0].created_at) };
}

export async function listHistories(tx, userId) {
  const rows = await tx`
    SELECT id, merchant, total_amount, created_at
    FROM histories WHERE user_id = ${userId}
    ORDER BY created_at DESC LIMIT 100
  `;
  return rows.map((row) => ({
    id: row.id,
    merchant: row.merchant,
    totalAmount: Number(row.total_amount),
    createdAt: Number(row.created_at),
  }));
}

// Selalu difilter user_id: satu-satunya gerbang data riwayat.
// RLS menjadi lapis kedua kalau filter ini kelupaan.
export async function getHistory(tx, id, userId) {
  const rows = await tx`
    SELECT id, merchant, total_amount, payload, created_at
    FROM histories WHERE id = ${id} AND user_id = ${userId}
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id,
    merchant: row.merchant,
    totalAmount: Number(row.total_amount),
    payload: JSON.parse(row.payload),
    createdAt: Number(row.created_at),
  };
}

export async function deleteHistory(tx, id, userId) {
  const rows = await tx`
    DELETE FROM histories WHERE id = ${id} AND user_id = ${userId} RETURNING 1
  `;
  return rows.count > 0;
}

export async function closeDb() {
  await sql.end({ timeout: 5 });
  await adminSql.end({ timeout: 5 });
}
