/**
 * Bank Import API for the storeshine.net admin page (server-to-server).
 * Auth: header "x-api-key" must equal env BANK_API_KEY (disabled if unset).
 */
import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { env } from '../config/env';
import { importRows, processRow, recentRows } from '../services/bank-import.service';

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
    res.json(await importRows({ bank: String(bank ?? 'bank'), fileName, user, rows }));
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
    res.json({ row: await processRow(fp, req.body?.user ? String(req.body.user) : undefined, req.body?.force === true) });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) {
      res.status(404).json({ error: 'unknown transaction' });
      return;
    }
    next(err);
  }
});

bankRouter.get('/recent', async (req, res, next) => {
  try {
    res.json({ rows: await recentRows(Number(req.query.limit ?? 300)) });
  } catch (err) {
    next(err);
  }
});
