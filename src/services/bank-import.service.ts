/**
 * Bank Import (Dec 2026) – used by the storeshine.net admin "Bank Import" page.
 *
 * 1. import(): the page sends the rows it read from a bank statement
 *    (Excel/CSV). Every row gets a fingerprint (bank + date + amount + name +
 *    description + reference + occurrence-in-file). Rows are stored once:
 *    uploading the same statement again (any file name) returns the stored
 *    rows with their current status, so nothing can be booked twice.
 * 2. process(): books ONE row in FreshBooks on the client's oldest open
 *    invoice(s) (client = the AT-number = FreshBooks client id), then runs the
 *    normal access engine so ABC Track is extended, and returns the new
 *    ABC Track expiry date.
 *
 * Double-booking protection:
 *   - status flip NEW/FAILED -> PROCESSING is a single atomic UPDATE;
 *   - every FreshBooks payment carries a marker "BI-<fingerprint>" in its note
 *     and we look for that marker before creating anything;
 *   - payment creation is never auto-retried (see http.ts noTransientRetry).
 *
 * Table is created on first use (CREATE TABLE IF NOT EXISTS) so no Prisma
 * migration is needed. Purely additive: nothing else reads this table.
 */
import crypto from 'crypto';
import Decimal from 'decimal.js';
import { prisma } from '../db/prisma';
import { logger } from '../utils/logger';
import { freshbooksService } from './freshbooks.service';
import { evaluateAndApply } from './webhook.service';

export type BankRowIn = {
  date: string; // YYYY-MM-DD
  amount: number | string;
  name?: string;
  description?: string;
  reference?: string;
  currency?: string;
};

export type BankRow = {
  fingerprint: string;
  bank: string;
  txn_date: string;
  amount: string;
  currency: string | null;
  name: string | null;
  description: string | null;
  reference: string | null;
  at_number: string | null;
  status: 'NEW' | 'UNRECOGNIZED' | 'PROCESSING' | 'APPLIED' | 'FAILED' | 'CHECK';
  result: string | null;
  client_name: string | null;
  abc_expires_at: string | null;
  source_file: string | null;
  imported_by: string | null;
  processed_by: string | null;
  imported_at: string;
  processed_at: string | null;
  import_count: number;
};

let tableReady: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS bank_transactions (
          fingerprint     text PRIMARY KEY,
          bank            text NOT NULL,
          txn_date        date NOT NULL,
          amount          numeric(14,2) NOT NULL,
          currency        text,
          name            text,
          description     text,
          reference       text,
          at_number       text,
          status          text NOT NULL,
          result          text,
          client_name     text,
          fb_payment_ids  text,
          abc_expires_at  timestamptz,
          source_file     text,
          imported_by     text,
          processed_by    text,
          imported_at     timestamptz NOT NULL DEFAULT now(),
          processed_at    timestamptz,
          import_count    integer NOT NULL DEFAULT 1
        )`);
      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS bank_transactions_imported_at_idx ON bank_transactions (imported_at DESC)`,
      );
    })().catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

const norm = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** AT-12345 / AT 12345 / at-0012345 / AT:12345 → "12345" */
export function extractAtNumber(...texts: Array<string | undefined>): string | null {
  for (const t of texts) {
    if (!t) continue;
    const m = /\bAT[\s\-_.:#/]*0*(\d{5,8})\b/i.exec(t);
    if (m && m[1]) return m[1];
  }
  return null;
}

function toMoney(v: number | string): Decimal | null {
  if (typeof v === 'number') return Number.isFinite(v) ? new Decimal(v).toDecimalPlaces(2) : null;
  let s = String(v ?? '').trim().replace(/[^\d,.\-]/g, '');
  if (!s) return null;
  // "1.234,56" (EU) vs "1,234.56" (US) vs "53,00"
  if (s.includes(',') && s.includes('.')) {
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (s.includes(',')) {
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  try {
    return new Decimal(s).toDecimalPlaces(2);
  } catch {
    return null;
  }
}

function serialize(r: Record<string, unknown>): BankRow {
  const d = (x: unknown) => (x instanceof Date ? x.toISOString() : x == null ? null : String(x));
  return {
    ...(r as unknown as BankRow),
    txn_date: r.txn_date instanceof Date ? r.txn_date.toISOString().slice(0, 10) : String(r.txn_date),
    amount: new Decimal(String(r.amount)).toFixed(2),
    abc_expires_at: d(r.abc_expires_at),
    imported_at: d(r.imported_at) as string,
    processed_at: d(r.processed_at),
    import_count: Number(r.import_count ?? 1),
  };
}

export async function importRows(args: {
  bank: string;
  fileName?: string;
  user?: string;
  rows: BankRowIn[];
}): Promise<{ rows: Array<BankRow & { already: boolean }>; skipped: number }> {
  await ensureTable();
  const bank = norm(args.bank) || 'bank';
  const seen = new Map<string, number>();
  const out: Array<BankRow & { already: boolean }> = [];
  let skipped = 0;

  for (const r of args.rows) {
    const amount = toMoney(r.amount);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.date ?? '')) ? String(r.date) : null;
    if (!amount || amount.lte(0) || !date) {
      skipped += 1; // only incoming (positive) payments with a valid date
      continue;
    }
    const base = [bank, date, amount.toFixed(2), norm(r.name), norm(r.description), norm(r.reference)].join('|');
    const occ = (seen.get(base) ?? 0) + 1; // identical lines in the same file stay separate
    seen.set(base, occ);
    const fingerprint = crypto.createHash('sha256').update(`${base}|#${occ}`).digest('hex');
    const at = extractAtNumber(r.description, r.reference, r.name);
    const status = at ? 'NEW' : 'UNRECOGNIZED';

    const inserted = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `INSERT INTO bank_transactions
         (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status, source_file, imported_by)
       VALUES ($1,$2,$3::date,$4::numeric,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (fingerprint) DO NOTHING
       RETURNING *`,
      fingerprint, bank, date, amount.toFixed(2), r.currency ?? null,
      (r.name ?? '').toString().trim() || null, (r.description ?? '').toString().trim() || null,
      (r.reference ?? '').toString().trim() || null, at, status,
      args.fileName ?? null, args.user ?? null,
    );
    if (inserted.length) {
      out.push({ ...serialize(inserted[0]!), already: false });
    } else {
      const ex = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `UPDATE bank_transactions SET import_count = import_count + 1 WHERE fingerprint = $1 RETURNING *`,
        fingerprint,
      );
      if (ex.length) out.push({ ...serialize(ex[0]!), already: true });
    }
  }
  logger.info({ bank, file: args.fileName, rows: args.rows.length, stored: out.length, skipped }, 'bank.import');
  return { rows: out, skipped };
}

export async function recentRows(limit = 300): Promise<BankRow[]> {
  await ensureTable();
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT * FROM bank_transactions ORDER BY imported_at DESC, txn_date DESC LIMIT $1`,
    Math.min(Math.max(limit, 1), 2000),
  );
  return rows.map(serialize);
}

async function finish(fp: string, status: BankRow['status'], result: string, extra: {
  clientName?: string | null; paymentIds?: string[]; abc?: Date | null;
} = {}): Promise<BankRow> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions
        SET status=$2, result=$3, client_name=COALESCE($4, client_name),
            fb_payment_ids=COALESCE($5, fb_payment_ids), abc_expires_at=COALESCE($6, abc_expires_at),
            processed_at=now()
      WHERE fingerprint=$1 RETURNING *`,
    fp, status, result, extra.clientName ?? null,
    extra.paymentIds && extra.paymentIds.length ? extra.paymentIds.join(',') : null,
    extra.abc ?? null,
  );
  return serialize(rows[0]!);
}

export async function processRow(fp: string, user?: string, force = false): Promise<BankRow> {
  await ensureTable();
  const locked = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET status='PROCESSING', processed_by=$2, processed_at=now()
      WHERE fingerprint=$1 AND status IN ('NEW','FAILED') RETURNING *`,
    fp, user ?? null,
  );
  if (!locked.length) {
    const cur = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT * FROM bank_transactions WHERE fingerprint=$1`, fp,
    );
    if (!cur.length) throw Object.assign(new Error('Unknown transaction'), { status: 404 });
    return serialize(cur[0]!); // already APPLIED / PROCESSING / UNRECOGNIZED / CHECK
  }
  const row = serialize(locked[0]!);
  const at = row.at_number as string;
  const amount = new Decimal(row.amount);
  const marker = `BI-${fp.slice(0, 12)}`;
  const created: string[] = [];
  let posting = false;
  let bookedText: string | null = null;

  try {
    // 1. FreshBooks client must exist.
    const fbClient = await freshbooksService.getClient(at);
    if (!fbClient) {
      return finish(fp, 'FAILED', `AT-${at}: no FreshBooks client with this number`);
    }
    const clientName =
      [fbClient.organization, [fbClient.fname, fbClient.lname].filter(Boolean).join(' ')]
        .map((x) => (x ? String(x).trim() : ''))
        .find((x) => x) || null;

    // 2. Already booked earlier (e.g. after a timeout)? Look for our marker.
    const payments = await freshbooksService.listPaymentsForClient(at);
    const prior = payments.filter((p) => String(p.raw.note ?? '').includes(marker));
    if (prior.length) {
      created.push(...prior.map((p) => p.id));
    } else {
      // 2b. Same amount already booked around this date (e.g. entered by hand
      // before the Bank Import page existed)? Stop and ask, unless forced.
      if (!force) {
        const txn = new Date(`${row.txn_date}T12:00:00Z`).getTime();
        const twin = payments.find(
          (p) =>
            p.amount && p.amount.equals(amount) && p.paidAt &&
            Math.abs(p.paidAt.getTime() - txn) <= 7 * 86400000,
        );
        if (twin) {
          return finish(
            fp,
            'FAILED',
            `POSSIBLE DOUBLE: FreshBooks already has a payment of ${amount.toFixed(2)} on ${twin.paidAt!.toISOString().slice(0, 10)} for AT-${at}. Nothing booked. Use "Book anyway" only if this is really a new payment.`,
            { clientName },
          );
        }
      }
      // 3. Oldest open invoices first.
      const invoices = (await freshbooksService.listInvoicesForClient(at))
        .filter((i) => i.balance.gt(0) && !['draft', 'deleted'].includes(String(i.status).toLowerCase()))
        .sort((a, b) => (a.issuedDate?.getTime() ?? 0) - (b.issuedDate?.getTime() ?? 0));
      if (!invoices.length) {
        return finish(fp, 'FAILED', `No open invoice for AT-${at}. Nothing was booked.`, { clientName });
      }
      let remaining = amount;
      const booked: string[] = [];
      for (const inv of invoices) {
        if (remaining.lte(0)) break;
        const pay = Decimal.min(remaining, inv.balance);
        posting = true;
        const id = await freshbooksService.createPayment({
          invoiceId: inv.id,
          amount: pay.toFixed(2),
          currencyCode: inv.currency || undefined,
          date: row.txn_date,
          note: `Bank import ${marker} | ${row.bank.toUpperCase()} | ${(row.description ?? '').slice(0, 120)}`,
        });
        posting = false;
        created.push(id);
        booked.push(`${pay.toFixed(2)} on invoice ${inv.invoiceNumber ?? inv.id}`);
        remaining = remaining.minus(pay);
      }
      bookedText = `Booked ${booked.join(' + ')}`;
      if (remaining.gt(0)) bookedText += ` · ${remaining.toFixed(2)} NOT booked (no more open invoices)`;
    }

    // 4. Extend ABC Track through the normal engine and read the new date.
    let abc: Date | null = null;
    let abcNote = '';
    const local = await prisma.client.findFirst({ where: { freshbooksClientId: at } });
    if (local) {
      try {
        await evaluateAndApply({ clientId: local.id, trigger: 'MANUAL' });
        const after = await prisma.client.findUnique({ where: { id: local.id } });
        abc = after?.accessExpiresAt ?? null;
        abcNote = abc ? '' : after?.isUnlimited ? ' · ABC Track: unlimited' : ' · ABC Track: not extended (check client)';
      } catch (err) {
        abcNote = ` · ABC Track update failed: ${(err as Error).message}`;
      }
    } else {
      abcNote = ' · ABC Track: client not linked yet (will update via FreshBooks webhook)';
    }
    const text = bookedText ?? `Already booked in FreshBooks (payment ${created.join(', ')})`;
    return finish(fp, 'APPLIED', text + abcNote, { clientName, paymentIds: created, abc });
  } catch (err) {
    const msg = (err as Error).message || 'error';
    logger.error({ fp, at, err: msg, created }, 'bank.process.failed');
    // If any payment may exist (created, or a POST that timed out), never allow
    // a blind retry: CHECK = look in FreshBooks first.
    const maybeBooked = created.length > 0 || posting;
    return finish(
      fp,
      maybeBooked ? 'CHECK' : 'FAILED',
      maybeBooked
        ? `Problem after/while booking (${msg}). Check FreshBooks for AT-${at} before doing anything.`
        : `Failed: ${msg}`,
      { paymentIds: created },
    );
  }
}
