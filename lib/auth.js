// Auth: email + password, sesi token acak di cookie httpOnly.
// Token disimpan di tabel sessions sehingga tetap valid setelah restart.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod/v4';
import * as store from './db.js';

const SESSION_COOKIE = 'bs_session';

const SignupSchema = z.object({
  email: z.email(),
  password: z.string().min(8, 'Password minimal 8 karakter.').max(72),
  name: z.string().trim().max(40).optional(),
});

const LoginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

// Rate limit login sederhana per IP (proses tunggal, cukup untuk MVP).
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

function loginBlocked(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt < Date.now()) return false;
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt < Date.now()) {
    loginAttempts.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

function getSessionToken(req) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie(SESSION_COOKIE, { path: '/', sameSite: 'lax', secure: req.secure });
}

export async function requireAuth(req, res, next) {
  const user = await store.getSessionWithUser(getSessionToken(req));
  if (!user) {
    return res.status(401).json({ error: 'Sesi berakhir. Masuk lagi untuk melanjutkan.' });
  }
  req.user = user;
  next();
}

function publicUser(user) {
  return { id: user.id, email: user.email, displayName: user.displayName };
}

const router = Router();

router.post('/signup', async (req, res) => {
  const parsed = SignupSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const { email, password, name } = parsed.data;
  if (await store.findUserByEmail(email)) {
    return res.status(409).json({ error: 'Email sudah terdaftar. Coba masuk saja.' });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const user = await store.createUser({ email, passwordHash, displayName: name || '' });
  const token = await store.createSession(user.id);
  setSessionCookie(req, res, token);
  return res.status(201).json({ user: publicUser(user) });
});

router.post('/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  if (loginBlocked(ip)) {
    return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.' });
  }
  const parsed = LoginSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'Email atau password salah.' });
  }
  const { email, password } = parsed.data;
  const user = await store.findUserByEmail(email);
  const ok = user && (await bcrypt.compare(password, user.passwordHash));
  if (!ok) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: 'Email atau password salah.' });
  }
  clearLoginFailures(ip);
  const token = await store.createSession(user.id);
  setSessionCookie(req, res, token);
  return res.json({ user: publicUser(user) });
});

router.post('/logout', async (req, res) => {
  const token = getSessionToken(req);
  if (token) await store.deleteSession(token);
  clearSessionCookie(req, res);
  return res.json({ ok: true });
});

router.get('/me', async (req, res) => {
  // 200 dengan user null (bukan 401) supaya cek status rutin di frontend
  // tidak menimbulkan error console saat pengguna belum masuk.
  const user = await store.getSessionWithUser(getSessionToken(req));
  return res.json({ user: user ? publicUser(user) : null });
});

export default router;
