// End-to-end click-through verification (PRD flow, R-35 evidence).
// Runs in a node container, drives headless Chrome over CDP.
// Usage: node scripts/verify.js [baseUrl] (default http://app:3000)

import { chromium } from 'playwright-core';
import fs from 'node:fs';

const BASE = process.argv[2] || 'http://app:3000';
// Chrome menolak Host header berupa hostname (DNS rebinding protection),
// jadi hubungkan CDP lewat IP container, bukan nama jaringan.
const CDP = process.env.CDP_URL || 'http://bs-chrome:9222';
const SHOTS = new URL('../screenshots/', import.meta.url).pathname;
fs.mkdirSync(SHOTS, { recursive: true });

const failures = [];
const passes = [];
function check(name, cond, detail = '') {
  if (cond) {
    passes.push(name);
    console.log(`PASS ${name}`);
  } else {
    failures.push(`${name}${detail ? ` (${detail})` : ''}`);
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

const consoleErrors = [];

const browser = await chromium.connectOverCDP(CDP);
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  locale: 'id-ID',
});
const page = await context.newPage();
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

try {
  // 1. Halaman awal: gerbang wajib masuk menutup aplikasi.
  await page.goto(BASE, { waitUntil: 'networkidle' });
  const pageTitle = await page.title();
  check('judul halaman Smart Bill Splitter', pageTitle.includes('Bill Split'), `title="${pageTitle}"`);
  check('gerbang login tampil', await page.isVisible('#authGate'));
  check('aplikasi tersembunyi sebelum login', !(await page.isVisible('#uploadCard')));

  // Daftar lewat gerbang.
  await page.click('#gateToggle');
  check('gerbang beralih ke mode daftar', (await page.textContent('#gateTitle')) === 'Daftar' && (await page.isVisible('#gateNameField')));
  const gateEmail = `verify-${Date.now()}@test.local`;
  await page.fill('#gateName', 'Rina');
  await page.fill('#gateEmail', gateEmail);
  await page.fill('#gatePassword', 'rahasia-panjang');
  await page.click('#gateSubmit');
  await page.waitForSelector('#toast:not([hidden])');
  check('toast selamat datang muncul', (await page.textContent('#toast')).includes('Selamat datang'));
  check('aplikasi terbuka setelah daftar', await page.isVisible('#uploadCard'));
  check('tombol akun menampilkan nama', (await page.textContent('#userBtnLabel')) === 'Rina');

  // 2. Demo receipt: alur tanpa API, dilabeli demo (R-38).
  await page.click('#demoBtn');
  await page.waitForSelector('#receiptCard:not([hidden])');
  check('grand total demo Rp137.900', (await page.textContent('#grandTotalDisplay')).includes('137.900'));
  check('label sumber demo jujur', (await page.textContent('#receiptSource')).includes('demo'));
  check('peserta awal You ada', (await page.textContent('.participant-name')).includes('You'));

  // 3. F-07: draf bertahan setelah reload.
  await page.reload({ waitUntil: 'networkidle' });
  check('draf localStorage bertahan setelah refresh', await page.isVisible('#receiptCard'));
  check('grand total tetap setelah refresh', (await page.textContent('#grandTotalDisplay')).includes('137.900'));

  // 4. Tambah peserta (F-04). Form tetap terbuka untuk penambahan berturut-turut.
  await page.click('#addFriendBtn');
  await page.fill('#friendNameInput', 'Abby');
  await page.click('#addFriendForm button[type="submit"]');
  await page.fill('#friendNameInput', 'Angga');
  await page.click('#addFriendForm button[type="submit"]');
  const names = await page.$$eval('.participant-name', (els) => els.map((e) => e.textContent.trim()));
  check('tiga peserta terdaftar', names.length === 3 && names[0] === 'You' && names[1] === 'Abby' && names[2] === 'Angga', names.join(','));

  // 5. By Item: centang item per peserta, satu item bersama 3 orang (F-05).
  const expand = (nth) => page.locator(`.participant >> nth=${nth} >> [data-role="expand"]`);
  const checkbox = (row, nth) => page.locator(`.participant >> nth=${row} >> .check-item input >> nth=${nth}`);

  await expand(0).click();
  await checkbox(0, 0).check(); // Nasi Goreng Spesial
  await checkbox(0, 2).check(); // Es Teh Manis (shared)
  await expand(0).click();

  await expand(1).click();
  await checkbox(1, 1).check(); // Ayam Bakar Madu
  await checkbox(1, 2).check(); // Es Teh Manis (shared)
  await checkbox(1, 3).check(); // Kerupuk Udang
  await expand(1).click();

  await expand(2).click();
  await checkbox(2, 2).check(); // Es Teh Manis (shared)
  await expand(2).click();

  const bannerClass = await page.getAttribute('#validationBanner', 'class');
  const bannerText = await page.textContent('#validationBanner');
  check('banner hijau Total Sesuai Struk', bannerClass.includes('ok') && bannerText.includes('Total Sesuai Struk'), bannerText);

  const amounts = await page.$$eval('[data-role="amount"]', (els) => els.map((e) => e.textContent.trim()));
  check('jumlah peserta terhitung proporsional', amounts[0] === '50.243' && amounts[1] === '74.829' && amounts[2] === '12.828', amounts.join(' | '));
  const allocatedSum = amounts.reduce((acc, a) => acc + Number(a.replaceAll('.', '')), 0);
  check('total alokasi persis 137.900', allocatedSum === 137900, String(allocatedSum));

  // 6. F-06: share modal, teks WhatsApp, info pembayaran.
  await page.fill('#paymentInput', 'BCA 1234567890 a.n. You');
  await page.click('#shareBtn');
  await page.waitForSelector('#shareModal:not([hidden])');
  const shareText = await page.inputValue('#shareText');
  check('teks berisi header merchant', shareText.includes('*Rincian Patungan - Warung Nusantara*'));
  check('teks berisi total struk', shareText.includes('Total Struk: Rp137.900'));
  check('teks berisi item per orang', shareText.includes('Es Teh Manis (dibagi 3:'));
  check('teks berisi info transfer', shareText.includes('Transfer ke: BCA 1234567890 a.n. You'));
  check('teks tanpa em dash', !shareText.includes('—'));
  await page.click('#copyBtn');
  await page.waitForSelector('#toast:not([hidden])');
  check('toast konfirmasi salin muncul', (await page.textContent('#toast')).length > 3);
  await page.keyboard.press('Escape');
  check('modal tertutup dengan Escape', await page.isHidden('#shareModal'));

  // 7. F-03: edit rincian, grand total ikut komponen.
  await page.click('#editReceiptBtn');
  await page.waitForSelector('#editModal:not([hidden])');
  await page.locator('.edit-item input[data-field="price"]').first().fill('40000');
  const computed = await page.textContent('#editComputed');
  check('komponen dihitung ulang live', computed.includes('142.900'), computed);
  check('grand total input mengikuti komponen', (await page.inputValue('#editGrandTotal')) === '142900');
  await page.click('#saveReceiptBtn');
  check('grand total display terbarui', (await page.textContent('#grandTotalDisplay')).includes('142.900'));
  check('banner tetap seimbang setelah edit', (await page.getAttribute('#validationBanner', 'class')).includes('ok'));

  // 8. Mode Custom: selisih manual muncul.
  await page.click('.mode-pill[data-mode="custom"]');
  const customs = page.locator('[data-role="custom-amount"]');
  await customs.nth(0).fill('50000');
  await customs.nth(1).fill('70000');
  await customs.nth(2).fill('12828');
  const customBanner = await page.textContent('#validationBanner');
  check('banner peringatan selisih di mode custom', customBanner.includes('Selisih alokasi'), customBanner);

  // 9. Mode Split Equally: bagi rata persis.
  await page.click('.mode-pill[data-mode="equally"]');
  const equalAmounts = await page.$$eval('[data-role="amount"]', (els) => els.map((e) => e.textContent.trim()));
  check('bagi rata: 47.634 / 47.633 / 47.633', equalAmounts[0] === '47.634' && equalAmounts[1] === '47.633' && equalAmounts[2] === '47.633', equalAmounts.join(' | '));
  check('banner hijau kembali di equally', (await page.getAttribute('#validationBanner', 'class')).includes('ok'));

  // 10. R-03: tanpa overflow horizontal di lebar ponsel dan tablet.
  for (const width of [360, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`tanpa overflow horizontal pada ${width}px`, overflow <= 0, `selisih ${overflow}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // Screenshot bukti visual.
  await page.click('.mode-pill[data-mode="byItem"]');
  await page.screenshot({ path: `${SHOTS}mobile-split.png`, fullPage: true });
  await page.click('#shareBtn');
  await page.screenshot({ path: `${SHOTS}share-modal.png` });
  await page.keyboard.press('Escape');
  await page.click('#resetBtn');
  await page.screenshot({ path: `${SHOTS}confirm-reset.png` });
  await page.click('#confirmResetBtn');
  await page.screenshot({ path: `${SHOTS}upload-empty.png` });
  check('reset mengembalikan ke upload state', await page.isVisible('#uploadCard'));

  // 12. Riwayat: simpan, muat, dan logout kembali ke gerbang.
  await page.click('#demoBtn');
  await page.waitForSelector('#receiptCard:not([hidden])');
  await page.click('#saveBtn');
  await page.waitForFunction(() => document.querySelector('#toast') && !document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.includes('Tersimpan'));
  check('sesi tersimpan ke riwayat', true);

  await page.reload({ waitUntil: 'networkidle' });
  check('sesi login bertahan, gerbang tidak muncul', await page.isHidden('#authGate'));
  check('draf struk tetap ada setelah reload', await page.isVisible('#receiptCard'));

  await page.click('#userBtn');
  await page.waitForSelector('#historyModal:not([hidden])');
  // Tunggu fetch daftar selesai (Neon ada latensi jaringan + cold start).
  await page.waitForFunction(() => {
    const el = document.querySelector('#historyList');
    return el && !el.textContent.includes('Memuat riwayat');
  });
  check('daftar riwayat berisi Warung Nusantara', (await page.textContent('#historyList')).includes('Warung Nusantara'));
  await page.screenshot({ path: `${SHOTS}history-modal.png` });
  await page.click('.history-open');
  await page.waitForFunction(() => document.querySelector('#historyModal').hidden === true);
  check('riwayat dimuat kembali ke layar', (await page.textContent('#grandTotalDisplay')).includes('137.900'));

  await page.click('#userBtn');
  await page.waitForSelector('#historyModal:not([hidden])');
  await page.click('#logoutBtn');
  await page.waitForSelector('#toast:not([hidden])');
  check('logout memunculkan gerbang lagi', await page.isVisible('#authGate'));
  check('aplikasi tersembunyi setelah logout', !(await page.isVisible('#receiptCard')));

  // Login ulang dengan akun yang baru dibuat: alur masuk bekerja.
  await page.fill('#gateEmail', gateEmail);
  await page.fill('#gatePassword', 'rahasia-panjang');
  await page.click('#gateSubmit');
  await page.waitForFunction(() => document.querySelector('#authGate').hidden === true);
  const appOpen = await page.evaluate(() => !document.body.classList.contains('locked'));
  const mainVisible = (await page.isVisible('#uploadCard')) || (await page.isVisible('#receiptCard'));
  check('login ulang berhasil membuka aplikasi', appOpen && mainVisible);

  // 11. Console bersih (R-35).
  check('tanpa error console', consoleErrors.length === 0, consoleErrors.join(' || '));
} finally {
  await context.close();
  await browser.close();
}

console.log(`\n${passes.length} lulus, ${failures.length} gagal`);
if (failures.length > 0) {
  console.log('Gagal: ' + failures.join('; '));
  process.exit(1);
}
