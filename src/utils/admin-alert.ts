/**
 * WhatsApp alert to the office admins when the automation could NOT extend a
 * paid client in ABC Track (Dec 2026).
 *
 * Sent through Twilio with the already-approved template
 * `abctrack_system_warning_v1` ("⚠️ ABC Track system warning\n\n{{1}}…").
 * Completely separate from the customer-alert server: it only uses the same
 * Twilio account and sender number to send to the admin numbers below.
 *
 * Config (Render environment):
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN   – Twilio account
 *   TWILIO_WHATSAPP_FROM                    – e.g. +59996895711
 *   ADMIN_ALERT_TEMPLATE_SID                – HX… content sid
 *   ADMIN_ALERT_WHATSAPP_TO                 – comma list, e.g. +5999…,+5999…
 * If anything is missing the alert is skipped (logged only), never throws.
 */
import axios from 'axios';
import { logger } from './logger';

const COOLDOWN_MS = 6 * 60 * 60 * 1000; // same client + same problem: max once per 6h
const lastSent = new Map<string, number>();

function cfg() {
  const sid = process.env.TWILIO_ACCOUNT_SID ?? '';
  const token = process.env.TWILIO_AUTH_TOKEN ?? '';
  const from = (process.env.TWILIO_WHATSAPP_FROM ?? '').replace(/^whatsapp:/, '');
  const template = process.env.ADMIN_ALERT_TEMPLATE_SID ?? '';
  const to = (process.env.ADMIN_ALERT_WHATSAPP_TO ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^whatsapp:/, ''))
    .filter(Boolean);
  return { sid, token, from, template, to };
}

/** WhatsApp template variables may not contain new lines / tabs / long runs of spaces. */
function clean(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 900);
}

/**
 * Fire-and-forget. `dedupeKey` (e.g. `${clientId}:no-account`) stops the same
 * problem from being sent again within the cooldown, because FreshBooks sends
 * several webhooks for one payment.
 */
export function sendAdminAlert(text: string, dedupeKey?: string): void {
  void sendAdminAlertNow(text, dedupeKey).catch((err) => {
    logger.warn({ err: (err as Error).message }, 'admin-alert.failed');
  });
}

export async function sendAdminAlertNow(text: string, dedupeKey?: string): Promise<number> {
  const c = cfg();
  if (!c.sid || !c.token || !c.from || !c.template || c.to.length === 0) {
    logger.info({ text }, 'admin-alert.skipped-not-configured');
    return 0;
  }
  if (dedupeKey) {
    const prev = lastSent.get(dedupeKey);
    if (prev && Date.now() - prev < COOLDOWN_MS) {
      logger.info({ dedupeKey }, 'admin-alert.skipped-cooldown');
      return 0;
    }
    lastSent.set(dedupeKey, Date.now());
  }
  const body = clean(text);
  let sent = 0;
  for (const to of c.to) {
    const form = new URLSearchParams({
      From: `whatsapp:${c.from}`,
      To: `whatsapp:${to}`,
      ContentSid: c.template,
      ContentVariables: JSON.stringify({ '1': body }),
    });
    try {
      await axios.post(
        `https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Messages.json`,
        form.toString(),
        {
          auth: { username: c.sid, password: c.token },
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000,
        },
      );
      sent += 1;
    } catch (err) {
      const e = err as { response?: { data?: unknown }; message: string };
      logger.warn({ to, err: e.message, data: e.response?.data }, 'admin-alert.send-failed');
    }
  }
  logger.info({ sent, recipients: c.to.length }, 'admin-alert.sent');
  return sent;
}
