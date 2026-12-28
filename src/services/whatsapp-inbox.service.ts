/**
 * Office WhatsApp (675-3000) via the Meta Cloud API webhook (Dec 2026).
 *
 * Only two things are automatic; everything else is left to the staff, who
 * keep answering in the WhatsApp Business app (coexistence):
 *   1. A PDF / photo of a bank transfer → processReceipt → reply.
 *      No AT-number on it → we ask for it, and the next message with an
 *      AT-number / invoice number from that customer (48 h) finishes it.
 *   2. A message that is only an AT-number → "Your ABC Track due date is …".
 *
 * Switched on with WA_RECEIPTS_ENABLED=1. Off = log only, nothing sent.
 */
import crypto from 'crypto';
import axios from 'axios';
import { prisma } from '../db/prisma';
import { logger } from '../utils/logger';
import { processReceipt, dueDateReply, T } from './receipt.service';

const GRAPH = 'https://graph.facebook.com/v25.0';
const enabled = () => process.env.WA_RECEIPTS_ENABLED === '1';
const token = () => process.env.META_WA_TOKEN ?? '';

let ready: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS wa_inbox (msg_id text PRIMARY KEY, wa_from text, type text, body text, handled text, at timestamptz NOT NULL DEFAULT now())`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS wa_pending_receipt (wa_from text PRIMARY KEY, receipt_id text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
      );
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** Meta signs the raw body with the app secret. */
export function verifyMetaSignature(raw: Buffer, header: string | undefined): boolean {
  const secret = process.env.META_APP_SECRET;
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const want = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const got = header.slice(7);
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export async function sendText(to: string, body: string): Promise<string | null> {
  const phoneId = process.env.WA_OFFICE_PHONE_ID;
  if (!phoneId || !token()) throw new Error('office WhatsApp not configured');
  const r = await axios.post(
    `${GRAPH}/${phoneId}/messages`,
    { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body, preview_url: false } },
    { headers: { Authorization: `Bearer ${token()}` }, timeout: 20000 },
  );
  return (r.data?.messages?.[0]?.id as string | undefined) ?? null;
}

async function downloadMedia(mediaId: string): Promise<{ data: string; mime: string }> {
  const meta = await axios.get(`${GRAPH}/${mediaId}`, { headers: { Authorization: `Bearer ${token()}` }, timeout: 20000 });
  const url = String(meta.data?.url ?? '');
  if (!url) throw new Error('no media url');
  const file = await axios.get(url, {
    headers: { Authorization: `Bearer ${token()}` }, responseType: 'arraybuffer', timeout: 60000, maxContentLength: 12 * 1024 * 1024,
  });
  return { data: Buffer.from(file.data).toString('base64'), mime: String(meta.data?.mime_type ?? file.headers['content-type'] ?? 'application/pdf') };
}

const AT_ONLY = /^\s*(?:at[\s\-_.:#]*)?0*(\d{5,8})\s*\.?\s*$/i;
const HAS_AT_OR_INV = /\bAT[\s\-_.:#/]*0*\d{5,8}\b|\b(?:inv(?:oice)?|fact(?:uur|ura)?|faktura)\b.*\d{4,7}|(?:^|\D)0\d{5}(?!\d)/i;

/** One incoming customer message, from Meta (office number) or Twilio (alert number). */
export type Inbound = {
  id: string;
  from: string; // digits, e.g. 59995123456
  text: string | null;
  media: null | { kind: 'pdf' | 'image'; fileName: string; fetch: () => Promise<{ data: string; mime: string }> };
  receivedAt: string;
  send: (to: string, body: string) => Promise<unknown>;
  channel: string;
};

type Msg = {
  id: string; from: string; timestamp?: string; type: string;
  text?: { body?: string };
  document?: { id: string; mime_type?: string; filename?: string };
  image?: { id: string; mime_type?: string };
};

function fromMeta(m: Msg): Inbound {
  const isPdf = m.type === 'document' && /pdf/i.test(m.document?.mime_type ?? m.document?.filename ?? '');
  const isImg = m.type === 'image';
  return {
    id: m.id, from: m.from, channel: 'meta',
    text: m.type === 'text' ? (m.text?.body ?? null) : null,
    media: isPdf || isImg
      ? {
          kind: isPdf ? 'pdf' : 'image',
          fileName: m.document?.filename ?? `whatsapp-${m.id}.${isPdf ? 'pdf' : 'jpg'}`,
          fetch: () => downloadMedia(isPdf ? m.document!.id : m.image!.id),
        }
      : null,
    receivedAt: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString(),
    send: sendText,
  };
}

/** The robot: receipts + AT-number follow-up + due date. Anything else is left for the staff. */
export async function handleInbound(m: Inbound): Promise<void> {
  await ensureTables();
  const first = await prisma.$executeRawUnsafe(
    `INSERT INTO wa_inbox (msg_id, wa_from, type, body) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    m.id, m.from, `${m.channel}:${m.media ? m.media.kind : 'text'}`, m.text ?? m.media?.fileName ?? null,
  );
  if (!first) return; // retry of a message already handled
  const mark = (h: string) => prisma.$executeRawUnsafe(`UPDATE wa_inbox SET handled=$2 WHERE msg_id=$1`, m.id, h);
  const receivedAt = m.receivedAt;
  const sendText = m.send;

  if (m.media) {
    const isImg = m.media.kind === 'image';
    // Photos are only receipts if they look like one: the reader decides (UNREADABLE = say nothing for photos).
    if (!enabled()) return void (await mark('disabled'));
    const f = await m.media.fetch();
    const r = await processReceipt({
      data: f.data, mime: f.mime, fileName: m.media.fileName,
      waFrom: m.from, receivedAt, user: 'WhatsApp robot',
    });
    // Not a bank receipt (contract, invoice, car photo…): say nothing, the staff handles it.
    if (r.outcome === 'UNREADABLE') return void (await mark(isImg ? 'photo-not-a-receipt' : 'file-not-a-receipt'));
    if (r.outcome === 'NO_AT') {
      await prisma.$executeRawUnsafe(
        `INSERT INTO wa_pending_receipt (wa_from, receipt_id) VALUES ($1,$2)
         ON CONFLICT (wa_from) DO UPDATE SET receipt_id=EXCLUDED.receipt_id, at=now()`,
        m.from, r.receiptId,
      );
    }
    await sendText(m.from, r.reply);
    return void (await mark(`receipt:${r.outcome}:${r.receiptId}`));
  }

  if (m.text) {
    const body = m.text;
    // Answer to "please send your AT-number"?
    if (HAS_AT_OR_INV.test(body) || AT_ONLY.test(body)) {
      const p = await prisma.$queryRawUnsafe<Array<{ receipt_id: string }>>(
        `SELECT receipt_id FROM wa_pending_receipt WHERE wa_from=$1 AND at > now() - interval '48 hours'`, m.from,
      );
      if (p.length) {
        if (!enabled()) return void (await mark('disabled'));
        await prisma.$executeRawUnsafe(`DELETE FROM wa_pending_receipt WHERE wa_from=$1`, m.from);
        const r = await processReceipt({ receiptId: p[0]!.receipt_id, at: body, waFrom: m.from, receivedAt, user: 'WhatsApp robot' });
        await sendText(m.from, r.outcome === 'NO_AT' ? await T('contact') : r.reply);
        return void (await mark(`receipt-at:${r.outcome}:${r.receiptId}`));
      }
    }
    // Only an AT-number: due date.
    const only = AT_ONLY.exec(body);
    if (only) {
      if (!enabled()) return void (await mark('disabled'));
      const reply = await dueDateReply(only[1]!);
      if (reply) {
        await sendText(m.from, reply);
        return void (await mark('due-date'));
      }
    }
  }
  await mark('left-for-staff');
}

/** Webhook body → handle every incoming customer message (errors logged, never thrown to Meta). */
export async function handleWebhook(body: Record<string, unknown>): Promise<void> {
  const entries = (body.entry ?? []) as Array<{ changes?: Array<{ field?: string; value?: Record<string, unknown> }> }>;
  for (const e of entries) {
    for (const c of e.changes ?? []) {
      if (c.field !== 'messages' || !c.value) continue; // smb_message_echoes etc. = staff messages from the app
      const phoneId = String((c.value.metadata as { phone_number_id?: string } | undefined)?.phone_number_id ?? '');
      for (const m of (c.value.messages ?? []) as Msg[]) {
        try {
          const office = process.env.WA_OFFICE_PHONE_ID;
          if (office && phoneId !== office) continue; // not the office number
          await handleInbound(fromMeta(m));
        } catch (err) {
          logger.error({ err: (err as Error).message, msg: m.id, from: m.from }, 'wa.inbox.failed');
          await prisma.$executeRawUnsafe(`UPDATE wa_inbox SET handled=$2 WHERE msg_id=$1`, m.id, `error: ${(err as Error).message}`.slice(0, 300)).catch(() => undefined);
        }
      }
    }
  }
}

// ─── Twilio (alert number 689-5711) ─────────────────────────────────────────

/** Twilio's request signature: HMAC-SHA1(auth token, URL + sorted key+value), base64. */
export function verifyTwilioSignature(url: string, params: Record<string, string>, header: string | undefined): boolean {
  const tok = process.env.TWILIO_AUTH_TOKEN;
  if (!tok || !header) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  const want = crypto.createHmac('sha1', tok).update(Buffer.from(data, 'utf8')).digest('base64');
  return want.length === header.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(header));
}

async function twilioSend(to: string, body: string): Promise<string | null> {
  const sid = process.env.TWILIO_ACCOUNT_SID ?? '';
  const tok = process.env.TWILIO_AUTH_TOKEN ?? '';
  const from = (process.env.TWILIO_WHATSAPP_FROM ?? '').replace(/^whatsapp:/, '');
  if (!sid || !tok || !from) throw new Error('Twilio not configured');
  const r = await axios.post(
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
    new URLSearchParams({ From: `whatsapp:${from}`, To: `whatsapp:+${to.replace(/\D/g, '')}`, Body: body }).toString(),
    { auth: { username: sid, password: tok }, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 },
  );
  return (r.data?.sid as string | undefined) ?? null;
}

export function fromTwilio(p: Record<string, string>): Inbound | null {
  const from = String(p.From ?? '').replace(/^whatsapp:/, '').replace(/\D/g, '');
  if (!from || !p.MessageSid) return null;
  const n = Number(p.NumMedia ?? 0);
  const mime = String(p.MediaContentType0 ?? '');
  const url = String(p.MediaUrl0 ?? '');
  const kind = n > 0 && url ? (/pdf/i.test(mime) ? 'pdf' : /^image\//i.test(mime) ? 'image' : null) : null;
  return {
    id: p.MessageSid, from, channel: 'twilio',
    text: p.Body && String(p.Body).trim() ? String(p.Body) : null,
    media: kind
      ? {
          kind, fileName: `whatsapp-${p.MessageSid}.${kind === 'pdf' ? 'pdf' : 'jpg'}`,
          fetch: async () => {
            const r = await axios.get(url, {
              auth: { username: process.env.TWILIO_ACCOUNT_SID ?? '', password: process.env.TWILIO_AUTH_TOKEN ?? '' },
              responseType: 'arraybuffer', timeout: 60000, maxContentLength: 12 * 1024 * 1024, maxRedirects: 5,
            });
            return { data: Buffer.from(r.data).toString('base64'), mime: mime || String(r.headers['content-type'] ?? 'application/pdf') };
          },
        }
      : null,
    receivedAt: new Date().toISOString(),
    send: twilioSend,
  };
}
