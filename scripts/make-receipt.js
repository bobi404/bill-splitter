// Generate a synthetic cashier receipt image for testing /api/extract.
// Run: node scripts/make-receipt.js
import { chromium } from 'playwright-core';

const html = `
<body style="margin:0;background:#fff;font-family:monospace;padding:16px">
  <div style="max-width:320px;font-size:14px;line-height:1.7;color:#111">
    <div style="text-align:center"><b>WARUNG NANDA</b><br>Jl. Melati No. 12, Jakarta<br>--------------------------------</div>
    <div>Nasi Ayam Bakar 2 x 25.000 &nbsp;&nbsp; 50.000</div>
    <div>Es Kopi Susu 2 x 18.000 &nbsp;&nbsp; 36.000</div>
    <div>Kerupuk 1 x 8.000 &nbsp;&nbsp; 8.000</div>
    <div>--------------------------------</div>
    <div>Subtotal &nbsp;&nbsp; 94.000</div>
    <div>PB1 10% &nbsp;&nbsp; 9.400</div>
    <div>Service 5% &nbsp;&nbsp; 4.700</div>
    <div>Diskon Promo &nbsp;&nbsp; -10.000</div>
    <div>--------------------------------</div>
    <div><b>TOTAL &nbsp;&nbsp; 98.100</b></div>
    <div>Tunai &nbsp;&nbsp; 100.000</div>
    <div>Kembali &nbsp;&nbsp; 1.900</div>
    <div style="text-align:center">Terima kasih!</div>
  </div>
</body>`;

const browser = await chromium.connectOverCDP(process.env.CDP_URL || 'http://bs-chrome:9222');
const context = await browser.newContext({ viewport: { width: 360, height: 560 } });
const page = await context.newPage();
await page.setContent(html);
await page.screenshot({ path: '/app/test-receipt.png' });
await context.close();
await browser.close();
console.log('test-receipt.png dibuat');
