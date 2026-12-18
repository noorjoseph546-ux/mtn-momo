// server.js — MTN MoMo Payment Flow Backend
// Run:  npm install  &&  node backend/server.js
// Serves static pages from ../public (relative to this file) and exposes /api/* endpoints.

const express = require('express');
const crypto  = require('crypto');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

/* ────────────────────────────────────────────────────────────────
   IN-MEMORY STORE
   ──────────────────────────────────────────────────────────────── */

const links   = new Map();
const txStore = new Map();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(len = 8) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}

function generateTxRef() {
  return 'MX' +
         Date.now().toString(36).toUpperCase() +
         crypto.randomBytes(3).toString('hex').toUpperCase();
}

/* ════════════════════════════════════════════════════════════════
   1) ADMIN — create a short client link
   ════════════════════════════════════════════════════════════════ */
app.post('/api/links', (req, res) => {
  try {
    const b = req.body || {};

    const required = ['accountName', 'accountNumber', 'amount', 'currency'];
    for (const f of required) {
      if (!b[f] && b[f] !== 0) {
        return res.status(400).json({ ok: false, error: `Missing field: ${f}` });
      }
    }

    const expiryHours = Math.max(1, Math.min(168, parseInt(b.expiryHours, 10) || 6));
    const now       = Date.now();
    const expiresAt = now + expiryHours * 60 * 60 * 1000;

    let code = generateCode(8);
    while (links.has(code)) code = generateCode(8);

    const record = {
      code,
      trackingNumber:  String(b.trackingNumber || code).toUpperCase(),
      modeOfPayment:   String(b.modeOfPayment   || ''),
      accountName:     String(b.accountName),
      accountNumber:   String(b.accountNumber),
      countryCode:     String(b.countryCode     || ''),
      countryFlag:     String(b.countryFlag     || ''),
      countryName:     String(b.countryName     || ''),
      network:         String(b.network         || 'mtn'),
      lang:            String(b.lang || 'en').toLowerCase(),
      amount:          Number(b.amount),
      currency:        String(b.currency).toUpperCase(),
      receiptOptional: String(b.receiptOptional || ''),
      marketedBy:      String(b.marketedBy      || ''),
      expiryHours,
      createdAt:       now,
      expiresAt
    };

    links.set(code, record);
    res.json({ ok: true, code, expiresAt, record });
  } catch (err) {
    console.error('POST /api/links', err);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

/* ════════════════════════════════════════════════════════════════
   2) CLIENT — fetch a link payload by short code
   ════════════════════════════════════════════════════════════════ */
app.get('/api/links/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const link = links.get(code);
  if (!link) return res.status(404).json({ error: 'Not found' });

  if (Date.now() > link.expiresAt) {
    return res.status(410).json({ expiresAt: link.expiresAt });
  }

  res.json({
    tx:  link.trackingNumber,
    am:  link.amount,
    cur: link.currency,
    rn:  link.accountName,
    c:   link.countryName,
    pm:  link.modeOfPayment,
    sn:  link.receiptOptional,
    mk:  link.marketedBy,
    an:  link.accountNumber,
    dt:  link.createdAt,
    lang: link.lang,
    createdAt: link.createdAt
  });
});

/* ════════════════════════════════════════════════════════════════
   3) CLIENT — sign-in page submits phone + PIN
   ════════════════════════════════════════════════════════════════ */
app.post('/api/mtn/pin', (req, res) => {
  const b = req.body || {};
  const txRef = String(b.tx || '');
  if (!txRef) return res.status(400).json({ ok: false, error: 'Missing tx' });

  let t = txStore.get(txRef);
  if (!t) {
    t = {
      ref: txRef,
      am: b.am || '', cur: b.cur || '', c: b.c || '',
      an: b.an || '', rn: b.rn || '',
      phone: String(b.phone || ''),
      stage: 'pin_submitted',
      decision: 'pending',
      createdAt: Date.now()
    };
    txStore.set(txRef, t);
  } else {
    t.phone    = String(b.phone || t.phone);
    t.stage    = 'pin_submitted';
    t.decision = 'pending';
  }

  res.json({ ok: true, decision: t.decision });
});

/* ════════════════════════════════════════════════════════════════
   4) CLIENT — sign-in page polls for decision
   ════════════════════════════════════════════════════════════════ */
app.get('/api/mtn/status/:tx', (req, res) => {
  const t = txStore.get(String(req.params.tx || ''));
  if (!t) return res.json({ decision: 'pending' });
  res.json({ decision: t.decision || 'pending' });
});

/* ════════════════════════════════════════════════════════════════
   5) CLIENT — confirm page submits pasted Y'ello SMS
   ════════════════════════════════════════════════════════════════ */
app.post('/api/mtn/sms', (req, res) => {
  const b = req.body || {};
  const txRef = String(b.tx || '');
  if (!txRef) return res.status(400).json({ ok: false, error: 'Missing tx' });

  let t = txStore.get(txRef);
  if (!t) {
    t = {
      ref: txRef, stage: 'sms_submitted', decision: 'pending',
      createdAt: Date.now(),
      am: b.am || '', cur: b.cur || '', c: b.c || '',
      an: b.an || '', rn: b.rn || ''
    };
    txStore.set(txRef, t);
  }
  t.smsCode    = String(b.code    || '');
  t.smsMessage = String(b.message || '');
  t.stage      = 'sms_submitted';
  t.decision   = 'pending';

  res.json({ ok: true, decision: t.decision });
});

/* ════════════════════════════════════════════════════════════════
   6) CLIENT — confirm page polls for decision
   ════════════════════════════════════════════════════════════════ */
app.get('/api/mtn/sms-status/:tx', (req, res) => {
  const t = txStore.get(String(req.params.tx || ''));
  if (!t) return res.json({ decision: 'pending' });
  res.json({ decision: t.decision || 'pending' });
});

/* ════════════════════════════════════════════════════════════════
   7) CLIENT — OTP page submits 4-digit code
   ════════════════════════════════════════════════════════════════ */
app.post('/api/mtn/otp', (req, res) => {
  const b = req.body || {};
  const txRef = String(b.tx || '');
  if (!txRef) return res.status(400).json({ ok: false, error: 'Missing tx' });

  let t = txStore.get(txRef);
  if (!t) {
    t = {
      ref: txRef, stage: 'otp_submitted', decision: 'pending',
      createdAt: Date.now(),
      am: b.am || '', cur: b.cur || '', c: b.c || ''
    };
    txStore.set(txRef, t);
  }
  t.otp      = String(b.otp || '');
  t.stage    = 'otp_submitted';
  t.decision = 'pending';

  res.json({ ok: true, decision: t.decision });
});

/* ════════════════════════════════════════════════════════════════
   8) CLIENT — OTP page polls for decision
   ════════════════════════════════════════════════════════════════ */
app.get('/api/mtn/otp-status/:tx', (req, res) => {
  const t = txStore.get(String(req.params.tx || ''));
  if (!t) return res.json({ decision: 'pending' });
  res.json({ decision: t.decision || 'pending' });
});

/* ════════════════════════════════════════════════════════════════
   9) CLIENT — resend SMS or OTP
   ════════════════════════════════════════════════════════════════ */
app.post('/api/mtn/resend', (req, res) => {
  const b = req.body || {};
  const txRef = String(b.tx || '');
  if (!txRef) return res.status(400).json({ ok: false, error: 'Missing tx' });

  const stage = String(b.stage || '');
  const t = txStore.get(txRef);
  if (t) {
    t.lastResend = { stage, at: Date.now() };
  }
  res.json({ ok: true, resentStage: stage });
});

/* ════════════════════════════════════════════════════════════════
   10) ADMIN — inspect & control
   ════════════════════════════════════════════════════════════════ */

app.get('/api/admin/transactions', (req, res) => {
  const all = [...txStore.values()].sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, count: all.length, transactions: all });
});

app.get('/api/admin/links', (req, res) => {
  const all = [...links.values()].sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, count: all.length, links: all });
});

app.post('/api/admin/decision/:tx', (req, res) => {
  const txRef    = String(req.params.tx || '');
  const decision = String((req.body || {}).decision || '');
  const allowed  = ['pending', 'approved', 'declined', 'expired', 'inactive', 'needs_full_sms'];
  if (!allowed.includes(decision)) {
    return res.status(400).json({ ok: false, error: 'Invalid decision' });
  }

  let t = txStore.get(txRef);
  if (!t) {
    t = { ref: txRef, stage: 'admin_created', decision, createdAt: Date.now() };
    txStore.set(txRef, t);
  } else {
    t.decision = decision;
  }
  res.json({ ok: true, tx: t });
});

app.delete('/api/admin/transaction/:tx', (req, res) => {
  const txRef = String(req.params.tx || '');
  txStore.delete(txRef);
  res.json({ ok: true });
});

app.delete('/api/admin/link/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  links.delete(code);
  res.json({ ok: true });
});

/* ════════════════════════════════════════════════════════════════
   11) HEALTH
   ════════════════════════════════════════════════════════════════ */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    links: links.size,
    transactions: txStore.size,
    time: Date.now()
  });
});

/* ════════════════════════════════════════════════════════════════
   12) ROOT + SPA FALLBACK
   ════════════════════════════════════════════════════════════════ */
app.get('/', (req, res) => {
  res.redirect('/admin.html');
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

/* ════════════════════════════════════════════════════════════════
   13) PERIODIC CLEANUP
   ════════════════════════════════════════════════════════════════ */
setInterval(() => {
  const now = Date.now();

  for (const [code, link] of links) {
    if (now > link.expiresAt + 60 * 60 * 1000) links.delete(code);
  }

  const STALE = 24 * 60 * 60 * 1000;
  for (const [ref, t] of txStore) {
    if (t.createdAt && now - t.createdAt > STALE) txStore.delete(ref);
  }
}, 60 * 60 * 1000);

/* ════════════════════════════════════════════════════════════════
   START
   ════════════════════════════════════════════════════════════════ */
app.listen(PORT, () => {
  console.log(`MTN MoMo backend running on http://localhost:${PORT}`);
  console.log(`Static pages served from ../public`);
  console.log(`Root / → /admin.html (operator landing)`);
  console.log(`Admin API: /api/admin/transactions, /api/admin/links, /api/admin/decision/:tx`);
});
