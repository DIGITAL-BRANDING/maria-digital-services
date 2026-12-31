import crypto from 'node:crypto';
import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import {
  creditDirectDeposit,
  creditDirectDepositByAccountNumber,
  creditWalletByReference,
  markFundingFailed
} from '../services/wallet.service.js';
import { paystackService } from '../services/paystack.service.js';
import { katpayService } from '../services/katpay.service.js';
import { advanceSession } from '../services/whatsapp-session.service.js';
import { settleKtechTicket } from '../services/verification.service.js';
import { verifyPartnerWebhook } from '../lib/webhook-signature.js';

function normalizeKatpayStatus(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim().toUpperCase();
  if (typeof value === 'boolean') return value ? 'SUCCESS' : 'FAILED';
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['status', 'value', 'name', 'code']) {
      const normalized = normalizeKatpayStatus(record[key]);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

/**
 * Picks the field to use as this deposit's dedup key for
 * creditDirectDepositByAccountNumber's providerRef. Exported and unit-tested
 * on its own (see __tests__/webhook.routes.reference.test.ts) because this
 * exact ordering caused a real production incident: `reference` was tried
 * first, but for a bank transfer that field is frequently just the
 * narration text (sender name/account), which stays IDENTICAL across every
 * transfer the same sender makes into the same account. A user who
 * transferred ₦10,000 then two separate ₦250 deposits had all three land
 * with the same `transaction.reference` narration - the first claimed that
 * text as its providerRef, and the other two were silently treated as
 * "already processed" duplicates (200 back to KatPay, dashboard shows
 * "Delivered", wallet never credited). `id` is KatPay's own per-event
 * identifier and is tried first now for exactly that reason.
 */
export function pickKatpayTransactionReference(transaction: Record<string, unknown>): string | undefined {
  const raw = transaction.id ?? transaction.order_no ?? transaction.orderNo ?? transaction.reference;
  return raw == null ? undefined : String(raw).trim();
}

export const webhookRoutes = Router();

function secureEquals(actual: string, expected: string) {
  const left = Buffer.from(actual, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

webhookRoutes.get('/major-data-link', (_req, res) => {
  res.json({ status: true, webhook: 'major-data-link', ready: Boolean(env.MDL_WEBHOOK_SECRET), signature_required: true });
});

/** MDL HMAC receiver. Events are persisted idempotently before 2xx response. */
webhookRoutes.post('/major-data-link', async (req, res) => {
  const secret = env.MDL_WEBHOOK_SECRET;
  const rawBody = req.body as Buffer;
  const timestamp = req.header('x-mdl-timestamp')?.trim() ?? '';
  const signature = req.header('x-mdl-signature')?.trim().replace(/^sha256=/i, '') ?? '';
  const event = req.header('x-mdl-event')?.trim() ?? '';
  const eventId = req.header('x-mdl-event-id')?.trim() ?? '';
  if (!secret) return res.status(503).json({ status: false, message: 'MDL webhook secret is not configured' });
  if (!Buffer.isBuffer(rawBody)) return res.status(400).json({ status: false, message: 'Raw webhook body is required' });
  if (!timestamp || !signature || !event || !eventId) return res.status(401).json({ status: false, message: 'Missing webhook authentication information' });
  const seconds = /^\d+$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isSafeInteger(seconds) || Math.abs(Math.floor(Date.now() / 1000) - seconds) > 300) return res.status(401).json({ status: false, message: 'Invalid or expired webhook timestamp' });
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  if (!secureEquals(signature, expected)) return res.status(401).json({ status: false, message: 'Invalid webhook signature' });
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>; } catch { return res.status(400).json({ status: false, message: 'Malformed JSON webhook' }); }
  if (payload.event !== event || payload.id !== eventId || !['transaction.updated', 'request.updated', 'webhook.test'].includes(event)) return res.status(422).json({ status: false, message: 'Invalid webhook event' });
  const data = payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : {};
  const reference = typeof data.reference === 'string' ? data.reference : null;
  try {
    // JSON.parse has the broad `Record<string, unknown>` type; after the
    // signature check and object validation above, it is a Prisma JSON value.
    await prisma.majorDataLinkWebhookEvent.create({ data: { eventId, event, reference, payload: payload as Prisma.InputJsonValue } });
  } catch (error: any) {
    if (error?.code !== 'P2002') {
      console.error('[mdl-webhook] could not store verified event', error);
      return res.status(500).json({ status: false, message: 'Webhook processing failed' });
    }
  }

  // Persist every signed MDL event for audit, and also settle async identity
  // requests immediately. Previously this endpoint only wrote the audit row,
  // so successful deliveries never updated the matching MariaDigital request.
  if (event === 'transaction.updated') {
    const ticketId = typeof data.ticket_id === 'string' ? data.ticket_id : null;
    const clientReference = typeof data.client_reference === 'string' ? data.client_reference : null;
    const status = normalizeKtechTicketStatus(data.status);
    if (status && (ticketId || reference || clientReference)) {
      const nestedResponse = data.response && typeof data.response === 'object' && !Array.isArray(data.response)
        ? data.response as Record<string, unknown>
        : data.result && typeof data.result === 'object' && !Array.isArray(data.result)
          ? data.result as Record<string, unknown>
          : data.completion && typeof data.completion === 'object' && !Array.isArray(data.completion)
            ? data.completion as Record<string, unknown>
            : {};
      const response = { ...data, ...nestedResponse };
      let settled: Awaited<ReturnType<typeof settleKtechTicket>>;
      try {
        settled = await settleKtechTicket({
          ...(ticketId ? { ticketId } : {}),
          ...(reference ? { reference } : {}),
          ...(clientReference ? { clientReference } : {}),
          status,
          response,
          raw: payload
        });
      } catch (error) {
        console.error('[mdl-webhook] failed to apply verified async outcome', { eventId, ticketId, reference }, error);
        return res.status(500).json({ status: false, message: 'Could not apply async outcome' });
      }
      if (!settled.handled) {
        console.warn('[mdl-webhook] valid event has no matching local async request', {
          eventId,
          ticketId,
          reference,
          clientReference,
          status
        });
        // Ask MDL to retry while the receiver's transaction mapping is repaired.
        return res.status(503).json({ status: false, message: 'No matching pending async request yet' });
      }
    }
  }
  return res.status(200).json({ status: true, received: true });
});

// Public, non-sensitive connectivity check for KatPay's dashboard setup.
// KatPay only POSTs signed events; this GET makes it possible to verify the
// exact Railway URL in a browser before waiting for a real bank transfer.
webhookRoutes.get('/katpay', (_req, res) => {
  res.json({
    status: true,
    webhook: 'katpay',
    ready: Boolean(env.KATPAY_WEBHOOK_SECRET ?? env.KATPAY_SECRET_KEY),
    message: 'POST signed KatPay events to this path'
  });
});

/**
 * Paystack webhook. Mounted in app.ts with express.raw() (NOT express.json()) ahead of
 * the global JSON parser, because the signature is computed over the exact raw request
 * body — parsing/re-serializing it first would make the signature check unreliable.
 */
webhookRoutes.post('/paystack', async (req, res) => {
  const signature = req.header('x-paystack-signature');
  if (!env.PAYSTACK_SECRET_KEY || !signature) {
    return res.status(400).json({ status: false, message: 'Missing signature' });
  }

  const rawBody = req.body as Buffer;
  const expectedSignature = crypto
    .createHmac('sha512', env.PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');

  if (expectedSignature !== signature) {
    return res.status(401).json({ status: false, message: 'Invalid signature' });
  }

  const event = JSON.parse(rawBody.toString('utf8'));

  if (event.event === 'charge.success') {
    const reference = event.data?.reference as string | undefined;
    const channel = event.data?.channel as string | undefined;
    const customerCode = event.data?.customer?.customer_code as string | undefined;

    if (reference) {
      // Don't trust the webhook payload's amount/status directly — re-verify
      // server-to-server before crediting anything.
      const verified = await paystackService.verifyTransaction(reference);

      if (verified.status === 'success') {
        const existingTransaction = await prisma.transaction.findUnique({ where: { reference } });

        if (existingTransaction) {
          // A funding attempt WE initiated — card charge (/wallet/fund) or a
          // Pay-with-Transfer dynamic account (/wallet/fund/dynamic) — already has
          // a PENDING row waiting for this exact reference. Credit it as before.
          const credited = await creditWalletByReference(reference);

          // If this funding attempt came from the WhatsApp bot's "fund" command
          // (tagged in metadata when the PENDING row was created — see
          // whatsapp-session.service.ts), let the same chat know it went through,
          // since the in-app push notification creditWalletByReference already
          // sent won't be seen by someone who paid entirely from WhatsApp.
          const metadata = credited.metadata as { channel?: string; whatsapp_phone?: string } | null;
          if (metadata?.channel === 'whatsapp' && metadata.whatsapp_phone) {
            await sendWhatsAppText(
              metadata.whatsapp_phone,
              `Payment received! NGN${(Number(credited.amountKobo) / 100).toFixed(2)} was added to your wallet. Reply "fund" to top up again, or pick a network to buy data.`
            );
          }
        } else if (customerCode && (channel === 'dedicated_nuban' || channel === 'bank_transfer')) {
          // No pending transaction exists for this reference, which means the
          // money arrived as a direct transfer into the user's permanent Dedicated
          // Virtual Account — out-of-band, not through any endpoint of ours. This
          // is the "just transfer to the account on your dashboard" flow. Credit
          // it on the fly, matched by the Paystack customer_code stored on the
          // user's record.
          await creditDirectDeposit({
            reference,
            amountKobo: BigInt(verified.amount),
            customerCode,
            channel
          });
        }
        // Any other charge.success with no matching transaction and no
        // recognizable channel/customer is ignored rather than guessed at.
      } else {
        await markFundingFailed(reference);
      }
    }
  }

  // Paystack expects a fast 200 regardless of whether we acted on the event type.
  res.sendStatus(200);
});

/**
 * Maps K-Tech's ticket status vocabulary onto ours. Anything unrecognised is
 * `undefined` (NOT treated as failed) so an unfamiliar status can never trigger
 * a refund for a request that may still be in progress.
 */
export function normalizeKtechTicketStatus(value: unknown): 'pending' | 'success' | 'failed' | undefined {
  if (typeof value !== 'string') return undefined;
  const status = value.trim().toLowerCase();
  if (['success', 'successful', 'completed', 'complete', 'done', 'approved'].includes(status)) return 'success';
  if (['failed', 'failure', 'rejected', 'declined', 'error', 'cancelled', 'canceled', 'reversed', 'refunded'].includes(status)) {
    return 'failed';
  }
  if (['pending', 'processing', 'in_progress', 'queued', 'submitted'].includes(status)) return 'pending';
  return undefined;
}

function ktechWebhookSecrets() {
  const candidates: Array<[string, string | undefined]> = [
    ['nimc_aggregator_api', env.NIMC_AGGREGATOR_WEBHOOK_SECRET],
    ['ktech_verifications', env.KTECH_VERIFICATIONS_WEBHOOK_SECRET],
    ['personalization', env.KTECH_PERSONALIZATION_WEBHOOK_SECRET],
    ['nin', env.KTECH_NIN_WEBHOOK_SECRET],
    ['bvn', env.KTECH_BVN_WEBHOOK_SECRET],
    ['async', env.KTECH_ASYNC_WEBHOOK_SECRET],
    ['vtu', env.KTECH_VTU_WEBHOOK_SECRET],
    ['legacy', env.KTECH_WEBHOOK_SECRET]
  ];
  return candidates.filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0);
}

// Public, non-sensitive readiness check for each K-Tech partner account.
webhookRoutes.get('/ktech', (_req, res) => {
  const configuredAccounts = ktechWebhookSecrets().map(([account]) => account);
  res.json({
    status: true,
    webhook: 'ktech',
    ready: configuredAccounts.length > 0,
    configured_accounts: configuredAccounts,
    message: configuredAccounts.length
      ? 'Register this callback URL in each listed K-Tech account'
      : 'Set at least one K-Tech webhook secret in Railway Variables'
  });
});

/**
 * K-Tech webhook receiver (POST /api/webhooks/ktech).
 *
 * This route did not exist before, so every delivery K-Tech attempted hit the
 * app's 404/SPA fallback - which is why its dashboard kept saying "Webhook
 * test was not delivered yet (status: pending, attempt: 1). Check the callback
 * route and webhook secret."
 *
 * Mounted under express.raw() (see app.ts) so the signature is checked against
 * the exact bytes K-Tech sent. Responses are chosen so K-Tech's retry logic does
 * the right thing:
 *   - 200: accepted (including tests, and events we deliberately don't act on)
 *   - 401: signature/secret did not match  -> fix the secret, do not retry blindly
 *   - 503: no K-Tech account webhook secret is configured on OUR side -> retry later
 *   - 500: we failed while processing a valid event -> K-Tech should retry
 */
webhookRoutes.post('/ktech', async (req, res) => {
  const secrets = ktechWebhookSecrets();
  if (secrets.length === 0) {
    console.error('[ktech-webhook] rejected - no K-Tech webhook secrets are configured on this server');
    return res.status(503).json({ error: 'Webhook secret not configured' });
  }

  const rawBody = req.body as Buffer;
  if (!Buffer.isBuffer(rawBody)) {
    console.error('[ktech-webhook] rejected - body was not captured as a raw Buffer', {
      bodyType: typeof rawBody,
      contentType: req.header('content-type') ?? null
    });
    return res.status(400).json({ error: 'Could not read request body' });
  }

  let verification: ReturnType<typeof verifyPartnerWebhook> | undefined;
  let verifiedAccount: string | undefined;
  for (const [account, secret] of secrets) {
    const candidate = verifyPartnerWebhook({ secret, rawBody, headers: req.headers });
    if (candidate.valid) {
      verification = candidate;
      verifiedAccount = account;
      break;
    }
    verification = candidate;
  }
  if (!verification || verification.valid === false) {
    // Header NAMES only - never values, the secret, or the body.
    console.error('[ktech-webhook] rejected - signature check failed', {
      reason: verification?.valid === false ? verification.reason : 'No configured account secret matched',
      headersSeen: verification?.valid === false ? verification.headersSeen : [],
      bodyByteLength: rawBody.length
    });
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    console.error('[ktech-webhook] rejected - body is not valid JSON despite a valid signature');
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  const eventName = String(payload.event ?? payload.event_type ?? payload.type ?? '').toLowerCase();
  const data: Record<string, any> = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  console.log('[ktech-webhook] received', { event: eventName || null, verifiedAccount, verifiedBy: `${verification.scheme} via ${verification.header}` });

  // Dashboard "send test webhook" button.
  if (payload.test === true || /(^|[._-])(test|ping)($|[._-])/.test(eventName)) {
    return res.status(200).json({ ok: true, test: true });
  }

  const nestedCandidates = [data.response, data.result, data.output, data.completion, payload.result]
    .filter((value): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value)));
  const nestedOutcome = nestedCandidates.find((value) => value.status !== undefined || value.ticket_id !== undefined || value.ticketId !== undefined) ?? nestedCandidates[0];
  const ticketId = data.ticket_id ?? data.ticketId ?? payload.ticket_id ?? nestedOutcome?.ticket_id ?? nestedOutcome?.ticketId;
  // K-Tech's documented transaction.updated webhook uses the original
  // transaction reference and may omit ticket_id entirely. Match it against
  // our debit transaction reference so async service outcomes still settle.
  const reference = data.reference ?? payload.reference ?? nestedOutcome?.reference;
  const clientReference = typeof data.client_reference === 'string'
    ? data.client_reference
    : typeof nestedOutcome?.client_reference === 'string' ? nestedOutcome.client_reference : null;
  const status = normalizeKtechTicketStatus(data.status ?? payload.status ?? nestedOutcome?.status);
  if ((typeof ticketId !== 'string' && typeof reference !== 'string' && !clientReference) || !status) {
    // Not a ticket outcome we know how to act on. Acknowledge so K-Tech doesn't retry forever.
    console.warn('[ktech-webhook] acknowledged but not acted on', { event: eventName || null, hasTicketId: typeof ticketId === 'string', hasReference: typeof reference === 'string', status: data.status ?? null });
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const nestedCandidate = data.response ?? data.result ?? data.output ?? data.file ?? data.document ?? payload.result;
    let nestedResponse: Record<string, unknown> = {};
    if (nestedCandidate && typeof nestedCandidate === 'object' && !Array.isArray(nestedCandidate)) {
      nestedResponse = nestedCandidate as Record<string, unknown>;
    } else if (typeof nestedCandidate === 'string') {
      try {
        const parsed: unknown = JSON.parse(nestedCandidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) nestedResponse = parsed as Record<string, unknown>;
        else nestedResponse = { result: nestedCandidate };
      } catch {
        // Some completion callbacks carry a single URL or base64 data URI.
        nestedResponse = /^https?:\/\//i.test(nestedCandidate) ? { download_url: nestedCandidate } : { file: nestedCandidate };
      }
    }
    const response = { ...data, ...nestedResponse };
    const result = await settleKtechTicket({
      ...(typeof ticketId === 'string' ? { ticketId } : {}),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(clientReference ? { clientReference } : {}),
      status,
      response,
      raw: payload
    });
    if (!result.handled) {
      console.warn('[ktech-webhook] ticket/reference not found on our side', { ticketId: typeof ticketId === 'string' ? ticketId : null, reference: typeof reference === 'string' ? reference : null, clientReference });
      // A verified terminal update must remain retryable while we repair a
      // delayed local transaction write or an identifier mapping. 200 here
      // permanently discarded valid completion events.
      return res.status(503).json({ ok: false, reason: 'Unknown ticket; retry later' });
    }
    return res.status(200).json({ ok: true, status: result.status });
  } catch (error) {
    console.error('[ktech-webhook] failed to settle ticket', { ticketId, reference }, error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

/**
 * KatPay webhook. Mounted under the same express.raw() as /paystack above (see
 * app.ts) — KatPay's X-Katpay-Signature, like Paystack's, is computed over the
 * exact raw request bytes, so it must be verified before any JSON parsing happens.
 *
 * Handles the two events relevant to wallet funding:
 *   - virtual_account.payment_received: money landed directly in a user's
 *     permanent KatPay virtual account (the "just transfer to the account on your
 *     dashboard" flow) — no pending transaction exists for this yet, matched by
 *     the account number instead.
 *   - transfer_payment.completed: confirms a one-time /wallet/fund/dynamic order
 *     initiated by us — a PENDING transaction already exists, matched by our own
 *     merchant_reference.
 * Both other event types (transaction.completed, payout.processed) are accepted
 * but currently no-ops — nothing in this app consumes them yet.
 */
webhookRoutes.post('/katpay', async (req, res) => {
  // Keep this first line deliberately cheap and non-sensitive: it tells us
  // whether KatPay is reaching Railway at all before signature/payload checks.
  console.log('[katpay-webhook] received', {
    contentType: req.header('content-type') ?? null,
    hasSignature: Boolean(req.header('x-katpay-signature')),
    hasTimestamp: Boolean(req.header('x-katpay-timestamp'))
  });
  const signature = req.header('x-katpay-signature');
  const timestamp = req.header('x-katpay-timestamp');
  const secret = env.KATPAY_WEBHOOK_SECRET ?? env.KATPAY_SECRET_KEY;

  if (!secret) {
    console.warn('[katpay-webhook] rejected - missing required data', {
      hasSecret: Boolean(secret),
      hasSignatureHeader: Boolean(signature),
      hasTimestampHeader: Boolean(timestamp),
      contentType: req.header('content-type') ?? null
    });
    // A webhook secret is required before we can safely process a delivery.
    // Acknowledge the request when configuration is absent so KatPay does not
    // retry indefinitely; wallet funding still has the explicit verify fallback.
    return res.status(200).json({ ok: true, ignored: true, reason: 'Webhook secret not configured' });
  }
  if (!signature || !timestamp) {
    console.warn('[katpay-webhook] rejected - missing signature/timestamp');
    return res.status(400).json({ error: 'Missing required headers' });
  }

  // Reject stale signed deliveries so a captured valid webhook cannot be replayed.
  const parsedTimestamp = /^\d+$/.test(timestamp)
    ? Number(timestamp) * (timestamp.length <= 10 ? 1000 : 1)
    : Date.parse(timestamp);
  if (!Number.isFinite(parsedTimestamp) || Math.abs(Date.now() - parsedTimestamp) > 5 * 60_000) {
    console.warn('[katpay-webhook] rejected - stale or unparseable timestamp', {
      rawTimestamp: timestamp,
      parsedTimestamp: Number.isFinite(parsedTimestamp) ? new Date(parsedTimestamp).toISOString() : 'unparseable',
      serverNow: new Date().toISOString(),
      driftMs: Number.isFinite(parsedTimestamp) ? Date.now() - parsedTimestamp : null
    });
    return res.status(401).json({ error: 'Webhook timestamp is stale or invalid' });
  }

  const rawBody = req.body as Buffer;
  // If express.raw() didn't actually capture a Buffer (e.g. body-parsing was
  // skipped or something upstream consumed the stream first), rawBody would
  // be a plain object here - Buffer.isBuffer catches that case explicitly
  // instead of silently stringifying to "[object Object]" and failing HMAC
  // verification with no trace of why.
  if (!Buffer.isBuffer(rawBody)) {
    console.error('[katpay-webhook] rejected - request body was not captured as a raw Buffer', {
      bodyType: typeof rawBody,
      contentType: req.header('content-type') ?? null,
      contentLength: req.header('content-length') ?? null
    });
    return res.status(400).json({ error: 'Could not read request body' });
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedSignature = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  const signatureValid =
    signatureBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

  if (!signatureValid) {
    // Never log the secret or the raw signature/body content here (both are
    // sensitive) - only lengths, which are enough to tell a length mismatch
    // (near-certainly a body-capture problem, see the Buffer.isBuffer check
    // above) apart from a same-length-but-wrong-bytes mismatch (a genuine
    // secret/algorithm mismatch with KatPay's dashboard config).
    console.error('[katpay-webhook] rejected - signature verification failed', {
      receivedSignatureLength: signatureBuffer.length,
      expectedSignatureLength: expectedBuffer.length,
      bodyByteLength: rawBody.length,
      usingWebhookSpecificSecret: Boolean(env.KATPAY_WEBHOOK_SECRET)
    });
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let event: any;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (_parseError) {
    console.error('[katpay-webhook] rejected - body is not valid JSON despite passing signature verification', {
      bodyPreview: rawBody.toString('utf8').slice(0, 200)
    });
    return res.status(400).json({ error: 'Malformed JSON body' });
  }

  // Static virtual-account webhooks use `event_type`, whereas KatPay's
  // documented pay-with-transfer callback uses `event`. Supporting both is
  // essential: otherwise completed dynamic transfers are acknowledged (200)
  // but never credited.
  const eventTypeRaw = event.event_type ?? event.event;
  const eventType = typeof eventTypeRaw === 'string' ? eventTypeRaw.trim().toLowerCase() : undefined;

  try {
    // KatPay documents both names for a successful static-account deposit.
    // Some merchant accounts receive `transaction.completed` instead of the
    // more specific virtual-account event, so both must credit the same way.
    if (eventType === 'virtual_account.payment_received' || eventType === 'transaction.completed') {
      const transaction = event.data?.transaction ?? {};
      const virtualAccount = event.data?.virtual_account ?? {};
      const orderStatus = normalizeKatpayStatus(transaction.order_status);
      // Trimmed defensively - a stray leading/trailing space here (from either
      // side) would otherwise cause a silent, permanent match failure below,
      // since `findFirst({ where: { virtualAccountNumber } })` is an exact
      // string match with no normalization of its own.
      // KatPay's examples use strings, but real bank/webhook serializers may
      // emit account numbers and references as numbers. Normalizing before
      // trimming avoids a runtime TypeError that previously prevented credit.
      const rawAccountNumber =
        virtualAccount.account_number ??
        virtualAccount.accountNumber ??
        event.data?.customer?.account_number;
      const accountNumber = rawAccountNumber == null ? undefined : String(rawAccountNumber).trim();
      // Prefer KatPay's own event/transaction id first - see
      // pickKatpayTransactionReference()'s comment above for why
      // `transaction.reference` alone caused a real production incident.
      const reference = pickKatpayTransactionReference(transaction);
      const rawAmountCents = transaction.order_amount_cents ?? transaction.amount_cents;
      const amountKobo =
        rawAmountCents != null
          ? BigInt(Math.round(Number(rawAmountCents)))
          : BigInt(Math.round(Number(transaction.order_amount ?? transaction.amount ?? 0) * 100));

      console.log(
        '[katpay-webhook] virtual_account.payment_received',
        JSON.stringify({ accountNumber, reference, orderStatus, amountKobo: amountKobo.toString() })
      );

      if (['SUCCESS', 'COMPLETED', 'PAID', '1', 'TRUE'].includes(orderStatus ?? '') && accountNumber && reference) {
        // Logged separately from the generic catch below, with the exact
        // accountNumber this webhook reported - if this throws
        // USER_NOT_FOUND_FOR_PAYMENT, compare the accountNumber in THIS log
        // line against the user's actual stored virtualAccountNumber
        // (Admin -> User Wallet Activity, or `SELECT id, "virtualAccountNumber"
        // FROM "User" WHERE "virtualAccountNumber" IS NOT NULL`) to confirm
        // whether it's a genuine mismatch (wrong/stale number saved at
        // provisioning time) versus some other failure entirely.
        try {
          await creditDirectDepositByAccountNumber({
            reference,
            amountKobo,
            accountNumber,
            channel: 'katpay_virtual_account',
            provider: 'katpay'
          });
        } catch (creditError) {
          console.error(
            '[katpay-webhook] FAILED to credit virtual_account.payment_received',
            JSON.stringify({ accountNumber, reference, amountKobo: amountKobo.toString() }),
            creditError
          );
          throw creditError;
        }
      } else {
        console.warn(
          '[katpay-webhook] virtual_account.payment_received not credited - condition not met',
          JSON.stringify({
            accountNumber: accountNumber ?? null,
            reference: reference ?? null,
            orderStatus: orderStatus ?? null,
            reason: !accountNumber
              ? 'missing account_number in payload'
              : !reference
                ? 'missing reference/order_no in payload'
                : 'orderStatus not in accepted list'
          })
        );
      }
    } else if (eventType === 'transfer_payment.completed') {
      // NOTE: KatPay's published docs don't show this event's exact payload shape -
      // this reads the same field names the /v1/transfer-payments response itself
      // uses (merchant_reference/status), which is the most likely shape for the
      // webhook too. Confirm against a real delivered webhook once KatPay sends one
      // and adjust the paths below if it's nested differently.
      const payment = event.data?.transfer_payment ?? event.data ?? {};
      const reference = payment.merchant_reference as string | undefined;

      if (reference) {
        // Same "never trust the webhook payload alone" principle the /paystack
        // handler above follows - re-check directly with KatPay before crediting,
        // rather than trusting event.data.transfer_payment.status as-is. Needs the
        // KatPay uuid, which was stored in the pending Transaction's metadata when
        // /wallet/fund/dynamic created it (see payment-provider.service.ts).
        const pending = await prisma.transaction.findUnique({ where: { reference } });
        const uuid = (pending?.metadata as { provider_reference?: string } | null)?.provider_reference;

        if (uuid) {
          const verified = await katpayService.getTransferPaymentStatus(uuid);
          // Accept both 'success' and 'completed' - see the comment on
          // KatpayTransferPayment['status'] in katpay.service.ts for why.
          if (verified.status === 'success' || verified.status === 'completed') {
            await creditWalletByReference(reference);
          } else if (verified.status === 'failed' || verified.status === 'expired') {
            await markFundingFailed(reference);
          }
          // Any other in-between status (e.g. 'processing') - do nothing, a later
          // webhook delivery or the /fund/verify fallback will resolve it.
        }
      }
    } else {
      // Anything else - including a real KatPay event whose exact name doesn't
      // match either branch above (typos, an undocumented alias, or a payload
      // shaped differently than the docs suggest) - falls through to here
      // completely silently otherwise: KatPay gets its 200 OK, sees the delivery
      // as successful, and never retries, while the deposit is never credited and
      // nothing in the logs ever points at why. Logging the FULL raw event the
      // first time an unrecognized one arrives is the only way to catch that
      // class of bug instead of chasing it blind from a user complaint alone.
      console.warn(
        '[katpay-webhook] unrecognized event_type/event - not credited',
        JSON.stringify({ eventType: eventType ?? null, event })
      );
    }
  } catch (error) {
    console.error('[katpay-webhook] failed to process event', eventType, error);
    // Return non-2xx for a genuine processing failure so KatPay retries delivery.
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  res.sendStatus(200);
});

webhookRoutes.get('/zenithpay', (_req, res) => {
  res.json({
    status: true,
    webhook: 'zenithpay',
    ready: Boolean(env.ZENITHPAY_WEBHOOK_SECRET),
    message: 'POST signed ZenithPay events to this path'
  });
});

/**
 * ZenithPay webhook. Mounted under the same express.raw() as /paystack and /katpay
 * above (see app.ts) - ZenithPay's own sample verification snippet signs the exact
 * raw request bytes, so it must be verified before any JSON parsing happens.
 *
 * Signature scheme, per ZenithPay's own sample PHP verification code:
 *   expected = hex_hmac_sha256(secret, "<timestamp>.<rawBody>")
 * sent as `X-Zenithpay-Timestamp` / `X-Zenithpay-Signature`, with a 300-second
 * tolerance on the timestamp - identical shape to KatPay's X-Katpay-* headers
 * above, just with ZenithPay's own header names.
 *
 * Only one event matters today: a deposit into a user's permanent dedicated
 * virtual account (`"Payment_type": "Dedicated Virtual Account"` in the sample
 * payload ZenithPay sent us). ZenithPay's docs don't expose a GET
 * status-by-reference endpoint to double-check with (unlike KatPay's
 * transfer-payments status check below), so - same as KatPay's own
 * virtual_account.payment_received branch, which has the identical limitation -
 * a verified-signature webhook is the only confirmation available and is
 * trusted directly once the signature passes.
 */
webhookRoutes.post('/zenithpay', async (req, res) => {
  console.log('[zenithpay-webhook] received', {
    contentType: req.header('content-type') ?? null,
    hasSignature: Boolean(req.header('x-zenithpay-signature')),
    hasTimestamp: Boolean(req.header('x-zenithpay-timestamp'))
  });
  const signature = req.header('x-zenithpay-signature');
  const timestamp = req.header('x-zenithpay-timestamp');
  const secret = env.ZENITHPAY_WEBHOOK_SECRET;

  if (!secret) {
    console.warn('[zenithpay-webhook] rejected - ZENITHPAY_WEBHOOK_SECRET not configured');
    // Acknowledge so ZenithPay doesn't retry indefinitely while this is unconfigured;
    // there is no verify-by-reference fallback for this provider (see comment above),
    // so deposits genuinely won't be credited until the secret is set.
    return res.status(200).json({ ok: true, ignored: true, reason: 'Webhook secret not configured' });
  }
  if (!signature || !timestamp) {
    console.warn('[zenithpay-webhook] rejected - missing signature/timestamp');
    return res.status(401).json({ error: 'Missing required headers' });
  }
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    console.warn('[zenithpay-webhook] rejected - stale or invalid timestamp', { rawTimestamp: timestamp });
    return res.status(401).json({ error: 'Invalid or expired timestamp' });
  }

  const rawBody = req.body as Buffer;
  if (!Buffer.isBuffer(rawBody)) {
    console.error('[zenithpay-webhook] rejected - request body was not captured as a raw Buffer', {
      bodyType: typeof rawBody,
      contentType: req.header('content-type') ?? null
    });
    return res.status(400).json({ error: 'Could not read request body' });
  }

  const expectedSignature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  const signatureValid =
    signatureBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

  if (!signatureValid) {
    console.error('[zenithpay-webhook] rejected - signature verification failed', {
      receivedSignatureLength: signatureBuffer.length,
      expectedSignatureLength: expectedBuffer.length,
      bodyByteLength: rawBody.length
    });
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let event: any;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (_parseError) {
    console.error('[zenithpay-webhook] rejected - body is not valid JSON despite passing signature verification', {
      bodyPreview: rawBody.toString('utf8').slice(0, 200)
    });
    return res.status(400).json({ error: 'Malformed JSON body' });
  }

  try {
    const paymentType = String(event.Payment_type ?? event.type ?? '').trim().toLowerCase();

    if (paymentType === 'dedicated virtual account') {
      const details = event.paymentDetails ?? {};
      // Prefer the nested paymentDetails.account_number (the one ZenithPay's sample
      // shows as the full, correct account number) and fall back to the top-level
      // field only if it's missing - ZenithPay's own sample payload had these two
      // disagree (one truncated), so the more specific nested one wins.
      const rawAccountNumber = details.account_number ?? event.accountNumber;
      const accountNumber = rawAccountNumber == null ? undefined : String(rawAccountNumber).trim();
      // transaction_id and orderId were identical in ZenithPay's sample payload;
      // transaction_id is used as the primary idempotency key with orderId as a
      // fallback in case a future delivery omits one of them.
      const reference = event.transaction_id ?? event.orderId;
      const responseCode = String(event.response_code ?? '').trim();
      const status = String(event.status ?? '').trim().toLowerCase();
      // Credit the GROSS amount the payer sent (amountPaid), not settlementAmount -
      // settlementAmount is net of ZenithPay's OWN processing fee, which is a cost to
      // MDL's settlement, not something the customer's wallet should be short-changed
      // for. MDL's own funding fee (WALLET_FUNDING_FEE_PERCENT) is applied separately,
      // same as every other funding channel - see applyFundingFee in wallet.service.ts.
      const rawAmount = details.amountPaid ?? event.amountPaid;
      const amountKobo = rawAmount != null ? BigInt(Math.round(Number(rawAmount) * 100)) : undefined;

      console.log(
        '[zenithpay-webhook] dedicated virtual account deposit',
        JSON.stringify({ accountNumber, reference, responseCode, status, amountKobo: amountKobo?.toString() ?? null })
      );

      if (responseCode === '00' && status === 'success' && accountNumber && reference && amountKobo) {
        try {
          await creditDirectDepositByAccountNumber({
            reference: String(reference),
            amountKobo,
            accountNumber,
            channel: 'zenithpay_virtual_account',
            provider: 'zenithpay'
          });
        } catch (creditError) {
          console.error(
            '[zenithpay-webhook] FAILED to credit dedicated virtual account deposit',
            JSON.stringify({ accountNumber, reference, amountKobo: amountKobo.toString() }),
            creditError
          );
          throw creditError;
        }
      } else {
        console.warn(
          '[zenithpay-webhook] deposit not credited - condition not met',
          JSON.stringify({
            accountNumber: accountNumber ?? null,
            reference: reference ?? null,
            responseCode: responseCode || null,
            status: status || null,
            hasAmount: Boolean(amountKobo)
          })
        );
      }
    } else {
      // Logged in full the first time an unrecognized Payment_type/type arrives -
      // same reasoning as the katpay handler's equivalent branch above: a silent
      // 200 here with nothing logged would hide a real event this code just
      // doesn't know how to act on yet.
      console.warn('[zenithpay-webhook] unrecognized Payment_type - not credited', JSON.stringify({ paymentType, event }));
    }
  } catch (error) {
    console.error('[zenithpay-webhook] failed to process event', error);
    // Return non-2xx for a genuine processing failure so ZenithPay retries delivery.
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  res.sendStatus(200);
});

/**
 * One-time handshake Meta sends when you register this URL in the App Dashboard.
 * No body involved, so mounting under the raw-body parser above is harmless.
 */
webhookRoutes.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && env.WHATSAPP_VERIFY_TOKEN && token === env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

/**
 * Inbound WhatsApp messages. Mounted under the same express.raw() as /paystack
 * above (see app.ts) because, exactly like Paystack, Meta's X-Hub-Signature-256
 * is computed over the exact raw request bytes - parsing first would make the
 * signature check unreliable.
 */
webhookRoutes.post('/whatsapp', async (req, res) => {
  const signatureHeader = req.header('x-hub-signature-256');
  if (!env.WHATSAPP_APP_SECRET || !signatureHeader) {
    return res.sendStatus(400);
  }

  const rawBody = req.body as Buffer;
  const expectedSignature =
    'sha256=' + crypto.createHmac('sha256', env.WHATSAPP_APP_SECRET).update(rawBody).digest('hex');

  if (
    signatureHeader.length !== expectedSignature.length ||
    !crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expectedSignature))
  ) {
    return res.sendStatus(401);
  }

  // Meta expects a fast 200 regardless of what we do with the payload, and retries
  // aggressively on non-2xx - respond immediately so a slow provider call downstream
  // can never cause a duplicate delivery on top of the idempotency key already in place.
  res.sendStatus(200);

  try {
    const payload = JSON.parse(rawBody.toString('utf8'));
    const entries = payload?.entry ?? [];

    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        const messages = change.value?.messages ?? [];
        for (const msg of messages) {
          const from = msg.from as string; // E.164 without a leading '+'
          const text: string =
            msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? '';
          if (!from || !text) continue;

          const reply = await advanceSession(from, text, msg.id);
          await sendWhatsAppText(from, reply);
        }
      }
    }
  } catch (error) {
    console.error('[whatsapp-webhook] failed to process inbound message', error);
  }
});

async function sendWhatsAppText(to: string, body: string) {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
    console.error('[whatsapp-webhook] WHATSAPP_TOKEN/WHATSAPP_PHONE_NUMBER_ID not configured, cannot reply');
    return;
  }

  const response = await fetch(
    `https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } })
    }
  );

  if (!response.ok) {
    console.error('[whatsapp-webhook] failed to send reply', response.status, await response.text());
  }
}
