# Smart Bill Splitter

Bagi tagihan makan bersama atau pesanan delivery grup secara proporsional, langsung dari foto struk. AI vision membaca item dan nominal dari struk, kamu tinggal centang item milik siapa, dan aplikasi menghitung porsi pajak, biaya layanan, ongkir, serta diskon tiap orang, lalu menyiapkan teks siap tempel untuk WhatsApp.

Dibangun sesuai PRD.md dan DESIGN.md di repositori ini.

## Fitur (MVP)

- **Unggah struk** (F-01): foto JPG, PNG, WEBP maksimal 5 MB, via klik atau drag and drop, dengan pratinjau.
- **Ekstraksi AI vision** (F-02): gambar dikirim ke model vision (default Claude, bisa diganti lewat `ANTHROPIC_MODEL` dan `ANTHROPIC_BASE_URL`), respons JSON divalidasi ketat terhadap skema di sisi server sebelum dipakai frontend.
- **Koreksi manual** (F-03): edit nama, qty, harga, semua komponen biaya, dan grand total lewat modal.
- **Manajemen peserta** (F-04): tambah, ganti nama, hapus peserta; centang item milik tiap orang; item bersama dibagi rata.
- **Kalkulasi proporsional** (F-05): pajak dan biaya dibagi mengikuti rasio subtotal belanja tiap orang, dengan pembulatan metode largest remainder agar total selalu persis.
- **Ekspor WhatsApp** (F-06): satu klik menyalin rincian per orang plus info transfer opsional.
- **Draf lokal** (F-07): draf tersimpan di localStorage, aman dari refresh halaman.
- **Akun & riwayat**: daftar/masuk dengan email dan password (bcrypt, sesi cookie httpOnly). Sesinya bisa disimpan ke riwayat, dibuka lagi utuh, atau dihapus. Riwayat selalu difilter milik user yang login; anonim tetap bisa memakai aplikasi penuh tanpa akun.

Tiga mode pembagian: **By Item (AI)**, **Split Equally**, dan **Custom**.

## Menjalankan lokal

Butuh Node.js 22.5+ (database SQLite memakai `node:sqlite` bawaan Node).

```bash
npm install
cp .env.example .env
# isi ANTHROPIC_API_KEY di .env, atau tanpa key: jalankan `ant auth login`
npm start
```

Buka `http://localhost:3000`. Tanpa API key, server tetap jalan dan UI bisa dicoba penuh lewat tombol **struk contoh (demo)**; endpoint ekstraksi akan menjelaskan bahwa key belum diatur.

Credential juga bisa datang dari `ant auth login` (profil OAuth, tanpa API key) karena SDK membacanya otomatis; di Docker gunakan `ANTHROPIC_API_KEY` di `.env`.

## Data & penyimpanan

- Database: **SQLite** via `node:sqlite` (tanpa module native), file di `data/app.db` dengan mode WAL. Folder `data/` di-mount sebagai volume saat pakai Docker, jadi akun dan riwayat bertahan walau container di-recreate.
- Password di-hash bcrypt (cost 10); sesi adalah token acak 32 byte di tabel `sessions`, dikirim sebagai cookie httpOnly SameSite=Lax.
- Login dibatasi 10 percobaan per 15 menit per IP.

## Menjalankan dengan Docker

```bash
docker compose up --build
```

Set `ANTHROPIC_API_KEY` di `.env` terlebih dahulu (compose membaca file itu secara otomatis).

## Uji

```bash
npm test
```

Unit test mencakup engine kalkulasi: pembagian item bersama, metode largest remainder (termasuk angka negatif saat diskon dominan), distribusi proporsional sesuai rumus PRD 6.1, mode equally dan custom, format rupiah, bentuk pesan WhatsApp, serta jaminan tanpa em dash di teks keluaran.

## Struktur

```
server.js           Express: static file, POST /api/extract (Claude vision), GET /api/health
lib/db.js           SQLite (node:sqlite): skema users, sessions, histories + helper
lib/auth.js         Signup/login/logout/me, middleware requireAuth, rate limit login
lib/history.js      CRUD riwayat per user (selalu difilter user_id)
shared/calc.js      Engine kalkulasi murni (dipakai frontend, diuji oleh node --test)
public/             UI mobile-first tanpa build step (HTML, CSS, JS module)
test/               Unit test engine kalkulasi + API auth/riwayat
```

## Catatan privasi

Gambar struk diproses in-memory di server dan tidak pernah ditulis ke disk. Kunci API hanya hidup di environment variable sisi server dan tidak pernah terekpos ke browser. Tidak ada registrasi akun, tidak ada database.
