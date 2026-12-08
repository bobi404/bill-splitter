// Test API auth + riwayat + RLS: isolasi antar user adalah fokus utamanya.
// Butuh Postgres: jalankan docker run -d --name pg -e POSTGRES_PASSWORD=test -p 5432:5432 postgres:16
// lalu:
//   DATABASE_URL=postgres://postgres:test@localhost:5432/postgres \
//   DATABASE_APP_URL=postgres://bill_app:bill_app@localhost:5432/postgres npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:test@localhost:5432/postgres';
process.env.DATABASE_APP_URL =
  process.env.DATABASE_APP_URL || 'postgres://bill_app:bill_app@localhost:5432/postgres';
// .env memuat DB_APP_PASSWORD produksi; paksa default lokal agar cocok dengan
// URL di atas, mengikuti perilaku CI yang tidak memuat .env sama sekali.
process.env.DB_APP_PASSWORD = process.env.DB_APP_PASSWORD || 'bill_app';

const { buildApp } = await import('../server.js');
const { sql, adminSql, withUser, closeDb } = await import('../lib/db.js');

let server;
let base;

before(async () => {
  const app = await buildApp();
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  // Mulai bersih tiap run; pembersihan memakai koneksi admin karena
  // TRUNCATE bukan privilege role aplikasi. Skema dijamin oleh buildApp.
  await adminSql`TRUNCATE histories, sessions, users CASCADE`;
});

after(async () => {
  server.close();
  await closeDb();
});

// Klien fetch mini yang menyimpan cookie sesi antar panggilan.
function makeClient() {
  let cookie = '';
  return {
    async req(method, url, body) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers['Cookie'] = cookie;
      const res = await fetch(base + url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      return res;
    },
  };
}

function samplePayload(total = 137900) {
  return {
    receipt: {
      merchantName: 'Warung Nusantara',
      items: [{ id: 'i1', name: 'Nasi Goreng', qty: 1, totalPrice: total }],
      tax: 0,
      serviceCharge: 0,
      otherFees: 0,
      discount: 0,
      grandTotal: total,
      source: 'demo',
    },
    participants: [{ id: 'p1', name: 'You' }],
    assignments: { i1: ['p1'] },
    mode: 'byItem',
    customAmounts: {},
    paymentInfo: '',
  };
}

test('signup, me, dan isolasi riwayat antar user', async () => {
  const alice = makeClient();
  const res = await alice.req('POST', '/api/auth/signup', {
    email: 'alice@test.id',
    password: 'rahasia-aman',
    name: 'Alice',
  });
  assert.equal(res.status, 201);
  const user = (await res.json()).user;
  assert.equal(user.email, 'alice@test.id');
  assert.equal(user.displayName, 'Alice');

  const me = await alice.req('GET', '/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.id, user.id);

  // Simpan dua riwayat milik Alice.
  const save1 = await alice.req('POST', '/api/history', {
    merchant: 'Warung Nusantara',
    totalAmount: 137900,
    payload: samplePayload(137900),
  });
  assert.equal(save1.status, 201);
  const id1 = (await save1.json()).id;
  const save2 = await alice.req('POST', '/api/history', {
    merchant: 'Kafe Sore',
    totalAmount: 45000,
    payload: samplePayload(45000),
  });
  assert.equal(save2.status, 201);

  const list = await alice.req('GET', '/api/history');
  const items = (await list.json()).items;
  assert.equal(items.length, 2);
  // Terbaru dulu: Kafe Sore di atas Warung Nusantara.
  assert.equal(items[0].merchant, 'Kafe Sore');
  assert.equal(items[1].id, id1);

  const detail = await alice.req('GET', `/api/history/${id1}`);
  assert.equal(detail.status, 200);
  const entry = await detail.json();
  assert.equal(entry.payload.receipt.merchantName, 'Warung Nusantara');
  assert.equal(entry.totalAmount, 137900);

  // Bob mendaftar dan TIDAK boleh melihat riwayat Alice.
  const bob = makeClient();
  await bob.req('POST', '/api/auth/signup', {
    email: 'bob@test.id',
    password: 'rahasia-bob',
  });
  assert.equal((await bob.req('GET', `/api/history/${id1}`)).status, 404);
  assert.equal((await bob.req('DELETE', `/api/history/${id1}`)).status, 404);
  const bobList = await bob.req('GET', '/api/history');
  assert.equal((await bobList.json()).items.length, 0);

  // Alice masih bisa menghapus miliknya sendiri.
  assert.equal((await alice.req('DELETE', `/api/history/${id1}`)).status, 200);
  const afterDelete = await alice.req('GET', '/api/history');
  assert.equal((await afterDelete.json()).items.length, 1);
});

test('login, logout, dan validasi', async () => {
  const client = makeClient();
  const bad = await client.req('POST', '/api/auth/login', {
    email: 'alice@test.id',
    password: 'password-ngawur',
  });
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error, 'Email atau password salah.');

  const ok = await client.req('POST', '/api/auth/login', {
    email: 'alice@test.id',
    password: 'rahasia-aman',
  });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).user.id);

  const dup = await client.req('POST', '/api/auth/signup', {
    email: 'alice@test.id',
    password: 'rahasia-aman',
  });
  assert.equal(dup.status, 409);

  const shortPw = await makeClient().req('POST', '/api/auth/signup', {
    email: 'pendek@test.id',
    password: '123',
  });
  assert.equal(shortPw.status, 400);

  const noSession = await makeClient().req('GET', '/api/auth/me');
  // 200 dengan user null, bukan 401, agar cek status tidak mengotori console.
  assert.equal(noSession.status, 200);
  assert.equal((await noSession.json()).user, null);

  const historyNoAuth = await makeClient().req('GET', '/api/history');
  assert.equal(historyNoAuth.status, 401);

  const logout = await client.req('POST', '/api/auth/logout');
  assert.equal(logout.status, 200);
  const meAfter = await client.req('GET', '/api/auth/me');
  assert.equal(meAfter.status, 200);
  assert.equal((await meAfter.json()).user, null);
});

test('detail riwayat id acak tidak bocor', async () => {
  const alice = makeClient();
  await alice.req('POST', '/api/auth/login', {
    email: 'alice@test.id',
    password: 'rahasia-aman',
  });
  const res = await alice.req('GET', '/api/history/id-yang-tidak-ada');
  assert.equal(res.status, 404);
});

test('ekstraksi butuh sesi: tanpa login diblokir 401', async () => {
  const anon = makeClient();
  const res = await anon.req('POST', '/api/extract', {
    dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  });
  assert.equal(res.status, 401);
});

test('RLS: database menolak lintas user walau tanpa filter aplikasi', async () => {
  // Dua user baru lewat API, masing-masing dengan satu riwayat.
  const a = makeClient();
  await a.req('POST', '/api/auth/signup', { email: 'rls-a@test.id', password: 'rahasia-rls' });
  const savedA = await a.req('POST', '/api/history', {
    merchant: 'Milik A',
    totalAmount: 10000,
    payload: samplePayload(10000),
  });
  const idA = (await savedA.json()).id;

  const b = makeClient();
  const resB = await b.req('POST', '/api/auth/signup', { email: 'rls-b@test.id', password: 'rahasia-rls' });
  const bobId = (await resB.json()).user.id;

  // 1. Koneksi ber-identitas A hanya melihat baris milik A, walau SELECT tanpa WHERE user_id.
  const meA = await a.req('GET', '/api/auth/me');
  const aliceId = (await meA.json()).user.id;
  const rowsForA = await withUser(aliceId, (tx) => tx`SELECT id, user_id FROM histories`);
  assert.ok(rowsForA.length >= 1);
  assert.ok(rowsForA.every((r) => r.user_id === aliceId));

  // 2. Koneksi ber-identitas B tidak melihat riwayat A sama sekali.
  const rowsForB = await withUser(bobId, (tx) => tx`SELECT id, user_id FROM histories`);
  assert.equal(rowsForB.length, 0);

  // 3. UPDATE/DELETE lintas user memengaruhi nol baris.
  const changed = await withUser(bobId, (tx) =>
    tx`UPDATE histories SET merchant = 'diretas' WHERE id = ${idA} RETURNING 1`
  );
  assert.equal(changed.count, 0);

  // 4. INSERT dengan user_id milik orang lain ditolak policy WITH CHECK.
  await assert.rejects(
    withUser(bobId, (tx) => tx`
      INSERT INTO histories (id, user_id, merchant, total_amount, payload, created_at)
      VALUES ('rls-sneaky', ${idA}, 'bajakan', 1, '{}', 1)`
    ),
    (err) => /policy|row-level|42501/i.test(String(err.message) + String(err.code))
  );

  // 5. Bukti bahwa baris A tetap utuh (tidak tersentuh update/delete B).
  const stillThere = await withUser(aliceId, (tx) =>
    tx`SELECT merchant FROM histories WHERE id = ${idA}`
  );
  assert.equal(stillThere[0].merchant, 'Milik A');
});
