// Riwayat tagihan per user. Semua akses melewati requireAuth dan selalu
// difilter user_id, sehingga user tidak bisa melihat data milik orang lain.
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
  const entry = store.insertHistory({
    userId: req.user.id,
    merchant,
    totalAmount,
    payload: JSON.stringify(payload),
  });
  return res.status(201).json({ id: entry.id, createdAt: entry.createdAt });
});

router.get('/', requireAuth, (req, res) => {
  return res.json({ items: store.listHistories(req.user.id) });
});

router.get('/:id', requireAuth, (req, res) => {
  const entry = store.getHistory(req.params.id, req.user.id);
  if (!entry) {
    return res.status(404).json({ error: 'Riwayat tidak ditemukan.' });
  }
  return res.json(entry);
});

router.delete('/:id', requireAuth, (req, res) => {
  const deleted = store.deleteHistory(req.params.id, req.user.id);
  if (!deleted) {
    return res.status(404).json({ error: 'Riwayat tidak ditemukan.' });
  }
  return res.json({ ok: true });
});

export default router;
