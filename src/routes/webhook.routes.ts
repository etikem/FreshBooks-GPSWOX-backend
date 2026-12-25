import { Router, raw } from 'express';
import { freshbooksWebhookHandler } from '../controllers/webhook.controller';
import { verifyMetaSignature, handleWebhook } from '../services/whatsapp-inbox.service';
import { logger } from '../utils/logger';

export const webhookRouter = Router();

// Raw body required for HMAC verification.
webhookRouter.post(
  '/freshbooks',
  raw({ type: '*/*', limit: '2mb' }),
  freshbooksWebhookHandler,
);

// ─── Dec 25: office WhatsApp (Meta Cloud API) ───────────────────────────────

// Meta's one-time check when the webhook URL is saved in the app.
webhookRouter.get('/whatsapp', (req, res) => {
  const want = process.env.WA_VERIFY_TOKEN;
  if (want && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === want) {
    res.status(200).send(String(req.query['hub.challenge'] ?? ''));
    return;
  }
  res.sendStatus(403);
});

webhookRouter.post('/whatsapp', raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const rawBody = req.body as Buffer;
  if (!Buffer.isBuffer(rawBody) || !verifyMetaSignature(rawBody, req.header('x-hub-signature-256'))) {
    res.sendStatus(401);
    return;
  }
  res.sendStatus(200); // answer Meta right away; the work runs after
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return;
  }
  handleWebhook(body).catch((err) => logger.error({ err: (err as Error).message }, 'wa.webhook.failed'));
});
