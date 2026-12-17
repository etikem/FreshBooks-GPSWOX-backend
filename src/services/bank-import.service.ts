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
  invoice_number: string | null;
  kind: string | null; // 'bank' | 'office'
  method: string | null; // office: 'cash' | 'swipe'
  months: number | null;
  notified_by: string | null;
  notified_at: string | null;
  notify_result: string | null;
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
      ]) {
        await prisma.$executeRawUnsafe(`ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS ${col}`);
      }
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
    const re = /\b(?:inv(?:oice)?|fact(?:uur|ura)?|factura|faktura|rek(?:ening)?)\.?\s*(?:nr|no|number|#)?\.?\s*[:#\-]?\s*(\d{4,7})\b/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) if (m[1]) out.add(m[1].padStart(6, '0'));
    const bare = /(?:^|[^\d])(0\d{5})(?!\d)/g;
    while ((m = bare.exec(t))) if (m[1]) out.add(m[1]);
  }
  return [...out];
}

/** Invoice number → FreshBooks client id, from the local invoice cache. */
async function clientForInvoiceNumber(nums: string[]): Promise<{ at: string; invoice: string } | null> {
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
    notified_at: d(r.notified_at),
    months: r.months == null ? null : Number(r.months),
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
         (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status, source_file, imported_by, invoice_number)
       VALUES ($1,$2,$3::date,$4::numeric,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (fingerprint) DO NOTHING
       RETURNING *`,
      fingerprint, bank, date, amount.toFixed(2), r.currency ?? null,
      (r.name ?? '').toString().trim() || null, (r.description ?? '').toString().trim() || null,
      (r.reference ?? '').toString().trim() || null, at, status,
      args.fileName ?? null, args.user ?? null, invoiceNo,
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

export async function processRow(fp: string, user?: string, opts: ProcessOpts = {}): Promise<BankRow> {
  await ensureTable();
  const force = opts.force === true;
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
        // Log the payment(s) now so the new date is computed immediately
        // (the FreshBooks webhook for them comes later and is then skipped).
        for (const c of createdInfo) {
          await recordOwnPayment({
            clientId: local.id, freshbooksPaymentId: c.id, invoiceId: c.invoiceId,
            amount: c.amount, currency: c.currency, paidAt: c.paidAt, note: marker,
          });
        }
        const months = Math.round(Number(opts.months ?? row.months ?? 1));
        if (months > 1) {
          await setPrepaidMonths({
            paymentIds: created, clientId: local.id, months, source: row.kind ?? 'bank', user,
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
    ContentVariables: JSON.stringify({ '1': name, '2': row.amount, '3': invoices, '4': expiry }),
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
  note?: string;
}): Promise<BankRow> {
  await ensureTable();
  const amount = toMoney(args.amount);
  if (!amount || amount.lte(0)) throw Object.assign(new Error('Amount must be more than 0'), { status: 400 });
  if (!/^\d{3,10}$/.test(String(args.at))) throw Object.assign(new Error('Bad AT-number'), { status: 400 });
  const method = args.method === 'swipe' ? 'swipe' : 'cash';
  const fp = crypto.createHash('sha256').update(`office|${crypto.randomUUID()}`).digest('hex');
  const months = args.months && args.months > 1 ? Math.min(Math.round(args.months), 36) : null;
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_transactions
       (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status,
        imported_by, kind, method, months, invoice_number)
     VALUES ($1,$2,$3::date,$4::numeric,'XCG',NULL,$5,NULL,$6,'NEW',$7,'office',$8,$9,$10)`,
    fp, `office ${method}`, curacaoToday(), amount.toFixed(2),
    `${method === 'cash' ? 'Cash' : 'Swipe'} payment at the office${args.note ? ` – ${String(args.note).slice(0, 120)}` : ''}`,
    String(args.at), args.user ?? null, method, months, args.invoiceNumber ?? null,
  );
  // An office payment is new by definition: no "possible double" stop.
  return processRow(fp, args.user, { force: true, confirmOld: true, months: months ?? undefined });
}
