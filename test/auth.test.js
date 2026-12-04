// Test API auth + riwayat: isolasi antar user adalah fokus utamanya.
// DB_PATH diarahkan ke file sementara sebelum import modul aplikasi.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-auth-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { buildApp } = await import('../server.js');
const { closeDb } = await import('../lib/db.js');

let server;
let base;

before(() => {
  server = buildApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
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
