// Migrasi sekali-jalan: salin users + histories dari SQLite lama (data/app.db)
// ke PostgreSQL (DATABASE_URL, mis. Neon). ID dipertahankan agar riwayat tetap
// terhubung ke pemiliknya. Sesi lama tidak dipindahkan: user tinggal login lagi.
//
// Pemakaian:
//   DATABASE_URL=postgresql://... node scripts/migrate-sqlite-to-neon.js [path-sqlite]
//   (path-sqlite default: data/app.db)

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL belum diatur. Contoh:');
  console.error('  DATABASE_URL=postgresql://... node scripts/migrate-sqlite-to-neon.js');
  process.exit(1);
}

const sqlitePath = process.argv[2] || path.join(here, '..', 'data', 'app.db');
if (!fs.existsSync(sqlitePath)) {
  console.error(`File SQLite tidak ditemukan: ${sqlitePath}`);
  process.exit(1);
}

const source = new DatabaseSync(sqlitePath, { readOnly: true });
// Koneksi target memakai lib/db.js: deteksi SSL sama dengan aplikasi
// (SSL otomatis untuk host non-lokal, tanpa SSL untuk database lokal).
// adminSql dipakai untuk DDL dan tabel tanpa RLS; withUser untuk histories
// yang ber-RLS (FORCE membuat role admin pun tunduk pada policy).
const { adminSql: target, ensureSchema, withUser, closeDb } = await import('../lib/db.js');

const migrate = async () => {
  await ensureSchema();

  const users = source.prepare('SELECT id, email, password_hash, display_name, created_at FROM users').all();
  let usersMigrated = 0;
  let usersSkipped = 0;
  for (const u of users) {
    const inserted = await target`
      INSERT INTO users (id, email, password_hash, display_name, created_at)
      VALUES (${u.id}, ${u.email}, ${u.password_hash}, ${u.display_name}, ${Number(u.created_at)})
      ON CONFLICT (id) DO NOTHING
      RETURNING id`;
    if (inserted.count > 0) usersMigrated += 1;
    else usersSkipped += 1;
  }

  const histories = source
    .prepare('SELECT id, user_id, merchant, total_amount, payload, created_at FROM histories')
    .all();
  const byUser = new Map();
  for (const h of histories) {
    if (!byUser.has(h.user_id)) byUser.set(h.user_id, []);
    byUser.get(h.user_id).push(h);
  }
  let historiesMigrated = 0;
  let historiesSkipped = 0;
  for (const [userId, list] of byUser) {
    // Riwayat ber-RLS: insert harus dalam transaksi yang menyetel app.user_id.
    const inserted = await withUser(userId, async (tx) => {
      let count = 0;
      for (const h of list) {
        const rows = await tx`
          INSERT INTO histories (id, user_id, merchant, total_amount, payload, created_at)
          VALUES (${h.id}, ${h.user_id}, ${h.merchant}, ${Number(h.total_amount)}, ${h.payload}, ${Number(h.created_at)})
          ON CONFLICT (id) DO NOTHING
          RETURNING id`;
        count += rows.count;
      }
      return count;
    });
    historiesMigrated += inserted;
    historiesSkipped += list.length - inserted;
  }

  console.log(`Users   : ${usersMigrated} dipindah, ${usersSkipped} dilewati (sudah ada)`);
  console.log(`Riwayat : ${historiesMigrated} dipindah, ${historiesSkipped} dilewati (sudah ada)`);
};

try {
  await migrate();
  console.log('Migrasi selesai.');
} catch (error) {
  console.error('Migrasi gagal:', error.message);
  process.exitCode = 1;
} finally {
  source.close();
  await closeDb();
}
