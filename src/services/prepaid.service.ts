/**
 * Prepaid months (Dec 2026).
 *
 * Normally one payment gives access until the 10th of the next month
 * (balance.engine). When a client pays several months in advance at the
 * office or by bank, the admin page records how many months that payment
 * covers in `payment_prepaid` (keyed by the FreshBooks payment id).
 *
 * Access anchor = the later of
 *   - Client.lastPaymentAt (normal rule, unchanged), and
 *   - for every prepaid payment that still exists in payment_logs:
 *       effectivePaidAt + (months - 1) months
 * so a 6-month payment made in December gives access until 10 June + 1
 * month = 10 July (Dec→Jan 10 for the first month, +5 more months).
 *
 * Purely additive: no rows in payment_prepaid ⇒ exactly the old behaviour.
 * A refunded/deleted payment disappears from payment_logs, so its prepaid
 * months stop counting automatically (JOIN).
 */
import { prisma } from '../db/prisma';

let ready: Promise<void> | null = null;
export function ensurePrepaidTable(): Promise<void> {
  if (!ready) {
    ready = prisma
      .$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS payment_prepaid (
           freshbooks_payment_id text PRIMARY KEY,
           client_id   text NOT NULL,
           months      integer NOT NULL CHECK (months BETWEEN 1 AND 36),
           source      text,
           set_by      text,
           created_at  timestamptz NOT NULL DEFAULT now()
         )`,
      )
      .then(() =>
        prisma.$executeRawUnsafe(`ALTER TABLE payment_prepaid ADD COLUMN IF NOT EXISTS through_date date`),
      )
      .then(() => undefined)
      .catch((err) => {
        ready = null;
        throw err;
      });
  }
  return ready;
}

export async function setPrepaidMonths(args: {
  paymentIds: string[];
  clientId: string;
  months: number;
  source: string;
  user?: string | null;
  /** Issue date of the LAST monthly invoice this payment replaces (access = 10th of the month after). */
  throughDate?: string | null;
}): Promise<void> {
  const months = Math.round(args.months);
  if (!args.paymentIds.length || !(months >= 1 && months <= 36)) return;
  await ensurePrepaidTable();
  for (const id of args.paymentIds) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO payment_prepaid (freshbooks_payment_id, client_id, months, source, set_by, through_date)
       VALUES ($1,$2,$3,$4,$5,$6::date)
       ON CONFLICT (freshbooks_payment_id) DO UPDATE SET months=EXCLUDED.months, set_by=EXCLUDED.set_by,
         through_date=EXCLUDED.through_date`,
      String(id), args.clientId, months, args.source, args.user ?? null, args.throughDate ?? null,
    );
  }
}

/** The date the access engine should treat as "latest payment". */
export async function accessAnchor(clientId: string, lastPaymentAt: Date | null): Promise<Date | null> {
  let rows: Array<{ anchor: Date | null }> = [];
  try {
    await ensurePrepaidTable();
    rows = await prisma.$queryRawUnsafe<Array<{ anchor: Date | null }>>(
      `SELECT MAX(COALESCE((pp.through_date + time '12:00') AT TIME ZONE 'UTC',
                          pl."effectivePaidAt" + make_interval(months => pp.months - 1))) AS anchor
         FROM payment_prepaid pp
         JOIN payment_logs pl
           ON pl."freshbooksPaymentId" = pp.freshbooks_payment_id
          AND pl."clientId" = pp.client_id
        WHERE pp.client_id = $1 AND pl."effectivePaidAt" IS NOT NULL`,
      clientId,
    );
  } catch {
    return lastPaymentAt; // never let this extra rule break the normal one
  }
  const extra = rows[0]?.anchor ?? null;
  if (!extra) return lastPaymentAt;
  if (!lastPaymentAt) return extra;
  return extra.getTime() > lastPaymentAt.getTime() ? extra : lastPaymentAt;
}
