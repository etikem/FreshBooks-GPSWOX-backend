/**
 * WhatsApp bank receipts (Dec 2026).
 *
 * A customer sends the PDF (or photo) of a bank transfer. We read it with the
 * AI, run the checks the owner defined, book it in FreshBooks through the
 * normal Bank page engine (processRow) and return the reply for the customer.
 * The line stays "Pending confirmation" until the real bank statement is
 * uploaded on the Bank page (see matchReceiptLine / reviewSweep in
 * bank-import.service.ts). Nothing here sends WhatsApp messages itself: the
 * caller (Bank page test upload now, the WhatsApp robot later) does that.
 */
import crypto from 'crypto';
import Decimal from 'decimal.js';
import axios from 'axios';
import Anthropic from '@anthropic-ai/sdk';
import { prisma } from '../db/prisma';
import { logger } from '../utils/logger';
import { freshbooksService } from './freshbooks.service';
import { evaluateAndApply, refreshLastPaymentAt } from './webhook.service';
import { request as abctrackRequest } from './abctrack-session';
import { abctrackService } from './abctrack.service';
import {
  BankRow,
  clientForInvoiceNumber,
  ensureTable,
  extractAtNumber,
  extractInvoiceNumbers,
  norm,
  officeLookup,
  processRow,
  serialize,
  toMoney,
} from './bank-import.service';

let ready: Promise<void> | null = null;
function ensureReceiptTables(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await ensureTable();
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS bank_receipts (
          id          bigserial PRIMARY KEY,
          file_name   text,
          mime        text,
          data        bytea NOT NULL,
          sha256      text,
          extracted   jsonb,
          wa_from     text,
          received_at timestamptz,
          outcome     text,
          reply       text,
          at_number   text,
          fingerprint text,
          created_by  text,
          created_at  timestamptz NOT NULL DEFAULT now()
        )`);
      // Dec 28 one-off: a re-sent receipt (AT-1920331) was marked 'Processed automatically' by mistake.
      await prisma.$executeRawUnsafe(
        `UPDATE bank_transactions SET confirm_state='PENDING'
          WHERE source='receipt' AND confirm_state='AUTO_OK' AND matched_fp IS NULL AND txn_id='98D0-58F0-024D-4BB9'`,
      );
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

export type Extracted = {
  is_payment_receipt: boolean;
  amount: number | null;
  currency: string | null;
  date: string | null;
  transaction_id: string | null;
  payer_name: string | null;
  payer_account: string | null;
  beneficiary_name: string | null;
  beneficiary_account: string | null;
  beneficiary_bank: string | null;
  sender_bank: string | null;
  description: string | null;
};

const nul = (t: string) => ({ anyOf: [{ type: t }, { type: 'null' }] });
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'is_payment_receipt', 'amount', 'currency', 'date', 'transaction_id', 'payer_name', 'payer_account',
    'beneficiary_name', 'beneficiary_account', 'beneficiary_bank', 'sender_bank', 'description',
  ],
  properties: {
    is_payment_receipt: { type: 'boolean' },
    amount: nul('number'),
    currency: nul('string'),
    date: nul('string'),
    transaction_id: nul('string'),
    payer_name: nul('string'),
    payer_account: nul('string'),
    beneficiary_name: nul('string'),
    beneficiary_account: nul('string'),
    beneficiary_bank: nul('string'),
    sender_bank: nul('string'),
    description: nul('string'),
  },
};

const PROMPT = `This file was sent by a customer of StoreShine B.V. (ABC Track GPS, Curaçao) as proof of a bank transfer.
Read it and fill in the fields. Rules:
- is_payment_receipt: true only if this is a confirmation/receipt of a money transfer or payment made at a bank.
- amount: the amount transferred, as a number with a dot for decimals (e.g. 53.00). currency: e.g. XCG, ANG, USD, AWG.
- date: the date the transfer was made (Payment Date / Transaction Date), as YYYY-MM-DD. Curaçao bank receipts write dates
  as day/month/year (DD/MM/YY): "12/10/26" = 2026-10-12. Ignore "Generated at" / print timestamps (those can be month/day).
- transaction_id: the bank's transaction / reference / confirmation number of this transfer, exactly as printed
  (on MCB "Cyber Receipts" this is the "Cyber Receipt Reference").
- payer_name / payer_account: who paid (from account). beneficiary_name / beneficiary_account / beneficiary_bank: who received it.
- sender_bank: the bank that made the transfer (e.g. MCB, Banco di Caribe, RBC, Girobank, Orco Bank, Maduro & Curiel's).
- description: the payment description / remark / omschrijving / "Beneficiary Comments" the payer typed, exactly as printed.
- On MCB receipts the receiver's name is in "Beneficiary's First Name"; the payer is the "Debit Account" (often no name).
- beneficiary_bank: if only a Swift code is printed, give the bank name (BDCCCWCU = Banco di Caribe, MCBKCWCU = MCB,
  RBTTCWCU = RBC, GIROCWCU = Girobank, ORCOCWCU = Orco Bank). "Transfers to MCB Accounts" means the receiver is at MCB.
Use null for anything that is not on the document. Never guess.`;

/** Read a receipt (PDF or image) with the AI. */
export async function readReceipt(dataB64: string, mime: string): Promise<Extracted> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw Object.assign(new Error('AI key not configured (ANTHROPIC_API_KEY)'), { status: 503 });
  const client = new Anthropic({ apiKey, timeout: 90_000, maxRetries: 2 });
  const isPdf = /pdf/i.test(mime);
  const media = (/png/i.test(mime) ? 'image/png' : /webp/i.test(mime) ? 'image/webp' : 'image/jpeg') as
    'image/png' | 'image/webp' | 'image/jpeg';
  const file: Anthropic.Messages.ContentBlockParam = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: dataB64 } }
    : { type: 'image', source: { type: 'base64', media_type: media, data: dataB64 } };
  const res = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 2000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: [file, { type: 'text', text: PROMPT }] }],
  });
  if (res.stop_reason === 'refusal') throw new Error('The AI could not read this file');
  const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  return JSON.parse(text) as Extracted;
}

/** Receiving bank on the receipt → the bank key used by the Bank page imports. */
export function bankKey(s: string | null | undefined): string {
  const b = norm(s);
  if (!b) return 'other';
  if (/\bmcb\b|maduro/.test(b)) return 'mcb';
  if (/caribe|\bbdc\b|bdccc/.test(b)) return 'banco di caribe';
  if (/\brbc\b|royal bank/.test(b)) return 'rbc';
  if (/giro/.test(b)) return 'girobank';
  if (/orco/.test(b)) return 'orco';
  return 'other';
}

/** "Store Shine B.V." / "STORESHINE BV" / "StoreShine" → paid to us. */
function paidToUs(ex: Extracted): boolean {
  const extra = (process.env.STORESHINE_ACCOUNTS ?? '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean);
  const acc = String(ex.beneficiary_account ?? '').replace(/\D/g, '');
  if (acc && extra.some((a) => acc.endsWith(a) || a.endsWith(acc))) return true;
  // An account number is printed but it is not one of ours: not paid to us, whatever the name says.
  if (extra.length && acc.length >= 6) return false;
  if (!ex.beneficiary_name) return true; // many receipts don't print it: the statement check catches the rest
  return /store\s*shine|abc\s*track/i.test(ex.beneficiary_name);
}

function similarName(a: string | null | undefined, b: string | null | undefined): boolean {
  const words = (s: string) =>
    norm(s).replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !['the', 'and', 'van', 'der', 'den'].includes(w));
  const wa = words(a ?? '');
  const wb = new Set(words(b ?? ''));
  if (!wa.length || !wb.size) return true; // nothing to compare
  return wa.some((w) => wb.has(w));
}

const dmy = (d: Date | string | null | undefined): string => {
  if (!d) return '';
  const x = typeof d === 'string' ? new Date(d) : d;
  const c = new Date(x.getTime() - 4 * 3600000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(c.getUTCDate())}-${p(c.getUTCMonth() + 1)}-${c.getUTCFullYear()}`;
};

/** Date for the customer: "10 January 2027 8:00AM" (Curaçao date; accounts close at 8:00 AM). */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function longDate(d: Date | string | null | undefined): string {
  if (!d) return '';
  const x = typeof d === 'string' ? new Date(d) : d;
  const c = new Date(x.getTime() - 4 * 3600000);
  return `${c.getUTCDate()} ${MONTHS[c.getUTCMonth()]} ${c.getUTCFullYear()} 8:00AM`;
}

/** Customer replies. One place, so the wording can be changed easily. */
export const REPLIES = {
  fraud: 'Payment cannot be processed. Please contact us.',
  unreadable:
    'Thank you. We could not read this file as a bank payment receipt. Please send the PDF receipt of your bank transfer, or contact us.',
  notToUs: 'Payment could not be processed. Please contact us.',
  noAt:
    'Thank you for your payment, however your payment cannot be processed automatically because no AT-number or invoice number was found in your description.\n\n' +
    'Please send your AT-number or invoice number so we can process it.\n\nFor next time, please add your AT-number or invoice number in the description.',
  mismatch: 'Payment not processed, please contact us.',
  already: (exp: string) => `Payment already processed.\nABC Track expiration date: ${exp}`,
  processed: (exp: string) => `Payment received and processed.\nYour new due date for ABC Track is: ${exp}`,
  partial: (total: string, paid: string, rest: string) =>
    `Payment processed, but a balance of XCG ${rest} is still pending.\n\nTotal outstanding was: XCG ${total}\nPaid: XCG ${paid}\nRemaining: XCG ${rest}\n\n` +
    'Please pay the rest and send the payment PDF again to process it. Remember to add your AT-number or invoice number.',
  contact: 'Could not process, please contact us.',
  atNotFound: (at: string) => `We could not find ${at}. Please check the AT-number and send it again.`,
  dueDate: (exp: string) => `Your ABC Track due date is ${exp}`,
};

/**
 * The texts the owner wrote on storeshine.net → WhatsApp Robot Texts (Papiamentu + English),
 * cached 60 s. If that page can't be reached, the English texts above are used.
 */
let textCache: { at: number; texts: Record<string, string> } | null = null;
export async function T(key: keyof typeof REPLIES, vars: Record<string, string> = {}): Promise<string> {
  if (!textCache || Date.now() - textCache.at > 60_000) {
    try {
      const r = await fraudApi({ action: 'texts' });
      const texts = (r?.texts ?? null) as Record<string, string> | null;
      if (texts && typeof texts === 'object') textCache = { at: Date.now(), texts };
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'receipt.texts.unavailable');
    }
  }
  let t = textCache?.texts?.[key];
  if (!t || !t.trim()) {
    const d = REPLIES[key];
    t = typeof d === 'function'
      ? (d as (...a: string[]) => string)(...(key === 'partial' ? [vars.total ?? '', vars.paid ?? '', vars.rest ?? ''] : key === 'atNotFound' ? [vars.at ?? ''] : [vars.date ?? '']))
      : d;
  }
  // {greeting} / {greeting_en}: by the time in Curaçao (UTC-4).
  const h = new Date(Date.now() - 4 * 3600000).getUTCHours();
  const all: Record<string, string> = {
    greeting: h < 12 ? 'Bondia' : h < 18 ? 'Bontardi' : 'Bonochi',
    greeting_en: h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening',
    ...vars,
  };
  if (all.date && all.date !== '-') all.date = `*${all.date}*`; // WhatsApp bold
  if (all.at) all.at = `*${all.at}*`;
  return t.replace(/\{(date|total|paid|rest|greeting|greeting_en|at)\}/g, (_m, k: string) => all[k] ?? '');
}

// ─── Fraud list (lives on storeshine.net, MySQL) ─────────────────────────────

async function fraudApi(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const url = process.env.FRAUD_API_URL;
  const key = process.env.FRAUD_API_KEY;
  if (!url || !key) throw Object.assign(new Error('Fraud list not configured (FRAUD_API_URL)'), { status: 503 });
  const r = await axios.post(url, body, {
    headers: { 'X-AI-Key': key, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (StoreShine automation)' },
    timeout: 20000,
  });
  return (r.data ?? null) as Record<string, unknown> | null;
}
export async function fraudCheck(wa: string | null, at: string | null): Promise<boolean> {
  const r = await fraudApi({ action: 'check', whatsapp: wa ?? '', at: at ? `AT-${at}` : '' });
  return r?.hit === true;
}
async function fraudSuspect(wa: string | null, at: string | null, name: string | null, reason: string, fp: string | null): Promise<void> {
  await fraudApi({
    action: 'add', status: 'suspected', source: 'receipt', by: 'WhatsApp robot',
    whatsapp: wa ?? '', at: at ? `AT-${at}` : '', name: name ?? '', reason, fingerprint: fp,
  }).catch((e) => logger.error({ err: (e as Error).message }, 'receipt.fraud-add.failed'));
}

// ─── No AT-number on the receipt: find the customer another way ──────────────

/** Car plates in a description: "G 85-18", "R26-15", "AB-123-45", "G-85-18". */
export function extractPlates(text: string | null | undefined): string[] {
  const out = new Set<string>();
  const re = /\b([A-Z]{1,3})[\s\-.]?(\d{1,3})[\s\-.](\d{2,3})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text ?? '')))) {
    if (/^AT$/i.test(m[1]!)) continue;
    out.add(`${m[1]!.toUpperCase()} ${m[2]}-${m[3]}`);
  }
  return [...out];
}
const plateKey = (p: string) => p.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** ABC Track object with this plate → the customer's email → AT-number. */
async function atsForPlate(plate: string): Promise<string[]> {
  try {
    const r = await abctrackRequest<{ data?: { data?: { data?: Array<Record<string, unknown>> } } }>({
      method: 'GET', url: '/ui/payload/table/admin/object/object', params: { page: 1, per_page: 20, search: plate },
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });
    const rows = r.data?.data?.data?.data ?? [];
    const emails = new Set<string>();
    for (const o of rows) {
      if (Number(o.active ?? 1) !== 1 || Number(o.deleted ?? 0) === 1) continue;
      if (plateKey(String(o.plate_number || o.name || '')).indexOf(plateKey(plate)) === -1) continue;
      for (const e of String(o.users_list ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
        if (!/@storeshine\.(net|com)$/.test(e)) emails.add(e); // staff accounts are on every car
      }
    }
    if (!emails.size) return [];
    const cl = await prisma.client.findMany({ where: { email: { in: [...emails], mode: 'insensitive' } }, select: { freshbooksClientId: true } });
    return [...new Set(cl.map((c) => c.freshbooksClientId))];
  } catch (e) {
    logger.warn({ err: (e as Error).message, plate }, 'receipt.plate-lookup.failed');
    return [];
  }
}

/** WhatsApp number → client with that phone number in FreshBooks (last 7 digits). */
async function atsForPhone(wa: string | null): Promise<string[]> {
  const d = String(wa ?? '').replace(/\D/g, '');
  if (d.length < 7) return [];
  const last7 = d.slice(-7);
  const rows = await prisma.$queryRawUnsafe<Array<{ fb: string }>>(
    `SELECT "freshbooksClientId" AS fb FROM clients
      WHERE right(regexp_replace(coalesce("mobilePhone",''),'\\D','','g'),7) = $1
         OR right(regexp_replace(coalesce("businessPhone",''),'\\D','','g'),7) = $1
         OR right(regexp_replace(coalesce("homePhone",''),'\\D','','g'),7) = $1`,
    last7,
  );
  return [...new Set(rows.map((r) => r.fb))];
}

/**
 * Only accept a customer found this way when it is clear: one candidate (by
 * phone and/or plate) that has an open invoice; with more candidates, the one
 * whose open invoice is exactly this amount. Otherwise we ask for the AT-number.
 */
export async function guessAt(ex: Extracted, wa: string | null, amount: Decimal): Promise<{ at: string; how: string } | null> {
  const found = new Map<string, string[]>();
  const add = (ats: string[], how: string) => ats.forEach((a) => found.set(a, [...(found.get(a) ?? []), how]));
  add(await atsForPhone(wa), 'WhatsApp number');
  for (const p of extractPlates(`${ex.description ?? ''} ${ex.payer_name ?? ''}`).slice(0, 3)) add(await atsForPlate(p), `car plate ${p}`);
  if (!found.size) return null;
  const withOpen: Array<{ at: string; exact: boolean }> = [];
  for (const at of found.keys()) {
    try {
      const inv = (await freshbooksService.listInvoicesForClient(at)).filter(
        (i) => i.balance.gt(0) && !['draft', 'deleted'].includes(String(i.status).toLowerCase()),
      );
      if (inv.length) withOpen.push({ at, exact: inv.some((i) => i.balance.equals(amount)) });
    } catch {
      /* skip */
    }
  }
  const pick = withOpen.length === 1 ? withOpen[0] : withOpen.filter((x) => x.exact).length === 1 ? withOpen.find((x) => x.exact) : undefined;
  if (!pick) return null;
  return { at: pick.at, how: found.get(pick.at)!.join(' + ') };
}

// ─── Main entry ─────────────────────────────────────────────────────────────

export type ReceiptResult = {
  outcome:
    | 'FRAUD_LIST' | 'UNREADABLE' | 'NOT_TO_US' | 'NO_AT' | 'MISMATCH' | 'ALREADY'
    | 'PROCESSED' | 'PARTIAL' | 'FAILED';
  reply: string;
  receiptId: string;
  extracted: Extracted | null;
  at: string | null;
  row: BankRow | null;
  detail?: string;
};

/** ABC Track's own expiry ("10-01-2027 08:00:00 AM" = DD-MM-YYYY) → "10 January 2027 8:00AM". */
export function abcDisplayDate(s: string | null | undefined): string | null {
  const v = String(s ?? '').trim();
  if (/^unlimited$/i.test(v)) return 'Unlimited';
  const m = /^(\d{2})-(\d{2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?/i.exec(v);
  if (!m) return null;
  return `${Number(m[1])} ${MONTHS[Number(m[2]) - 1]} ${m[3]} ${Number(m[4])}:${m[5]}${(m[6] ?? '').toUpperCase()}`;
}

/** The date the customer really has: read from ABC Track, else our copy. */
async function expiryFor(at: string, row?: BankRow | null): Promise<string> {
  // Just booked: the new date the engine set (the ABC Track lookup can be cached from before the update).
  if (row?.abc_expires_at && row.status === 'APPLIED') return longDate(row.abc_expires_at);
  const c = await prisma.client.findFirst({ where: { freshbooksClientId: at } });
  if (c?.email) {
    try {
      const u = await abctrackService.findUserByEmail(c.email);
      const d = abcDisplayDate(u?.subscription_expiration);
      if (d) return d;
    } catch (e) {
      logger.warn({ err: (e as Error).message, at }, 'receipt.abc-expiry.failed');
    }
  }
  if (row?.abc_expires_at) return longDate(row.abc_expires_at);
  if (c?.isUnlimited) return 'Unlimited';
  return c?.accessExpiresAt ? longDate(c.accessExpiresAt) : '-';
}

async function saveOutcome(id: string, r: Omit<ReceiptResult, 'receiptId'>): Promise<ReceiptResult> {
  await prisma.$executeRawUnsafe(
    `UPDATE bank_receipts SET outcome=$2, reply=$3, at_number=COALESCE($4, at_number), fingerprint=COALESCE($5, fingerprint),
            extracted=COALESCE($6::jsonb, extracted) WHERE id=$1::bigint`,
    id, r.outcome, r.reply, r.at, r.row?.fingerprint ?? null, r.extracted ? JSON.stringify(r.extracted) : null,
  );
  logger.info({ receipt: id, outcome: r.outcome, at: r.at, fp: r.row?.fingerprint }, 'receipt.done');
  return { ...r, receiptId: id };
}

async function setLineReceiptInfo(fp: string, a: { waFrom: string | null; receivedAt: Date; receiptId: string }): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE bank_transactions SET wa_from=COALESCE(wa_from,$2), wa_received_at=COALESCE(wa_received_at,$3), receipt_id=COALESCE(receipt_id,$4)
      WHERE fingerprint=$1`,
    fp, a.waFrom, a.receivedAt, a.receiptId,
  );
}

/** After a successful booking: still something open in FreshBooks? */
async function openBalance(at: string): Promise<Decimal> {
  try {
    const inv = await freshbooksService.listInvoicesForClient(at);
    return inv
      .filter((i) => i.balance.gt(0) && !['draft', 'deleted'].includes(String(i.status).toLowerCase()))
      .reduce((s, i) => s.plus(i.balance), new Decimal(0));
  } catch {
    return new Decimal(0);
  }
}

async function bookedReply(at: string, row: BankRow, paid: Decimal): Promise<{ outcome: 'PROCESSED' | 'PARTIAL'; reply: string }> {
  const rest = await openBalance(at);
  if (rest.gt(0)) {
    return { outcome: 'PARTIAL', reply: await T('partial', { total: paid.plus(rest).toFixed(2), paid: paid.toFixed(2), rest: rest.toFixed(2) }) };
  }
  const date = await expiryFor(at, row);
  // Booked, but the customer's ABC Track account is not linked (no date): the office checks it.
  if (date === '-') return { outcome: 'PROCESSED', reply: await T('contact') };
  return { outcome: 'PROCESSED', reply: await T('processed', { date }) };
}

export async function processReceipt(args: {
  data?: string; // base64
  mime?: string;
  fileName?: string;
  waFrom?: string | null;
  receivedAt?: string | null;
  user?: string;
  at?: string | null; // AT-number given later by the customer
  receiptId?: string | null; // to continue a receipt that had no AT-number
}): Promise<ReceiptResult> {
  await ensureReceiptTables();
  const user = args.user ?? 'WhatsApp robot';
  const waFrom = args.waFrom ? String(args.waFrom).replace(/\D/g, '') || null : null;
  const receivedAt = args.receivedAt && !Number.isNaN(Date.parse(args.receivedAt)) ? new Date(args.receivedAt) : new Date();

  // 1. Store the file (or load the one sent earlier).
  let id: string;
  let ex: Extracted | null = null;
  let data = args.data ?? '';
  let mime = args.mime ?? 'application/pdf';
  if (args.receiptId) {
    const r = await prisma.$queryRawUnsafe<Array<{ id: bigint; data: Buffer; mime: string; extracted: Extracted | null }>>(
      `SELECT id, data, mime, extracted FROM bank_receipts WHERE id=$1::bigint`, String(args.receiptId),
    );
    if (!r.length) throw Object.assign(new Error('Unknown receipt'), { status: 404 });
    id = String(r[0]!.id);
    ex = r[0]!.extracted;
    data = Buffer.from(r[0]!.data).toString('base64');
    mime = r[0]!.mime || mime;
  } else {
    const buf = Buffer.from(data, 'base64');
    if (buf.length < 100 || buf.length > 12 * 1024 * 1024) throw Object.assign(new Error('File missing or too big'), { status: 400 });
    const ins = await prisma.$queryRawUnsafe<Array<{ id: bigint }>>(
      `INSERT INTO bank_receipts (file_name, mime, data, sha256, wa_from, received_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      args.fileName ?? null, mime, buf, crypto.createHash('sha256').update(buf).digest('hex'), waFrom, receivedAt, user,
    );
    id = String(ins[0]!.id);
  }
  const base = { receiptId: id, extracted: ex, at: null as string | null, row: null as BankRow | null };

  // 2. Fraud list: the WhatsApp number first (before spending anything on it).
  if (waFrom && (await fraudCheck(waFrom, null))) {
    return saveOutcome(id, { ...base, outcome: 'FRAUD_LIST', reply: await T('fraud'), detail: 'WhatsApp number is on the fraud list' });
  }

  // 3. Read the file.
  if (!ex) {
    try {
      ex = await readReceipt(data, mime);
    } catch (e) {
      logger.error({ err: (e as Error).message, receipt: id }, 'receipt.read.failed');
      if ((e as { status?: number }).status === 503) throw e;
      return saveOutcome(id, { ...base, outcome: 'UNREADABLE', reply: await T('unreadable'), detail: (e as Error).message });
    }
  }
  base.extracted = ex;
  const amount = ex.amount != null ? toMoney(ex.amount) : null;
  const date = ex.date && /^\d{4}-\d{2}-\d{2}$/.test(ex.date) ? ex.date : null;
  if (!ex.is_payment_receipt || !amount || amount.lte(0) || !date) {
    return saveOutcome(id, { ...base, outcome: 'UNREADABLE', reply: await T('unreadable'), detail: 'Not a readable bank receipt (amount/date missing)' });
  }
  if (!paidToUs(ex)) {
    return saveOutcome(id, { ...base, outcome: 'NOT_TO_US', reply: await T('notToUs'), detail: `Paid to "${ex.beneficiary_name}", not to StoreShine` });
  }

  // 4. AT-number: given by the customer, or in the description / invoice number.
  let at = args.at ? (String(args.at).match(/(\d{4,8})/)?.[1] ?? null) : null;
  if (at) at = at.replace(/^0+/, '') || at;
  let invoiceNo: string | null = null;
  if (!at) at = extractAtNumber(ex.description ?? undefined, ex.payer_name ?? undefined);
  const nums = extractInvoiceNumbers(ex.description, args.at ?? null);
  if (nums.length) {
    const hit = await clientForInvoiceNumber(nums);
    if (hit && (!at || hit.at === at)) {
      at = hit.at;
      invoiceNo = hit.invoice;
    }
  }
  base.at = at;
  if (at && (await fraudCheck(waFrom, at))) {
    return saveOutcome(id, { ...base, outcome: 'FRAUD_LIST', reply: await T('fraud'), detail: `AT-${at} is on the fraud list` });
  }
  // No AT-number: try the WhatsApp number and a car plate in the description.
  let foundBy: string | null = null;
  if (!at) {
    const g = await guessAt(ex, waFrom, amount).catch(() => null);
    if (g) {
      at = g.at;
      foundBy = g.how;
      base.at = at;
      if (await fraudCheck(waFrom, at)) {
        return saveOutcome(id, { ...base, outcome: 'FRAUD_LIST', reply: await T('fraud'), detail: `AT-${at} is on the fraud list` });
      }
    }
  }
  if (!at) return saveOutcome(id, { ...base, outcome: 'NO_AT', reply: await T('noAt') });

  // 5. Is this transaction already on the Bank page?
  const txn = (ex.transaction_id ?? '').trim().slice(0, 60) || null;
  const found = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT * FROM bank_transactions
      WHERE ($1::text IS NOT NULL AND txn_id = $1)
         OR (amount = $2::numeric AND at_number = $3 AND txn_date BETWEEN ($4::date - 3) AND ($4::date + 3)
             AND status <> 'RETRACTED')
      ORDER BY (txn_id = $1) DESC NULLS LAST, imported_at LIMIT 1`,
    txn, amount.toFixed(2), at, date,
  );
  if (found.length) {
    const row = serialize(found[0]!);
    base.row = row;
    const sameTxn = !!txn && row.txn_id === txn;
    const match =
      new Decimal(row.amount).equals(amount) &&
      (!row.at_number || row.at_number === at) &&
      similarName(row.name, ex.payer_name) &&
      (!sameTxn || Math.abs(Date.parse(row.txn_date) - Date.parse(date)) <= 4 * 86400000);
    if (!match) {
      const why = `Receipt does not match bank line ${row.txn_date} ${row.amount} ${row.name ?? ''} (receipt: ${date} ${amount.toFixed(2)} ${ex.payer_name ?? ''}, AT-${at})`;
      await fraudSuspect(waFrom, at, ex.payer_name, why, row.fingerprint);
      return saveOutcome(id, { ...base, outcome: 'MISMATCH', reply: await T('mismatch'), detail: why });
    }
    if (row.status === 'APPLIED' || row.status === 'ALREADY') {
      return saveOutcome(id, { ...base, outcome: 'ALREADY', reply: await T('already', { date: await expiryFor(at, row) }) });
    }
    if (row.status === 'RETRACTED') {
      return saveOutcome(id, { ...base, outcome: 'FAILED', reply: await T('contact'), detail: 'This payment was retracted before' });
    }
    if (['NEW', 'FAILED', 'UNRECOGNIZED'].includes(row.status)) {
      // On the statement already but not booked yet: book it now = confirmed by the bank.
      await prisma.$executeRawUnsafe(
        `UPDATE bank_transactions SET at_number=COALESCE(at_number,$2), invoice_number=COALESCE(invoice_number,$3),
                status=CASE WHEN status='UNRECOGNIZED' THEN 'NEW' ELSE status END,
                confirm_state = CASE WHEN source='receipt' THEN confirm_state ELSE 'AUTO_OK' END, -- a re-sent receipt is not a bank confirmation
                source='receipt'
          WHERE fingerprint=$1`,
        row.fingerprint, at, invoiceNo,
      );
      await setLineReceiptInfo(row.fingerprint, { waFrom, receivedAt, receiptId: id });
      if (foundBy) await noteFoundBy(row.fingerprint, foundBy);
      return finishBooking(id, base, row.fingerprint, at, amount, user);
    }
    return saveOutcome(id, { ...base, outcome: 'FAILED', reply: await T('contact'), detail: `Bank line is ${row.status}` });
  }

  // 6. New payment: add it to the Bank page as "Pending confirmation" and book it.
  const fp = crypto.createHash('sha256').update(`receipt|${txn ?? ''}|${date}|${amount.toFixed(2)}|${at}|${id}`).digest('hex');
  await prisma.$executeRawUnsafe(
    `INSERT INTO bank_transactions
       (fingerprint, bank, txn_date, amount, currency, name, description, reference, at_number, status, source_file, imported_by,
        invoice_number, txn_id, source, wa_from, wa_received_at, receipt_id, confirm_state)
     VALUES ($1,$2,$3::date,$4::numeric,$5,$6,$7,NULL,$8,'NEW',$9,$10,$11,$12,'receipt',$13,$14,$15,'PENDING')
     ON CONFLICT (fingerprint) DO NOTHING`,
    fp, bankKey(ex.beneficiary_bank), date, amount.toFixed(2), ex.currency ?? null, ex.payer_name ?? null,
    ex.description ?? null, at, args.fileName ?? 'WhatsApp receipt', user, invoiceNo, txn, waFrom, receivedAt, id,
  );
  if (foundBy) await noteFoundBy(fp, foundBy);
  return finishBooking(id, base, fp, at, amount, user);
}

async function noteFoundBy(fp: string, how: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE bank_transactions SET review_note = concat_ws(' · ', review_note, $2) WHERE fingerprint=$1`,
    fp, `No AT-number on the receipt: customer found by ${how}`,
  );
}

async function finishBooking(
  id: string,
  base: { receiptId: string; extracted: Extracted | null; at: string | null; row: BankRow | null },
  fp: string,
  at: string,
  amount: Decimal,
  user: string,
): Promise<ReceiptResult> {
  let row: BankRow;
  try {
    row = await processRow(fp, user, {});
  } catch (e) {
    const msg = (e as Error).message;
    await prisma.$executeRawUnsafe(`UPDATE bank_transactions SET status='FAILED', result=$2 WHERE fingerprint=$1 AND status='NEW'`, fp, msg);
    const cur = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT * FROM bank_transactions WHERE fingerprint=$1`, fp);
    return saveOutcome(id, { ...base, row: cur.length ? serialize(cur[0]!) : null, outcome: 'FAILED', reply: await T('contact'), detail: msg });
  }
  // Paid before the new monthly invoice exists (e.g. late December for January):
  // when the amount is exactly 1–12 × the monthly fee, book it as months in
  // advance, like the "months in advance" option on the Bank page.
  if (row.status === 'FAILED' && /^No open invoice/.test(row.result ?? '')) {
    try {
      const info = await officeLookup(`AT-${at}`);
      const fee = info?.recurring?.count === 1 && info.recurring.amount ? new Decimal(info.recurring.amount) : null;
      // Whole months only; anything extra (paid too much) stays on the bank line for the staff.
      const n = fee && fee.gt(0) ? Math.min(12, Math.floor(amount.div(fee).toNumber())) : 0;
      if (n >= 1) {
        const adv = fee!.times(n);
        const extra = amount.minus(adv);
        await prisma.$executeRawUnsafe(
          `UPDATE bank_transactions SET months=$2, advance_amount=$3::numeric,
                  review_note = concat_ws(' · ', review_note, $4) WHERE fingerprint=$1 AND status='FAILED'`,
          fp, n, adv.toFixed(2),
          `No open invoice: booked as ${n} month${n > 1 ? 's' : ''} in advance (paid before the new invoice)` +
            (extra.gt(0) ? ` · ⚠ XCG ${extra.toFixed(2)} paid too much: NOT booked, refund or credit` : ''),
        );
        row = await processRow(fp, user, { months: n });
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message, fp, at }, 'receipt.advance.failed');
    }
  }
  if (row.status !== 'APPLIED') {
    return saveOutcome(id, { ...base, row, outcome: 'FAILED', reply: await T('contact'), detail: row.result ?? row.status });
  }
  const r = await bookedReply(at, row, amount);
  return saveOutcome(id, { ...base, row, ...r });
}

/** Customer sends only an AT-number: their ABC Track due date. */
/**
 * Customer sent only an AT-number. Known customer with an ABC Track date →
 * the due date. Not found (or not linked to ABC Track) → "AT-number not
 * found, check it", but only when they really wrote "AT…" (a bare number may
 * be something else, e.g. a phone number: then we stay silent).
 */
export async function dueDateReply(text: string): Promise<string | null> {
  const at = String(text).match(/(\d{4,8})/)?.[1]?.replace(/^0+/, '');
  if (!at) return null;
  const wroteAt = /\bat[\s\-_.:#]*\d/i.test(String(text));
  const c = await prisma.client.findFirst({ where: { freshbooksClientId: at } });
  const date = c ? await expiryFor(c.freshbooksClientId) : '-';
  if (date === '-') return wroteAt ? T('atNotFound', { at: `AT-${at}` }) : null;
  return T('dueDate', { date });
}

export async function receiptFile(id: string): Promise<{ mime: string; fileName: string; data: string } | null> {
  await ensureReceiptTables();
  const r = await prisma.$queryRawUnsafe<Array<{ mime: string; file_name: string | null; data: Buffer }>>(
    `SELECT mime, file_name, data FROM bank_receipts WHERE id=$1::bigint`, String(id),
  );
  if (!r.length) return null;
  return { mime: r[0]!.mime || 'application/pdf', fileName: r[0]!.file_name || `receipt-${id}.pdf`, data: Buffer.from(r[0]!.data).toString('base64') };
}

// ─── "Review required" actions on the Bank page ─────────────────────────────

export async function reviewOk(fp: string, user?: string, note?: string): Promise<BankRow> {
  await ensureReceiptTables();
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET confirm_state='REVIEW_OK', reviewed_by=$2, reviewed_at=now(),
            review_note=concat_ws(' · ', review_note, NULLIF($3,''))
      WHERE fingerprint=$1 AND source='receipt' AND confirm_state IN ('PENDING','REVIEW') RETURNING *`,
    fp, user ?? null, (note ?? '').slice(0, 500),
  );
  if (!rows.length) throw Object.assign(new Error('This line cannot be reviewed (not a pending WhatsApp receipt)'), { status: 409 });
  return serialize(rows[0]!);
}

/** Retract: delete the FreshBooks payment(s), put the ABC Track date back. The page adds the client to the fraud list. */
export async function retract(fp: string, user?: string, note?: string): Promise<BankRow> {
  await ensureReceiptTables();
  const cur = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET status='PROCESSING' WHERE fingerprint=$1 AND source='receipt' AND status='APPLIED'
       AND COALESCE(confirm_state,'') IN ('PENDING','REVIEW','AUTO_OK','REVIEW_OK') RETURNING *`,
    fp,
  );
  if (!cur.length) throw Object.assign(new Error('Only a booked WhatsApp receipt can be retracted'), { status: 409 });
  const row = serialize(cur[0]!);
  const ids = String((cur[0] as { fb_payment_ids?: string }).fb_payment_ids ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const done: string[] = [];
  try {
    for (const pid of ids) {
      await freshbooksService.deletePayment(pid);
      done.push(pid);
      await prisma.paymentLog.deleteMany({ where: { freshbooksPaymentId: pid } });
    }
  } catch (e) {
    const msg = `Retract stopped (${(e as Error).message}). Deleted in FreshBooks: ${done.join(', ') || 'nothing'}. Check FreshBooks for AT-${row.at_number}.`;
    const r = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `UPDATE bank_transactions SET status='CHECK', result=$2 WHERE fingerprint=$1 RETURNING *`, fp, msg,
    );
    return serialize(r[0]!);
  }
  let abc = '';
  const local = row.at_number ? await prisma.client.findFirst({ where: { freshbooksClientId: row.at_number } }) : null;
  if (local) {
    try {
      await refreshLastPaymentAt(local.id);
      await evaluateAndApply({ clientId: local.id, trigger: 'MANUAL' });
      const after = await prisma.client.findUnique({ where: { id: local.id } });
      abc = after?.accessExpiresAt ? ` ABC Track back to ${dmy(after.accessExpiresAt)}.` : '';
    } catch (e) {
      abc = ` ⚠ ABC Track not updated: ${(e as Error).message}`;
    }
  }
  const text = `Retracted by ${user ?? '?'}: payment deleted in FreshBooks (${done.join(', ') || 'none'}).${abc}${note ? ` Reason: ${note}` : ''}`;
  const r = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `UPDATE bank_transactions SET status='RETRACTED', confirm_state='RETRACTED', retracted_by=$2, retracted_at=now(), result=$3,
            abc_expires_at=NULL WHERE fingerprint=$1 RETURNING *`,
    fp, user ?? null, text,
  );
  logger.warn({ fp, at: row.at_number, user, deleted: done }, 'receipt.retracted');
  return serialize(r[0]!);
}
