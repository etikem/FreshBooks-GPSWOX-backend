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
import { evaluateAndApply, recordOwnPayment } from './webhook.service';
import { setPrepaidMonths } from './prepaid.service';
import axios from 'axios';

export type BankRowIn = {
  date: string; // YYYY-MM-DD
  amount: number | string;
  name?: string;
  description?: string;
  reference?: string;
  currency?: string;
  /** Bank's own transaction id (NOT part of the fingerprint, so old imports still match). */
  txn_id?: string;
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
  status: 'NEW' | 'UNRECOGNIZED' | 'PROCESSING' | 'APPLIED' | 'FAILED' | 'CHECK' | 'ALREADY' | 'RETRACTED';
  result: string | null;
  client_name: string | null;
  abc_expires_at: string | null;
  invoice_number: string | null;
  txn_id: string | null;
  kind: string | null; // 'bank' | 'office'
  method: string | null; // office: 'cash' | 'swipe'
  months: number | null;
  advance_amount: string | null;
  notified_by: string | null;
  notified_at: string | null;
  notify_result: string | null;
  source_file: string | null;
  imported_by: string | null;
  processed_by: string | null;
  imported_at: string;
  processed_at: string | null;
  import_count: number;
  hidden_at: string | null;
  hidden_by: string | null;
  hidden_reason: string | null;
  restored_at: string | null;
  restored_by: string | null;
  fb_done_at: string | null;
  fb_done_by: string | null;
  // Dec 25: payments sent by the customer as a bank receipt (PDF) on WhatsApp.
  source: string | null; // 'receipt' | null
  wa_from: string | null;
  wa_received_at: string | null;
  receipt_id: string | null;
  confirm_state: string | null; // PENDING | AUTO_OK | REVIEW | REVIEW_OK | RETRACTED
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  matched_fp: string | null;
  retracted_by: string | null;
  retracted_at: string | null;
};

const ALREADY_TEXT = 'No outstanding balance in FreshBooks. No booking required.';

let tableReady: Promise<void> | null = null;
export function ensureTable(): Promise<void> {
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
      // Start date per bank ('*' = all banks): lines before it were booked by hand
      // before the Bank Import page existed and can never be processed here.
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS bank_start (bank text PRIMARY KEY, start_date date NOT NULL, set_by text, set_at timestamptz NOT NULL DEFAULT now())`,
      );
      // v2 (Dec 2026): invoice-number recognition, office payments, prepaid
      // months, "Notify client". Additive columns only.
      for (const col of [
        'invoice_number text',
        "kind text NOT NULL DEFAULT 'bank'",
        'method text',
        'months integer',
        'notified_by text',
        'notified_at timestamptz',
        'notify_result text',
        'rechecked_at timestamptz',
        'advance_amount numeric(14,2)',
        'txn_id text',
        // Dec 21: hide a line from the page (display only, never touches the
        // payment or FreshBooks) + "already paid in FreshBooks" info.
        'hidden_at timestamptz',
        'hidden_by text',
        'hidden_reason text',
        'restored_at timestamptz',
        'restored_by text',
        'fb_done_at timestamptz',
        'fb_done_by text',
        // Dec 25: WhatsApp bank receipts (PDF) processed automatically.
        'source text',
        'wa_from text',
        'wa_received_at timestamptz',
        'receipt_id text',
        'confirm_state text',
        'review_note text',
        'reviewed_by text',
        'reviewed_at timestamptz',
        'matched_fp text',
        'retracted_by text',
        'retracted_at timestamptz',
      ]) {
        await prisma.$executeRawUnsafe(`ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS ${col}`);
      }
      // Dec 25: a statement line that confirmed a WhatsApp receipt line points to it.
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS bank_fp_alias (fingerprint text PRIMARY KEY, target text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
      );
      // Audit trail of hide / restore (who, when, why). Never deleted.
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS bank_hide_log (id bigserial PRIMARY KEY, fingerprint text NOT NULL, action text NOT NULL, by_user text, reason text, at timestamptz NOT NULL DEFAULT now())`,
      );

    })().catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

export const norm = (s: unknown) =>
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

/**
 * Invoice number written in the payment description:
 * "invoice 012220", "inv. 12220", "factuur 012220", "fact#012220", "INV-012220"
 * or a bare 6-digit number starting with 0 ("012220"). Only accepted when the
 * invoice really exists (checked by the caller).
 */
export function extractInvoiceNumbers(...texts: Array<string | undefined | null>): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    const re = /\b(?:inv(?:oice)?|fact(?:uur|ura)?|factura|faktura|rek(?:ening)?)\.?\s*(?:nr|no|nummer|number|num|#)?\.?\s*[:#\-]?\s*(\d{4,7})\b(?![\-/]\d)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) if (m[1]) out.add(m[1].padStart(6, '0'));
    const bare = /(?:^|[^\d])(0\d{5})(?!\d)/g;
    while ((m = bare.exec(t))) if (m[1]) out.add(m[1]);
  }
  return [...out];
}

/** Invoice number → FreshBooks client id, from the local invoice cache. */
export async function clientForInvoiceNumber(nums: string[]): Promise<{ at: string; invoice: string } | null> {
  for (const n of nums) {
    const rows = await prisma.$queryRawUnsafe<Array<{ fb: string; num: string }>>(
      `SELECT c."freshbooksClientId" AS fb, i."invoiceNumber" AS num
         FROM invoice_cache i JOIN clients c ON c.id = i."clientId"
        WHERE ltrim(i."invoiceNumber", '0') = ltrim($1, '0')
        LIMIT 2`,
      n,
    );
    // Unique match only (never guess between two clients).
    if (rows.length === 1 && rows[0]) return { at: rows[0].fb, invoice: rows[0].num };
  }
  return null;
}

/** Today's date in Curaçao (UTC-4), YYYY-MM-DD. */
export function curacaoToday(): string {
  return new Date(Date.now() - 4 * 3600000).toISOString().slice(0, 10);
}

export function toMoney(v: number | string): Decimal | null {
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

export function serialize(r: Record<string, unknown>): BankRow {
  const d = (x: unknown) => (x instanceof Date ? x.toISOString() : x == null ? null : String(x));
  return {
    ...(r as unknown as BankRow),
    txn_date: r.txn_date instanceof Date ? r.txn_date.toISOString().slice(0, 10) : String(r.txn_date),
    amount: new Decimal(String(r.amount)).toFixed(2),
    abc_expires_at: d(r.abc_expires_at),
    notified_at: d(r.notified_at),
    hidden_at: d(r.hidden_at),
    restored_at: d(r.restored_at),
    fb_done_at: d(r.fb_done_at),
    wa_received_at: d(r.wa_received_at),
    reviewed_at: d(r.reviewed_at),
    retracted_at: d(r.retracted_at),
    receipt_id: r.receipt_id == null ? null : String(r.receipt_id),
    months: r.months == null ? null : Number(r.months),
    advance_amount: r.advance_amount == null ? null : new Decimal(String(r.advance_amount)).toFixed(2),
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
    let at = extractAtNumber(r.description, r.reference, r.name);
    let invoiceNo: string | null = null;
    const invNums = extractInvoiceNumbers(r.description, r.reference);
    if (invNums.length) {
      const hit = await clientForInvoiceNumber(invNums);
      if (hit && (!at || hit.at === at)) {
        at = hit.at;
        invoiceNo = hit.invoice;
      }
    }
    // Dec 25: this statement line confirms a WhatsApp receipt that was already booked?
    const rc = await matchReceiptLine({
      fingerprint, bank, date, amount, at, txnId: (r.txn_id ?? '').toString().trim().slice(0, 60) || null,
      name: (r.name ?? '').toString(), fileName: args.fileName ?? null,
    });
    if (rc) {
      out.push({ ...rc, already: true });
      continue;
    }
    const status = at ? 'NEW' : 'UNRECOGNIZED';
    if (at) {
      await prisma.$executeRawUnsafe(
        `UPDATE bank_transactions SET status='NEW', at_number=$2, invoice_number=COALESCE($3, invoice_number)
          WHERE fingerprint=$1 AND status='UNRECOGNIZED'`,
        fingerprint,
        at, invoiceNo,
      );
    }

    const inserted = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `INSERT INTO bank_transactions
         (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status, source_file, imported_by, invoice_number, txn_id)
       VALUES ($1,$2,$3::date,$4::numeric,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (fingerprint) DO NOTHING
       RETURNING *`,
      fingerprint, bank, date, amount.toFixed(2), r.currency ?? null,
      (r.name ?? '').toString().trim() || null, (r.description ?? '').toString().trim() || null,
      (r.reference ?? '').toString().trim() || null, at, status,
      args.fileName ?? null, args.user ?? null, invoiceNo,
      (r.txn_id ?? '').toString().trim().slice(0, 60) || null,
    );
    if (inserted.length) {
      out.push({ ...serialize(inserted[0]!), already: false });
    } else {
      const ex = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `UPDATE bank_transactions SET import_count = import_count + 1, txn_id = COALESCE(txn_id, $2)
          WHERE fingerprint = $1 RETURNING *`,
        fingerprint, (r.txn_id ?? '').toString().trim().slice(0, 60) || null,
      );
      if (ex.length) out.push({ ...serialize(ex[0]!), already: true });
    }
  }
  // Dec 25: WhatsApp receipts inside the period of this statement that are
  // still not confirmed by it → "Review required" (2 days for the transfer).
  const dates = args.rows.map((x) => String(x.date ?? '')).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort();
  if (dates.length) {
    const n = await prisma.$executeRawUnsafe(
      `UPDATE bank_transactions
          SET confirm_state='REVIEW',
              review_note=concat_ws(' · ', review_note, $4)
        WHERE source='receipt' AND confirm_state='PENDING' AND status='APPLIED' AND bank=$1
          AND txn_date >= $2::date AND txn_date <= ($3::date - 2)`,
      bank, dates[0], dates[dates.length - 1],
      `Not found in the ${bank.toUpperCase()} statement ${args.fileName ?? ''} (statement ${dates[0]} → ${dates[dates.length - 1]}, uploaded by ${args.user ?? '?'})`,
    );
    if (n) logger.warn({ bank, n }, 'bank.receipts.review-required');
  }
  logger.info({ bank, file: args.fileName, rows: args.rows.length, stored: out.length, skipped }, 'bank.import');
  return { rows: out, skipped };
}

/**
 * A statement line that is the real bank booking of a WhatsApp receipt line
 * (same amount, and same transaction number or same AT-number within a few
 * days) does not become a second line: the receipt line becomes "Processed
 * automatically". Re-importing the same statement later finds it via the alias.
 */
async function matchReceiptLine(a: {
  fingerprint: string; bank: string; date: string; amount: Decimal; at: string | null; txnId: string | null; name: string; fileName: string | null;
}): Promise<BankRow | null> {
  const alias = await prisma.$queryRawUnsafe<Array<{ target: string }>>(
    `SELECT target FROM bank_fp_alias WHERE fingerprint=$1`, a.fingerprint,
  );
  if (alias.length) {
    const t = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `UPDATE bank_transactions SET import_count = import_count + 1 WHERE fingerprint=$1 RETURNING *`, alias[0]!.target,
    );
    return t.length ? serialize(t[0]!) : null;
  }
  const hit = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT * FROM bank_transactions
      WHERE source='receipt' AND confirm_state IN ('PENDING','REVIEW') AND status IN ('APPLIED','FAILED','NEW')
        AND amount=$1::numeric AND (bank=$2 OR bank='other')
        AND ( ($3::text IS NOT NULL AND txn_id=$3)
              OR ($4::text IS NOT NULL AND at_number=$4 AND txn_date BETWEEN ($5::date - 4) AND ($5::date + 1)) )
      ORDER BY (txn_id=$3) DESC NULLS LAST, txn_date LIMIT 1`,
    a.amount.toFixed(2), a.bank, a.txnId, a.at, a.date,
  );
  if (!hit.length) return null;
  const fp = String(hit[0]!.fingerprint);
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_fp_alias (fingerprint, target) VALUES ($1,$2) ON CONFLICT DO NOTHING`, a.fingerprint, fp,
  );
  const u = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions
        SET confirm_state='AUTO_OK', matched_fp=$2, import_count = import_count + 1,
            bank = CASE WHEN bank='other' THEN $3 ELSE bank END, txn_id = COALESCE(txn_id, $4),
            review_note = concat_ws(' · ', review_note, $5)
      WHERE fingerprint=$1 RETURNING *`,
    fp, a.fingerprint, a.bank, a.txnId,
    `Confirmed by bank statement ${a.fileName ?? ''} (${a.date}, ${a.name || 'no name'})`,
  );
  logger.info({ receiptFp: fp, statementFp: a.fingerprint }, 'bank.receipt.confirmed');
  return u.length ? serialize(u[0]!) : null;
}

/**
 * Rows stored as UNRECOGNIZED before invoice-number recognition existed (or
 * before the invoice was in the cache): try again once, cheap (local cache).
 */
async function recheckUnrecognized(): Promise<void> {
  const rows = await prisma.$queryRawUnsafe<Array<{ fingerprint: string; description: string | null; reference: string | null; name: string | null }>>(
    `SELECT fingerprint, description, reference, name FROM bank_transactions
      WHERE status='UNRECOGNIZED' AND rechecked_at IS NULL LIMIT 500`,
  );
  for (const r of rows) {
    let at = extractAtNumber(r.description ?? undefined, r.reference ?? undefined, r.name ?? undefined);
    let inv: string | null = null;
    const nums = extractInvoiceNumbers(r.description, r.reference);
    if (nums.length) {
      const hit = await clientForInvoiceNumber(nums);
      if (hit && (!at || hit.at === at)) { at = hit.at; inv = hit.invoice; }
    }
    if (at) {
      await prisma.$executeRawUnsafe(
        `UPDATE bank_transactions SET status='NEW', at_number=$2, invoice_number=$3, rechecked_at=now()
          WHERE fingerprint=$1 AND status='UNRECOGNIZED'`,
        r.fingerprint, at, inv,
      );
    } else {
      await prisma.$executeRawUnsafe(`UPDATE bank_transactions SET rechecked_at=now() WHERE fingerprint=$1`, r.fingerprint);
    }
  }
}

export async function recentRows(limit = 300): Promise<BankRow[]> {
  await ensureTable();
  await recheckUnrecognized().catch((e) => logger.warn({ err: (e as Error).message }, 'bank.recheck.failed'));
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

export type ProcessOpts = { force?: boolean; confirmOld?: boolean; months?: number };

/** { '*': 'YYYY-MM-DD', mcb: 'YYYY-MM-DD', ... } */
export async function startDates(): Promise<Record<string, string>> {
  await ensureTable();
  const rows = await prisma.$queryRawUnsafe<Array<{ bank: string; d: string }>>(
    `SELECT bank, to_char(start_date,'YYYY-MM-DD') AS d FROM bank_start`,
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.bank] = r.d;
  return out;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2027-01-01" + 6 → "2027-07-01" (day kept, clamped to month end). */
export function addMonthsIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}
const monLabel = (iso: string) => `${MON[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
/** Month an invoice is for: issued on the 1st–19th = that month, on the 20th or later (e.g. the 25th) = next month. */
export function serviceMonth(d: Date | null): string | null {
  if (!d) return null;
  const iso = d.toISOString().slice(0, 10);
  return monLabel(Number(iso.slice(8, 10)) >= 20 ? addMonthsIso(`${iso.slice(0, 8)}01`, 1) : iso);
}

export async function processRow(fp: string, user?: string, opts: ProcessOpts = {}): Promise<BankRow> {
  await ensureTable();
  const force = opts.force === true;
  {
    const cur = await prisma.$queryRawUnsafe<Array<{ before: boolean }>>(
      `SELECT (t.kind <> 'office' AND t.txn_date < COALESCE(
                 (SELECT start_date FROM bank_start s WHERE s.bank = t.bank),
                 (SELECT start_date FROM bank_start s WHERE s.bank = '*'))) AS before
         FROM bank_transactions t WHERE t.fingerprint=$1`,
      fp,
    );
    if (cur[0]?.before) {
      throw Object.assign(new Error('Before the start date: this payment was booked by hand. Nothing done.'), { status: 409, code: 'BEFORE_START' });
    }
  }
  // Payments older than 30 days: only after an explicit confirmation.
  if (!opts.confirmOld) {
    const cur = await prisma.$queryRawUnsafe<Array<{ old: boolean; kind: string }>>(
      `SELECT (txn_date < ($2::date - 30)) AS old, kind FROM bank_transactions WHERE fingerprint=$1`,
      fp, curacaoToday(),
    );
    if (cur[0]?.old && cur[0].kind !== 'office') {
      throw Object.assign(new Error('Payment older than 30 days: confirm first'), { status: 409, code: 'OLD_PAYMENT' });
    }
  }
  const locked = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET status='PROCESSING', processed_by=$2, processed_at=now(),
            months=COALESCE($3, months)
      WHERE fingerprint=$1 AND status IN ('NEW','FAILED') RETURNING *`,
    fp, user ?? null, opts.months && opts.months > 1 ? Math.round(opts.months) : null,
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
  const createdInfo: Array<{ id: string; invoiceId: string | null; amount: string; currency: string; paidAt: Date }> = [];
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

    // 1b. Paying months in advance: the client must have exactly ONE monthly
    // recurring invoice (we move its next date). Checked before booking anything.
    const advMonths = Math.round(Number(opts.months ?? row.months ?? 0));
    const advAmount = row.advance_amount != null ? new Decimal(String(row.advance_amount)) : new Decimal(0);
    let profile: Record<string, unknown> | null = null;
    if (advMonths >= 1 && advAmount.gt(0)) {
      if (advAmount.gt(amount)) return finish(fp, 'FAILED', 'Advance amount is more than the payment. Nothing booked.', { clientName });
      const profs = (await freshbooksService.listInvoiceProfilesForClient(at)).filter((p) => String(p.frequency) === 'm');
      if (profs.length !== 1) {
        return finish(
          fp, 'FAILED',
          `Paying in advance needs exactly 1 monthly recurring invoice in FreshBooks; AT-${at} has ${profs.length}. Nothing booked.`,
          { clientName },
        );
      }
      profile = await freshbooksService.getInvoiceProfile(String(profs[0]!.id ?? profs[0]!.profileid));
      if (!profile || !/^\d{4}-\d{2}-\d{2}$/.test(String(profile.next_issue_date ?? ''))) {
        return finish(fp, 'FAILED', `Could not read the recurring invoice of AT-${at}. Nothing booked.`, { clientName });
      }
    }
    let prepaidInfo: { paymentId: string; months: number; through: string } | null = null;

    // 2. Already booked earlier (e.g. after a timeout)? Look for our marker.
    const payments = await freshbooksService.listPaymentsForClient(at);
    const prior = payments.filter((p) => String(p.raw.note ?? '').includes(marker));
    if (prior.length) {
      created.push(...prior.map((p) => p.id));
      for (const p of prior) {
        createdInfo.push({
          id: p.id, invoiceId: p.invoiceId, amount: (p.amount ?? new Decimal(0)).toFixed(2),
          currency: 'XCG', paidAt: p.paidAt ?? new Date(`${row.txn_date}T12:00:00Z`),
        });
      }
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
      // The invoice the client wrote in the description goes first.
      if (row.invoice_number) {
        const k = invoices.findIndex(
          (i) => String(i.invoiceNumber ?? '').replace(/^0+/, '') === String(row.invoice_number).replace(/^0+/, ''),
        );
        if (k > 0) invoices.unshift(...invoices.splice(k, 1));
      }
      const openPart = profile ? amount.minus(advAmount) : amount;
      if (!invoices.length && openPart.gt(0) && row.kind === 'office' && !profile) {
        return finish(fp, 'FAILED', `No open invoice for AT-${at}. Nothing was booked.`, { clientName });
      }
      if (!invoices.length && openPart.gt(0) && !profile) {
        // Nothing open in FreshBooks. Only "Already processed" when FreshBooks
        // really has THIS payment (same amount, dated within 7 days, booked by
        // hand). Otherwise it is not in FreshBooks at all (e.g. next month paid
        // early): say so and keep it open to book later.
        const txnMs = new Date(`${row.txn_date}T12:00:00Z`).getTime();
        const hit = payments
          .filter((p) => p.amount?.equals(amount) && p.paidAt && Math.abs(p.paidAt.getTime() - txnMs) <= 7 * 86400000)
          .sort((a, b) => Math.abs(a.paidAt!.getTime() - txnMs) - Math.abs(b.paidAt!.getTime() - txnMs))[0];
        if (!hit) {
          return finish(
            fp, 'FAILED',
            `No open invoice for AT-${at}, and this payment is not in FreshBooks either (maybe the next month paid early). Nothing was booked: book it when the new invoice is there, or use "months in advance".`,
            { clientName },
          );
        }
        // "updated" is FreshBooks server time (US Eastern, UTC-5 in winter).
        const u = String(hit.raw.updated ?? '');
        const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(u);
        const doneAt = m ? new Date(`${m[1]}T${m[2]}-05:00`) : hit.paidAt;
        const out = await finish(fp, 'ALREADY', ALREADY_TEXT, { clientName, paymentIds: [hit.id] });
        const upd = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
          `UPDATE bank_transactions SET fb_done_at=$2, fb_done_by=$3 WHERE fingerprint=$1 RETURNING *`,
          fp, doneAt, 'unknown',
        );
        return upd.length ? serialize(upd[0]!) : out;
      }
      let remaining = openPart;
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
          type: row.kind === 'office' ? (row.method === 'swipe' ? 'Credit Card' : 'Cash') : undefined,
          note:
            row.kind === 'office'
              ? `Office ${row.method ?? ''} ${marker} | by ${user ?? '?'}`
              : `Bank import ${marker} | ${row.bank.toUpperCase()} | ${(row.description ?? '').slice(0, 120)}`,
        });
        posting = false;
        created.push(id);
        createdInfo.push({
          id, invoiceId: inv.id, amount: pay.toFixed(2), currency: inv.currency || 'XCG',
          paidAt: new Date(`${row.txn_date}T12:00:00Z`),
        });
        const sm = serviceMonth(inv.issuedDate);
        booked.push(`${pay.toFixed(2)} on invoice ${inv.invoiceNumber ?? inv.id}${sm ? ` [${sm}]` : ''}`);
        remaining = remaining.minus(pay);
      }
      // 3b. Months in advance: 1 invoice for N months (same lines as the
      // recurring invoice × N), paid in full, recurring next date moved N months.
      let advText = '';
      if (profile) {
        const next = String(profile.next_issue_date);
        const through = addMonthsIso(next, advMonths - 1);
        const newNext = addMonthsIso(next, advMonths);
        const monthly = new Decimal(String((profile.amount as { amount?: string } | undefined)?.amount ?? '0'));
        const factor = monthly.gt(0) ? advAmount.div(monthly.times(advMonths)) : new Decimal(1);
        const cur = String(profile.currency_code ?? 'XCG');
        const lines = ((profile.lines ?? []) as Array<Record<string, unknown>>).map((l) => {
          const unit = new Decimal(String((l.unit_cost as { amount?: string } | undefined)?.amount ?? '0'));
          return {
            type: 0,
            name: l.name ?? 'GPS Monthly Fee',
            description: `${l.description ? `${String(l.description)} – ` : ''}${advMonths} month${advMonths > 1 ? 's' : ''} paid in advance (${monLabel(next)} – ${monLabel(through)})`,
            qty: new Decimal(String(l.qty ?? '1')).times(advMonths).toString(),
            unit_cost: { amount: factor.minus(1).abs().lt(0.0001) ? unit.toFixed(2) : unit.times(factor).toDecimalPlaces(2).toFixed(2), code: cur },
            taxName1: l.taxName1 ?? null, taxAmount1: l.taxAmount1 ?? null,
            taxName2: l.taxName2 ?? null, taxAmount2: l.taxAmount2 ?? null,
          };
        });
        if (!lines.length) throw new Error('recurring invoice has no lines');
        posting = true;
        const inv = await freshbooksService.createInvoice({
          customerId: at, date: curacaoToday(), currencyCode: cur,
          poNumber: String(profile.po_number ?? `CLIENT ID: AT-${at}`), lines,
        });
        const total = inv.total && inv.total.gt(0) ? inv.total : advAmount;
        const pid = await freshbooksService.createPayment({
          invoiceId: inv.id, amount: total.toFixed(2), currencyCode: cur, date: row.txn_date,
          type: row.kind === 'office' ? (row.method === 'swipe' ? 'Credit Card' : 'Cash') : undefined,
          note: `${row.kind === 'office' ? 'Office' : 'Bank import'} ${marker} | ${advMonths} months in advance | by ${user ?? '?'}`,
        });
        posting = false;
        created.push(pid);
        createdInfo.push({ id: pid, invoiceId: inv.id, amount: total.toFixed(2), currency: cur, paidAt: new Date(`${row.txn_date}T12:00:00Z`) });
        prepaidInfo = { paymentId: pid, months: advMonths, through };
        // Dec 28: the customer gets the PAID invoice by email (his receipt) instead of a new invoice later.
        let mailed = '';
        try {
          const mail = String((fbClient as Record<string, unknown>).email ?? '').trim();
          if (mail) {
            await freshbooksService.emailInvoice(inv.id, [mail]);
            mailed = ` · PAID invoice emailed to ${mail}`;
          } else mailed = ' · no email address in FreshBooks: PAID invoice not emailed';
        } catch (e) {
          mailed = ` · ⚠ PAID invoice not emailed (${(e as Error).message})`;
        }
        advText = ` · ${advMonths} months in advance: invoice ${inv.number ?? inv.id} (${total.toFixed(2)}, ${monLabel(next)} – ${monLabel(through)})${mailed}`;
        if (total.minus(advAmount).abs().gt(0.009)) advText += ` [invoice total differs from ${advAmount.toFixed(2)} by rounding]`;
        let moved: string | null = null;
        try {
          moved = await freshbooksService.setProfileNextDate(String(profile.id ?? profile.profileid), newNext);
        } catch (e) {
          logger.warn({ err: (e as Error).message, at }, 'bank.advance.profile-move-failed');
        }
        advText += moved === newNext
          ? ` · next monthly invoice moved to ${newNext}`
          : ` · ⚠ next monthly invoice NOT moved: set it by hand in FreshBooks to ${newNext}`;
      }
      bookedText = `${booked.length ? `Booked ${booked.join(' + ')}` : 'Open invoices: nothing'}${advText}`;
      if (remaining.gt(0)) bookedText += ` · ${remaining.toFixed(2)} NOT booked (no more open invoices)`;
    }

    // 4. Extend ABC Track through the normal engine and read the new date.
    let abc: Date | null = null;
    let abcNote = '';
    const local = await prisma.client.findFirst({ where: { freshbooksClientId: at } });
    if (local) {
      try {
        // Log the payment(s) now so the new date is computed immediately
        // (the FreshBooks webhook for them comes later and is then skipped).
        for (const c of createdInfo) {
          await recordOwnPayment({
            clientId: local.id, freshbooksPaymentId: c.id, invoiceId: c.invoiceId,
            amount: c.amount, currency: c.currency, paidAt: c.paidAt, note: marker,
          });
        }
        if (prepaidInfo) {
          await setPrepaidMonths({
            paymentIds: [prepaidInfo.paymentId], clientId: local.id, months: prepaidInfo.months,
            source: row.kind ?? 'bank', user, throughDate: prepaidInfo.through,
          });
        }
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

// ─── "Notify client" (WhatsApp, only when the employee presses the button) ──

/** Phone number from FreshBooks → E.164 (+5999…). Curaçao local 7 digits. */
export function toE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  d = d.replace(/\D/g, '');
  if (/^\d{7}$/.test(d)) d = `5999${d}`; // Curaçao local
  if (!/^\d{10,15}$/.test(d)) return null;
  return `+${d}`;
}

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
function niceDate(d: Date): string {
  // ABC Track expiry is 08:00 UTC = 04:00 Curaçao, same calendar day.
  const c = new Date(d.getTime() - 4 * 3600000);
  return `${c.getUTCDate()} ${MONTHS[c.getUTCMonth()]} ${c.getUTCFullYear()}`;
}

// WhatsApp templates with the message in Papiamentu first, then English (8 variables).
const BILINGUAL_TEMPLATES = new Set(['HXb9afb704b6dbc319d2b3280ac2032af7']);
function dmyDate(d: Date): string {
  const c = new Date(d.getTime() - 4 * 3600000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(c.getUTCDate())}-${p(c.getUTCMonth() + 1)}-${c.getUTCFullYear()}`;
}

export async function notifyRow(fp: string, user?: string): Promise<BankRow> {
  await ensureTable();
  const cur = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT * FROM bank_transactions WHERE fingerprint=$1`, fp,
  );
  if (!cur.length) throw Object.assign(new Error('Unknown transaction'), { status: 404 });
  const row = serialize(cur[0]!);
  if (row.status !== 'APPLIED') throw Object.assign(new Error('Only processed payments can be notified'), { status: 409 });
  if (row.notified_at) return row; // never twice

  const sid = process.env.TWILIO_ACCOUNT_SID ?? '';
  const token = process.env.TWILIO_AUTH_TOKEN ?? '';
  const from = (process.env.TWILIO_WHATSAPP_FROM ?? '').replace(/^whatsapp:/, '');
  const template = process.env.PAYMENT_NOTICE_TEMPLATE_SID ?? '';
  if (!sid || !token || !from || !template) {
    throw Object.assign(new Error('WhatsApp message not configured yet'), { status: 503 });
  }

  const local = await prisma.client.findFirst({ where: { freshbooksClientId: String(row.at_number) } });
  const phone = toE164(local?.mobilePhone) ?? toE164(local?.businessPhone) ?? toE164(local?.homePhone);
  if (!phone) {
    const r = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `UPDATE bank_transactions SET notify_result=$2 WHERE fingerprint=$1 RETURNING *`,
      fp, 'No mobile number in FreshBooks for this client',
    );
    return serialize(r[0]!);
  }
  // Claim it first so two clicks can't send twice.
  const claim = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET notified_at=now(), notified_by=$2, notify_result='sending'
      WHERE fingerprint=$1 AND notified_at IS NULL RETURNING *`,
    fp, user ?? null,
  );
  if (!claim.length) return row;

  const name = (row.client_name || local?.name || [local?.firstName, local?.lastName].filter(Boolean).join(' ') || 'client')
    .replace(/[\r\n\t]+/g, ' ').slice(0, 60);
  const invoices = row.invoice_number
    ? row.invoice_number
    : (String(row.result ?? '').match(/invoice (\S+)/g) ?? []).map((x) => x.replace('invoice ', '')).join(', ') || '-';
  const expiry = row.abc_expires_at ? niceDate(new Date(row.abc_expires_at)) : null;
  if (!expiry) {
    const r = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `UPDATE bank_transactions SET notified_at=NULL, notified_by=NULL, notify_result=$2 WHERE fingerprint=$1 RETURNING *`,
      fp, 'No ABC Track expiry date (unlimited or not extended) – not sent',
    );
    return serialize(r[0]!);
  }
  const form = new URLSearchParams({
    From: `whatsapp:${from}`,
    To: `whatsapp:${phone}`,
    ContentSid: template,
    ContentVariables: JSON.stringify(
      BILINGUAL_TEMPLATES.has(template) || process.env.PAYMENT_NOTICE_VARS === '8'
        // Papiamentu (1-4, date as DD-MM-YYYY) + English (5-8)
        ? { '1': name, '2': row.amount, '3': invoices, '4': dmyDate(new Date(row.abc_expires_at!)),
            '5': name, '6': row.amount, '7': invoices, '8': expiry }
        : { '1': name, '2': row.amount, '3': invoices, '4': expiry },
    ),
  });
  let result: string;
  let ok = false;
  try {
    const res = await axios.post(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      form.toString(),
      { auth: { username: sid, password: token }, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 },
    );
    ok = true;
    result = `Sent to ${phone} (${String(res.data?.sid ?? '')})`;
  } catch (err) {
    const e = err as { response?: { data?: { message?: string } }; message: string };
    result = `Not sent: ${e.response?.data?.message ?? e.message}`;
  }
  logger.info({ fp, phone, ok, result }, 'bank.notify');
  const r = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    ok
      ? `UPDATE bank_transactions SET notify_result=$2 WHERE fingerprint=$1 RETURNING *`
      : `UPDATE bank_transactions SET notified_at=NULL, notified_by=NULL, notify_result=$2 WHERE fingerprint=$1 RETURNING *`,
    fp, result,
  );
  return serialize(r[0]!);
}

// ─── Office payments (cash / swipe at the counter) ─────────────────────────

export type OfficeClient = {
  at: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  abcExpiresAt: string | null;
  isUnlimited: boolean;
  monthlyFee: string | null;
  openInvoices: Array<{ number: string | null; id: string; balance: string; date: string | null }>;
  openTotal: string;
  recurring: { count: number; amount: string | null; next: string | null };
};

/** AT-number, invoice number or ABC Track login e-mail → client + open invoices. */
export async function officeLookup(q: string): Promise<OfficeClient | null> {
  const text = String(q ?? '').trim();
  if (!text) return null;
  let at: string | null = null;
  if (text.includes('@')) {
    const rows = await prisma.$queryRawUnsafe<Array<{ fb: string }>>(
      `SELECT "freshbooksClientId" AS fb FROM clients WHERE lower(email) = lower($1) LIMIT 2`, text,
    );
    if (rows.length === 1 && rows[0]) at = rows[0].fb;
    if (!at) {
      const fb = await freshbooksService.findClientByEmail(text).catch(() => null);
      const id = fb && fb.total === 1 && fb.client ? (fb.client.id ?? fb.client.userid) : null;
      if (id !== undefined && id !== null) at = String(id);
    }
  } else {
    at = extractAtNumber(text) ?? (/^\d{5,8}$/.test(text) && !text.startsWith('0') ? text : null);
    if (!at) {
      const nums = extractInvoiceNumbers(text, /^\d{4,7}$/.test(text) ? `invoice ${text}` : text);
      const hit = await clientForInvoiceNumber(nums);
      if (hit) at = hit.at;
      else if (nums[0]) {
        const fbInv = await freshbooksService.findInvoiceByNumber(nums[0]).catch(() => null);
        if (fbInv?.customerId) at = fbInv.customerId;
      }
    }
  }
  if (!at) return null;
  const fbClient = await freshbooksService.getClient(at);
  if (!fbClient) return null;
  const f = fbClient as Record<string, unknown>;
  const local = await prisma.client.findFirst({ where: { freshbooksClientId: at } });
  const invoices = await freshbooksService.listInvoicesForClient(at);
  const open = invoices
    .filter((i) => i.balance.gt(0) && !['draft', 'deleted'].includes(String(i.status).toLowerCase()))
    .sort((a, b) => (a.issuedDate?.getTime() ?? 0) - (b.issuedDate?.getTime() ?? 0));
  // Monthly fee = his most frequent invoice amount over the last 14 months.
  const since = Date.now() - 425 * 86400000;
  const freq = new Map<string, number>();
  for (const i of invoices) {
    if (!i.issuedDate || i.issuedDate.getTime() < since || i.amount.lte(0)) continue;
    const k = i.amount.toFixed(2);
    freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  const fee = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const profs = (await freshbooksService.listInvoiceProfilesForClient(at).catch(() => [])).filter(
    (p) => String(p.frequency) === 'm',
  );
  const prof = profs.length === 1 ? profs[0]! : null;
  const name =
    [f.organization, [f.fname, f.lname].filter(Boolean).join(' ')]
      .map((x) => (x ? String(x).trim() : ''))
      .find((x) => x) || null;
  return {
    at,
    name,
    email: (f.email as string) ?? local?.email ?? null,
    phone:
      toE164(local?.mobilePhone) ?? toE164(local?.businessPhone) ?? toE164(local?.homePhone) ??
      toE164((f.mob_phone as string) ?? null) ?? toE164((f.bus_phone as string) ?? null) ?? toE164((f.home_phone as string) ?? null),
    abcExpiresAt: local?.accessExpiresAt ? local.accessExpiresAt.toISOString() : null,
    isUnlimited: !!local?.isUnlimited,
    monthlyFee: fee,
    openInvoices: open.map((i) => ({
      number: i.invoiceNumber, id: i.id, balance: i.balance.toFixed(2),
      date: i.issuedDate ? i.issuedDate.toISOString().slice(0, 10) : null,
    })),
    openTotal: open.reduce((t, i) => t.plus(i.balance), new Decimal(0)).toFixed(2),
    recurring: {
      count: profs.length,
      amount: prof ? String((prof.amount as { amount?: string } | undefined)?.amount ?? '') || null : null,
      next: prof ? String(prof.next_issue_date ?? '') || null : null,
    },
  };
}

/** Record an office payment as a row in the same list, then process it. */
export async function officePay(args: {
  at: string;
  amount: number | string;
  method: 'cash' | 'swipe';
  user?: string;
  invoiceNumber?: string | null;
  months?: number;
  advance?: number | string;
  note?: string;
}): Promise<BankRow> {
  await ensureTable();
  const amount = toMoney(args.amount);
  const advance = args.advance != null && args.advance !== '' ? toMoney(args.advance) : null;
  if (!amount || amount.lte(0)) throw Object.assign(new Error('Amount must be more than 0'), { status: 400 });
  if (!/^\d{3,10}$/.test(String(args.at))) throw Object.assign(new Error('Bad AT-number'), { status: 400 });
  const method = args.method === 'swipe' ? 'swipe' : 'cash';
  const fp = crypto.createHash('sha256').update(`office|${crypto.randomUUID()}`).digest('hex');
  const months = args.months && args.months >= 1 && advance && advance.gt(0) ? Math.min(Math.round(args.months), 36) : null;
  if (advance && amount && advance.gt(amount)) throw Object.assign(new Error('Advance is more than the amount'), { status: 400 });
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_transactions
       (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status,
        imported_by, kind, method, months, invoice_number, advance_amount)
     VALUES ($1,$2,$3::date,$4::numeric,'XCG',NULL,$5,NULL,$6,'NEW',$7,'office',$8,$9,$10,$11::numeric)`,
    fp, `office ${method}`, curacaoToday(), amount.toFixed(2),
    `${method === 'cash' ? 'Cash' : 'Swipe'} payment at the office${args.note ? ` – ${String(args.note).slice(0, 120)}` : ''}`,
    String(args.at), args.user ?? null, method, months, args.invoiceNumber ?? null,
    months && advance ? advance.toFixed(2) : null,
  );
  // An office payment is new by definition: no "possible double" stop.
  return processRow(fp, args.user, { force: true, confirmOld: true, months: months ?? undefined });
}

// ─── Manually add the AT-number to an unrecognized payment ────────────────

export async function assignAt(fp: string, atIn: string, user?: string): Promise<BankRow> {
  await ensureTable();
  const at = String(extractAtNumber(atIn) ?? atIn).replace(/\D/g, '').replace(/^0+/, '');
  if (!/^\d{3,10}$/.test(at)) throw Object.assign(new Error('Type a valid AT-number (e.g. AT-1216805)'), { status: 400 });
  const cur = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT * FROM bank_transactions WHERE fingerprint=$1`, fp,
  );
  if (!cur.length) throw Object.assign(new Error('Unknown transaction'), { status: 404 });
  const row = serialize(cur[0]!);
  if (!['UNRECOGNIZED', 'NEW', 'FAILED'].includes(row.status)) {
    throw Object.assign(new Error('This payment is already processed'), { status: 409 });
  }
  // The client must really exist in FreshBooks.
  const fbClient = await freshbooksService.getClient(at);
  if (!fbClient) throw Object.assign(new Error(`No FreshBooks client with AT-${at}`), { status: 404 });
  const f = fbClient as Record<string, unknown>;
  const clientName =
    [f.organization, [f.fname, f.lname].filter(Boolean).join(' ')]
      .map((x) => (x ? String(x).trim() : ''))
      .find((x) => x) || null;
  const upd = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions
        SET at_number=$2, status='NEW', client_name=$3,
            result=$4
      WHERE fingerprint=$1 AND status IN ('UNRECOGNIZED','NEW','FAILED') RETURNING *`,
    fp, at, clientName, `AT-number added by hand by ${user ?? '?'}`,
  );
  if (!upd.length) throw Object.assign(new Error('This payment is already processed'), { status: 409 });
  logger.info({ fp, at, user }, 'bank.assign-at');
  return serialize(upd[0]!);
}

/** Hide a line from the Bank page (display only). Keeps an audit trail. */
export async function hideRow(fp: string, reasonIn: string, user?: string): Promise<BankRow> {
  await ensureTable();
  const reason = String(reasonIn ?? '').trim().slice(0, 500);
  if (reason.length < 3) throw Object.assign(new Error('Please write the reason'), { status: 400 });
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET hidden_at=now(), hidden_by=$2, hidden_reason=$3
      WHERE fingerprint=$1 AND hidden_at IS NULL AND status <> 'PROCESSING' RETURNING *`,
    fp, user ?? null, reason,
  );
  if (!rows.length) throw Object.assign(new Error('Transaction not found or already hidden'), { status: 409 });
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_hide_log (fingerprint, action, by_user, reason) VALUES ($1,'HIDE',$2,$3)`, fp, user ?? null, reason,
  );
  return serialize(rows[0]!);
}

/** Show a hidden line again. Keeps an audit trail. */
export async function unhideRow(fp: string, user?: string): Promise<BankRow> {
  await ensureTable();
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET hidden_at=NULL, restored_at=now(), restored_by=$2
      WHERE fingerprint=$1 AND hidden_at IS NOT NULL RETURNING *`,
    fp, user ?? null,
  );
  if (!rows.length) throw Object.assign(new Error('Transaction not found or not hidden'), { status: 409 });
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_hide_log (fingerprint, action, by_user, reason) VALUES ($1,'RESTORE',$2,NULL)`, fp, user ?? null,
  );
  return serialize(rows[0]!);
}
