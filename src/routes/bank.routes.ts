/**
 * Bank Import API for the storeshine.net admin page (server-to-server).
 * Auth: header "x-api-key" must equal env BANK_API_KEY (disabled if unset).
 */
import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { env } from '../config/env';
import { importRows, processRow, recentRows, notifyRow, officeLookup, officePay, assignAt, startDates, hideRow, unhideRow } from '../services/bank-import.service';

export const bankRouter = Router();

function requireKey(req: Request, res: Response, next: NextFunction): void {
  const want = env.BANK_API_KEY;
  if (!want) {
    res.status(503).json({ error: 'bank import not configured' });
    return;
  }
  const got = String(req.header('x-api-key') ?? '');
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

bankRouter.use(requireKey);

bankRouter.post('/import', async (req, res, next) => {
  try {
    const { bank, fileName, user, rows } = req.body ?? {};
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 3000) {
      res.status(400).json({ error: 'rows must be an array (1-3000)' });
      return;
    }
    res.json({ ...(await importRows({ bank: String(bank ?? 'bank'), fileName, user, rows })), starts: await startDates() });
  } catch (err) {
    next(err);
  }
});

bankRouter.post('/process', async (req, res, next) => {
  try {
    const fp = String(req.body?.fingerprint ?? '');
    if (!/^[a-f0-9]{64}$/.test(fp)) {
      res.status(400).json({ error: 'bad fingerprint' });
      return;
    }
    const months = Number(req.body?.months ?? 0);
    res.json({
      row: await processRow(fp, req.body?.user ? String(req.body.user) : undefined, {
        force: req.body?.force === true,
        confirmOld: req.body?.confirmOld === true,
        months: months > 1 ? months : undefined,
      }),
    });
  } catch (err) {
    sendErr(res, next, err);
  }
});

function sendErr(res: Response, next: NextFunction, err: unknown): void {
  const e = err as { status?: number; code?: string; message?: string; name?: string };
  // FreshBooks (or ABC Track) down / timing out: say so plainly instead of "internal error".
  const m = String(e.message ?? '');
  if (e.name === 'TransientHttpError' || (!e.status && /\b(502|503|504)\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|timeout/i.test(m))) {
    res.status(503).json({
      error: 'FreshBooks is not reachable right now (problem on their side). Nothing was booked. Please try again later.',
      code: 'UPSTREAM_DOWN',
    });
    return;
  }
  if (e.status && e.status >= 400 && e.status < 500 || e.status === 503) {
    res.status(e.status).json({ error: e.message, code: e.code ?? null });
    return;
  }
  next(err);
}

bankRouter.post('/notify', async (req, res, next) => {
  try {
    const fp = String(req.body?.fingerprint ?? '');
    if (!/^[a-f0-9]{64}$/.test(fp)) {
      res.status(400).json({ error: 'bad fingerprint' });
      return;
    }
    res.json({ row: await notifyRow(fp, req.body?.user ? String(req.body.user) : undefined) });
  } catch (err) {
    sendErr(res, next, err);
  }
});

bankRouter.post('/assign', async (req, res, next) => {
  try {
    const fp = String(req.body?.fingerprint ?? '');
    if (!/^[a-f0-9]{64}$/.test(fp)) {
      res.status(400).json({ error: 'bad fingerprint' });
      return;
    }
    res.json({ row: await assignAt(fp, String(req.body?.at ?? ''), req.body?.user ? String(req.body.user) : undefined) });
  } catch (err) {
    sendErr(res, next, err);
  }
});

bankRouter.post('/hide', async (req, res, next) => {
  try {
    const fp = String(req.body?.fingerprint ?? '');
    if (!/^[a-f0-9]{64}$/.test(fp)) {
      res.status(400).json({ error: 'bad fingerprint' });
      return;
    }
    const user = req.body?.user ? String(req.body.user) : undefined;
    res.json({
      row: req.body?.restore === true
        ? await unhideRow(fp, user)
        : await hideRow(fp, String(req.body?.reason ?? ''), user),
    });
  } catch (err) {
    sendErr(res, next, err);
  }
});

bankRouter.post('/office/lookup', async (req, res, next) => {
  try {
    const client = await officeLookup(String(req.body?.q ?? ''));
    if (!client) {
      res.status(404).json({ error: 'No client found' });
      return;
    }
    res.json({ client });
  } catch (err) {
    sendErr(res, next, err);
  }
});

bankRouter.post('/office/pay', async (req, res, next) => {
  try {
    const b = req.body ?? {};
    res.json({
      row: await officePay({
        at: String(b.at ?? ''),
        amount: b.amount,
        method: b.method === 'swipe' ? 'swipe' : 'cash',
        user: b.user ? String(b.user) : undefined,
        invoiceNumber: b.invoiceNumber ? String(b.invoiceNumber) : null,
        months: Number(b.months ?? 0) || undefined,
        advance: b.advance ?? undefined,
        note: b.note ? String(b.note) : undefined,
      }),
    });
  } catch (err) {
    sendErr(res, next, err);
  }
});

bankRouter.get('/recent', async (req, res, next) => {
  try {
    res.json({ rows: await recentRows(Number(req.query.limit ?? 300)), starts: await startDates() });
  } catch (err) {
    next(err);
  }
});
