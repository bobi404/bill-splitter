# Smart Bill Splitter

Bagi tagihan makan bersama atau pesanan delivery grup secara proporsional, langsung dari foto struk. AI vision membaca item dan nominal dari struk, kamu tinggal centang item milik siapa, dan aplikasi menghitung porsi pajak, biaya layanan, ongkir, serta diskon tiap orang, lalu menyiapkan teks siap tempel untuk WhatsApp.

Dibangun sesuai PRD.md dan DESIGN.md di repositori ini.

## Fitur (MVP)

- **Unggah struk** (F-01): foto JPG, PNG, WEBP maksimal 5 MB, via klik atau drag and drop, dengan pratinjau.
- **Ekstraksi AI vision** (F-02): gambar dikirim ke model vision (default `glm-4.6v` via gateway, bisa diganti lewat `ANTHROPIC_MODEL` dan `ANTHROPIC_BASE_URL`; kompatibel juga dengan API Anthropic langsung), respons JSON divalidasi ketat terhadap skema di sisi server sebelum dipakai frontend.
- **Koreksi manual** (F-03): edit nama, qty, harga, semua komponen biaya, dan grand total lewat modal.
- **Manajemen peserta** (F-04): tambah, ganti nama, hapus peserta; centang item milik tiap orang; item bersama dibagi rata.
- **Kalkulasi proporsional** (F-05): pajak dan biaya dibagi mengikuti rasio subtotal belanja tiap orang, dengan pembulatan metode largest remainder agar total selalu persis.
- **Ekspor WhatsApp** (F-06): satu klik menyalin rincian per orang plus info transfer opsional.
- **Draf lokal** (F-07): draf tersimpan di localStorage, aman dari refresh halaman.
- **Akun & riwayat**: daftar/masuk dengan email dan password (bcrypt, sesi cookie httpOnly). Sesinya bisa disimpan ke riwayat, dibuka lagi utuh, atau dihapus. Riwayat selalu difilter milik user yang login; anonim tetap bisa memakai aplikasi penuh tanpa akun.

Tiga mode pembagian: **By Item (AI)**, **Split Equally**, dan **Custom**.

## Menjalankan lokal

Butuh Node.js 22.5+ (script migrasi memakai `node:sqlite` bawaan) dan PostgreSQL (lokal atau Neon).

```bash
npm install
cp .env.example .env
# isi DATABASE_URL dan ANTHROPIC_API_KEY di .env
npm start
```

Contoh Postgres lokal cepat untuk development:

```bash
docker run -d --name pg -e POSTGRES_PASSWORD=test -p 5432:5432 postgres:16
# lalu di .env: DATABASE_URL=postgres://postgres:test@localhost:5432/postgres
```

Untuk **Neon**: ambil Connection String ber-POOLER dari dashboard, isi ke `DATABASE_URL` (SSL aktif otomatis untuk host non-lokal).

Buka `http://localhost:3000`. Tanpa API key, endpoint ekstraksi menjelaskan cara konfigurasi; UI tetap bisa dicoba lewat tombol **struk contoh (demo)**.

Credential AI juga bisa datang dari `ant auth login` (SDK membacanya otomatis); di Docker gunakan `ANTHROPIC_API_KEY` di `.env`.

## Data & penyimpanan

- Database: **PostgreSQL** (lokal atau [Neon](https://neon.tech)) via driver `postgres`, skema dibuat otomatis saat startup (`ensureSchema`).
- **Row Level Security**: tabel `histories` ber-RLS ENABLE + FORCE dengan policy `hist_owner_isolation` (baris hanya terlihat/dapat ditulis oleh transaksi yang menyetel `app.user_id`). Runtime memakai role aplikasi non-owner (`DB_APP_ROLE`) lewat `DATABASE_APP_URL`, semua operasi riwayat dibungkus transaksi `withUser()`; role admin (`DATABASE_URL`) hanya untuk DDL dan migration. Isolasi antar user kini ditaguhkan dua lapis: filter aplikasi DAN policy database, dibuktikan oleh test `RLS: database menolak lintas user`.
- Migrasi dari SQLite lama (folder `data/` warisan versi awal):
  ```bash
  DATABASE_URL=postgresql://... node scripts/migrate-sqlite-to-neon.js
  ```
  ID pengguna dipertahankan, sehingga riwayat tetap terhubung ke pemiliknya; sesi lama tidak dipindah (login ulang saja).
- Password di-hash bcrypt (cost 10); sesi adalah token acak 32 byte di tabel `sessions`, dikirim sebagai cookie httpOnly SameSite=Lax.
- Login dibatasi 10 percobaan per 15 menit per IP.
- Untuk produksi: isi `DB_APP_PASSWORD` dengan nilai kuat (default dev: `bill_app`), dan isi `DATABASE_APP_URL` memakai role yang sama.

## CI & security scanning

CI berjalan otomatis di setiap push/PR ke `main` (`.github/workflows/ci.yml`):

1. **Test** — unit + integration (`npm test`) dengan Postgres service container, mencakup test isolasi antar user dan RLS

Hasilnya terlihat di tab **Actions** GitHub. [Dependabot](https://docs.github.com/en/code-security/dependabot) (`.github/dependabot.yml`) membuka PR mingguan untuk update npm, GitHub Actions, dan base image Docker.

## Menjalankan dengan Docker

```bash
docker compose up --build
```

Set `DATABASE_URL`, `DATABASE_APP_URL`, `DB_APP_PASSWORD`, dan `ANTHROPIC_API_KEY` di `.env` terlebih dahulu (compose membaca file itu secara otomatis).

## Deploy ke AWS: satu EC2 di belakang CloudFront

Frontend, `/shared/`, dan API dilayani oleh satu origin (Express di EC2); CloudFront memberi HTTPS, domain `*.cloudfront.net`, dan edge cache untuk aset statis.

1. **EC2** (t3.micro, Ubuntu 24.04). Security group: SSH 22 dari IP kamu, HTTP 80 dari 0.0.0.0/0 (nanti dipadatkan ke prefix list CloudFront).
2. Di server:
   ```bash
   sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
   sudo usermod -aG docker ubuntu && exit   # login ulang
   git clone https://github.com/USERNAME/smart-bill-splitter.git && cd smart-bill-splitter
   cp .env.example .env && nano .env        # DATABASE_URL Neon, DATABASE_APP_URL, DB_APP_PASSWORD, ANTHROPIC_API_KEY
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d
   ```
   Aplikasi live di `http://<IP-EC2>`.
3. **CloudFront**: satu origin (HTTP 80 ke IP EC2) dengan dua behavior:
   - `/api/*`: Cache policy `Managed-CachingDisabled` + Origin request policy `Managed-AllViewerExceptHostHeader` (wajib: cookie sesi dan `X-Forwarded-Proto` harus sampai ke server, kalau tidak login rusak diam-diam)
   - Default `*`: Cache policy `Managed-CachingOptimized`. Agar `index.html` tidak basi lama setelah deploy, pakai cache policy kustom TTL singkat (mis. 60 detik) atau jalankan invalidation satu-liner: `aws cloudfront create-invalidation --distribution-id <ID> --paths "/index.html"`
4. Update: `git pull && docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d`.
5. Hardening setelah jalan: security group port 80 dibatasi ke prefix list CloudFront, `DB_APP_PASSWORD` kuat di server, billing alarm CloudWatch.

Frontend dan backend satu origin, jadi tidak ada CORS dan tidak ada pipeline terpisah; kalau nanti butuh split S3, cukup tambah origin kedua tanpa mengubah backend.

## Uji

```bash
npm test
```

Unit test mencakup engine kalkulasi: pembagian item bersama, metode largest remainder (termasuk angka negatif saat diskon dominan), distribusi proporsional sesuai rumus PRD 6.1, mode equally dan custom, format rupiah, bentuk pesan WhatsApp, serta jaminan tanpa em dash di teks keluaran.

## Struktur

```
server.js           Express: static file, POST /api/extract (vision model), GET /api/health
lib/db.js           PostgreSQL (postgres.js): skema users, sessions, histories + helper async
lib/auth.js         Signup/login/logout/me, middleware requireAuth, rate limit login
lib/history.js      CRUD riwayat per user (selalu difilter user_id)
shared/calc.js      Engine kalkulasi murni (dipakai frontend, diuji oleh node --test)
public/             UI mobile-first tanpa build step (HTML, CSS, JS module)
scripts/            Migrasi SQLite -> Postgres, verifikasi end-to-end, pembuat struk uji
test/               Unit test engine kalkulasi + API auth/riwayat
```

## Catatan privasi

Gambar struk diproses in-memory di server dan tidak pernah ditulis ke disk. Kunci API hanya hidup di environment variable sisi server dan tidak pernah terekpos ke browser. Tidak ada registrasi akun, tidak ada database.
