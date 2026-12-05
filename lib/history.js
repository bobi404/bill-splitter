// Riwayat tagihan per user. Semua akses melewati requireAuth dan berjalan
// dalam transaksi ber-RLS (withUser), sehingga isolasi ditaguhkan dua lapis:
// filter aplikasi di query DAN policy PostgreSQL.
import { Router } from 'express';
import { z } from 'zod/v4';
import * as store from './db.js';
import { requireAuth } from './auth.js';

const SaveSchema = z.object({
  merchant: z.string().trim().max(80).default(''),
  totalAmount: z.number().int().min(0),
  payload: z.object({
    receipt: z.object({
      merchantName: z.string().max(80),
      items: z.array(
        z.object({
          id: z.string(),
          name: z.string().max(120),
          qty: z.number().int(),
          totalPrice: z.number(),
        })
      ),
      tax: z.number(),
      serviceCharge: z.number(),
      otherFees: z.number(),
      discount: z.number(),
      grandTotal: z.number(),
      source: z.string().optional(),
    }),
    participants: z.array(z.object({ id: z.string(), name: z.string().max(40) })),
    assignments: z.record(z.string(), z.array(z.string())),
    mode: z.enum(['byItem', 'equally', 'custom']),
    customAmounts: z.record(z.string(), z.number()),
    paymentInfo: z.string().max(120),
  }),
});

const router = Router();

router.post('/', requireAuth, (req, res) => {
  const parsed = SaveSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'Data sesi tidak lengkap. Coba muat ulang halaman.' });
  }
  const { merchant, totalAmount, payload } = parsed.data;
  return store
    .withUser(req.user.id, (tx) =>
      store.insertHistory(tx, {
        userId: req.user.id,
        merchant,
        totalAmount,
        payload: JSON.stringify(payload),
      })
    )
    .then((entry) => res.status(201).json({ id: entry.id, createdAt: entry.createdAt }))
    .catch(() => res.status(500).json({ error: 'Gagal menyimpan riwayat.' }));
});

router.get('/', requireAuth, (req, res) => {
  return store
    .withUser(req.user.id, (tx) => store.listHistories(tx, req.user.id))
    .then((items) => res.json({ items }))
    .catch(() => res.status(500).json({ error: 'Gagal memuat riwayat.' }));
});

router.get('/:id', requireAuth, (req, res) => {
  return store
    .withUser(req.user.id, (tx) => store.getHistory(tx, req.params.id, req.user.id))
    .then((entry) => {
      if (!entry) {
        return res.status(404).json({ error: 'Riwayat tidak ditemukan.' });
      }
      return res.json(entry);
    })
    .catch(() => res.status(500).json({ error: 'Gagal memuat riwayat.' }));
});

router.delete('/:id', requireAuth, (req, res) => {
  return store
    .withUser(req.user.id, (tx) => store.deleteHistory(tx, req.params.id, req.user.id))
    .then((deleted) => {
      if (!deleted) {
        return res.status(404).json({ error: 'Riwayat tidak ditemukan.' });
      }
      return res.json({ ok: true });
    })
    .catch(() => res.status(500).json({ error: 'Gagal menghapus riwayat.' }));
});

export default router;
