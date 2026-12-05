import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
// Skema dari zod/v4 (subpath yang sama dengan helper SDK; API kompatibel).
import { z } from 'zod/v4';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import authRoutes, { requireAuth } from './lib/auth.js';
import historyRoutes from './lib/history.js';
import { ensureSchema, sql } from './lib/db.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (no dependency). Existing process.env always wins.
function loadEnvFile() {
  const envPath = path.join(here, '.env');
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnvFile();

const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // PRD F-01: maks 5 MB
const ALLOWED_MEDIA = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

// PRD 4.2: skema output JSON dari AI, divalidasi sebelum dikirim ke frontend.
const ReceiptSchema = z.object({
  merchant_name: z.string(),
  items: z.array(
    z.object({
      name: z.string(),
      qty: z.number().int(),
      total_price: z.number(),
    })
  ),
  tax: z.number(),
  service_charge: z.number(),
  other_fees: z.number(),
  discount: z.number(),
  grand_total: z.number(),
});

const EXTRACTION_PROMPT = `You are a receipt extraction engine for a bill splitting app.
Read the receipt photo or order screenshot and return structured data.

Output format: return ONLY the raw JSON object. No markdown, no code fences, no commentary.

Rules:
- name: item name exactly as printed. qty: integer quantity. total_price: the line total (qty x unit price) as a plain number, no thousand separators.
- tax: total tax amount printed (PPN, PB1, VAT, pajak). service_charge: service / biaya layanan. Sum multiple entries.
- other_fees: delivery fee, ongkir, packaging, and any other fee lines, summed.
- discount: total discount / promo potongan as a positive number.
- grand_total: the final total printed on the receipt, as a plain number.
- Any component not present on the receipt is 0.
- currency amounts never include separators: write 150000, never 150.000.
- If the image is not a receipt or an order detail, return an empty items array, 0 for every number, and an empty merchant_name string.

JSON schema:
{"merchant_name": string, "items": [{"name": string, "qty": number, "total_price": number}], "tax": number, "service_charge": number, "other_fees": number, "discount": number, "grand_total": number}`;

// Gateway non-Anthropic sering membungkus JSON dalam fence markdown atau
// menambah teks lain. Ekstrak objek JSON pertama dari teks secara toleran.
function extractJsonObject(text) {
  const trimmed = text.trim();
  const attempts = [
    trimmed,
    // Isi fence ```json ... ``` atau ``` ... ```
    ...[...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]),
    // Fallback: dari { pertama sampai } terakhir.
    trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1),
  ];
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Coba kandidat berikutnya.
    }
  }
  return null;
}

// Client dibuat saat request pertama; kredensial dari ANTHROPIC_API_KEY,
// ANTHROPIC_AUTH_TOKEN, atau profil `ant auth login` (SDK yang menyelesaikan).
let anthropic = null;
function getClient() {
  if (!anthropic) {
    anthropic = new Anthropic({ timeout: 60_000 });
  }
  return anthropic;
}

function hasCredentials() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

async function buildApp() {
  await ensureSchema();
  const app = express();
  // Tunnel (cloudflared) meneruskan X-Forwarded-Proto: agar cookie secure
  // dan req.ip akurat di belakangan.
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '8mb' }));
  app.use(express.static(path.join(here, 'public')));
  // Calculation engine dibagikan agar app.js bisa mengimpornya sebagai module.
  app.use('/shared', express.static(path.join(here, 'shared')));

  app.get('/api/health', async (_req, res) => {
    let dbOk = true;
    try {
      await sql`SELECT 1`;
    } catch {
      dbOk = false;
    }
    res.json({ ok: true, model: MODEL, keyConfigured: hasCredentials(), db: dbOk });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/history', historyRoutes);

  app.post('/api/extract', requireAuth, extractReceipt);
  return app;
}

function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) return null;
  const mediaType = match[1];
  let base64 = match[2].replace(/\s+/g, '');
  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
  if (buffer.length === 0) return null;
  if (buffer.length > MAX_IMAGE_BYTES) return { tooLarge: true };
  return { mediaType, base64, buffer };
}

function normalizeReceipt(raw) {
  const num = (v) => Math.max(0, Math.round(Number(v) || 0));
  const items = (Array.isArray(raw.items) ? raw.items : []).map((it, i) => ({
    id: `ai-${i + 1}`,
    name: String(it.name || '').trim() || `Item ${i + 1}`,
    qty: Math.max(1, Math.round(Number(it.qty) || 1)),
    totalPrice: num(it.total_price),
  }));
  const receipt = {
    merchantName: String(raw.merchant_name || '').trim(),
    items,
    tax: num(raw.tax),
    serviceCharge: num(raw.service_charge),
    otherFees: num(raw.other_fees),
    discount: num(raw.discount),
    grandTotal: num(raw.grand_total),
  };
  // Struk tanpa grand total tercetak: hitung dari komponen agar tetap berguna.
  if (receipt.grandTotal === 0 && receipt.items.length > 0) {
    const itemsSum = receipt.items.reduce((acc, it) => acc + it.totalPrice, 0);
    receipt.grandTotal =
      itemsSum + receipt.tax + receipt.serviceCharge + receipt.otherFees - receipt.discount;
  }
  return receipt;
}

async function extractReceipt(req, res) {
  if (!hasCredentials()) {
    return res.status(503).json({
      error:
        'API key belum diatur. Isi ANTHROPIC_API_KEY di file .env (salin dari .env.example), lalu restart server.',
    });
  }

  const parsed = parseDataUrl(req.body && req.body.dataUrl);
  if (!parsed) {
    return res.status(400).json({
      error:
        'Gambar tidak valid. Gunakan JPG, PNG, atau WEBP maksimal 5 MB.',
    });
  }
  if (parsed.tooLarge) {
    return res.status(413).json({
      error: 'Ukuran gambar melebihi 5 MB. Kompres dulu atau screenshot ulang.',
    });
  }

  try {
    // messages.create + validasi skema manual (bukan messages.parse):
    // gateway non-Anthropic tidak selalu mendukung structured output
    // (output_config.format), jadi kepatuhan skema ditegakkan di server.
    const response = await getClient().messages.create(
      {
        model: MODEL,
        max_tokens: 16000,
        system: EXTRACTION_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: parsed.mediaType, data: parsed.base64 },
              },
              {
                type: 'text',
                text: 'Ekstrak data struk dari gambar ini sesuai skema.',
              },
            ],
          },
        ],
      },
      { timeout: 60_000 }
    );

    if (response.stop_reason === 'refusal') {
      return res.status(422).json({
        error:
          'Model menolak memproses gambar ini. Coba gambar struk yang lebih jelas.',
      });
    }
    if (response.stop_reason === 'max_tokens') {
      return res.status(422).json({
        error: 'Struk terlalu panjang sehingga hasil terpotong. Foto bagian item saja.',
      });
    }

    const text = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    const raw = extractJsonObject(text);
    if (!raw) {
      return res.status(422).json({
        error: 'Hasil ekstraksi tidak berbentuk JSON. Coba lagi atau koreksi manual.',
      });
    }
    const validated = ReceiptSchema.safeParse(raw);
    if (!validated.success) {
      console.error('Schema validation failed:', validated.error.issues.slice(0, 5));
      return res.status(422).json({
        error: 'Hasil ekstraksi tidak sesuai skema. Coba lagi atau koreksi manual.',
      });
    }

    const receipt = normalizeReceipt(validated.data);
    if (receipt.items.length === 0) {
      return res.status(422).json({
        error:
          'Tidak ada item terdeteksi. Pastikan gambar berupa struk kasir atau screenshot rincian pesanan yang terbaca jelas.',
      });
    }
    return res.json({ receipt });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      return res.status(503).json({
        error: 'Kunci API tidak valid atau kedaluwarsa. Periksa ANTHROPIC_API_KEY di .env.',
      });
    }
    if (error instanceof Anthropic.RateLimitError) {
      return res.status(429).json({
        error: 'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.',
      });
    }
    if (error instanceof Anthropic.APIConnectionError) {
      return res.status(504).json({
        error: 'Koneksi ke layanan AI gagal. Periksa jaringan, lalu coba lagi.',
      });
    }
    if (error instanceof Anthropic.BadRequestError) {
      console.error('Bad request to Anthropic API:', error.message);
      return res.status(400).json({
        error: 'Gambar ditolak layanan AI. Coba format JPG atau PNG.',
      });
    }
    if (error instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${error.status}:`, error.message);
      return res.status(502).json({
        error: 'Layanan AI bermasalah. Coba lagi sebentar lagi.',
      });
    }
    console.error('Unexpected extraction error:', error);
    return res.status(500).json({ error: 'Terjadi kesalahan tak terduga. Coba lagi.' });
  }
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  buildApp()
    .then((app) => {
      app.listen(PORT, () => {
        console.log(`Smart Bill Splitter berjalan di http://localhost:${PORT}`);
        console.log(`Model: ${MODEL} | API key: ${hasCredentials() ? 'terpasang' : 'BELUM diatur'}`);
      });
    })
    .catch((error) => {
      console.error('Server gagal start:', error.message);
      process.exit(1);
    });
}

export { buildApp };
