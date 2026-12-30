import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { prisma } from '../lib/prisma.js';
import type {
  TechhubAsyncStatusResult,
  TechhubAsyncSubmitResult,
  TechhubSlipResult,
  TechhubSlipTier,
  TechhubBvnTier
} from './techhub.service.js';
import type { NormalizedProviderResponse } from './provider-types.js';
import type { DataPlan } from './data-plans.data.js';
import { dataPlanPricingService } from './data-plan-pricing.service.js';

const PROVIDER = 'ktech';
export type KtechNinSlipTier = TechhubSlipTier | 'information';

/**
 * Mirrors ProviderBalanceStatus.upsert in bilalsadasub.service.ts - keeps
 * the admin's "Provider Ledger" page (ProviderBalanceStatus, surfaced via
 * getProviderLedgerSummaries() in provider-ledger.service.ts) showing a
 * live K-Tech balance next to Alrahuz/BilalSadaSub/Techhub's, instead of
 * "— not checked yet" forever. Called both after every successful slip/data/
 * airtime purchase (K-Tech's own `balance_after` in the response, when
 * present) and on-demand from the admin "Refresh live balance" button (see
 * refreshWalletBalance() below).
 */
async function recordKtechBalance(rawBalance: unknown) {
  const balance =
    typeof rawBalance === 'number' ? rawBalance : typeof rawBalance === 'string' ? Number(rawBalance) : undefined;
  if (balance === undefined || !Number.isFinite(balance)) return null;
  return prisma.providerBalanceStatus.upsert({
    where: { provider: PROVIDER },
    create: { provider: PROVIDER, lastKnownBalance: balance },
    update: { lastKnownBalance: balance }
  });
}

/**
 * K-Tech Solutions ("MAJOR DATA-LINK") — a second NIN/BVN identity
 * verification provider, documented at
 * https://k-tech.com.ng/partner-docs. Same role as
 * techhub.service.ts (both are picked between via
 * PricingSettings.identityVerificationProvider, see
 * verification.service.ts), deliberately returning the exact same
 * `TechhubSlipResult` shape so either provider is a drop-in replacement for
 * the other from the caller's point of view.
 *
 * Documented request/response shape (all endpoints, per the docs):
 *   Auth:     header "X-API-Key: <key>" on every request.
 *   Idempotency: header "Idempotency-Key" required on every purchase/submit
 *     endpoint (8-128 chars, unique per order on our side - re-sending the
 *     exact same request with the same key never charges twice). We reuse
 *     our own internal transaction reference for this, so a retried request
 *     on our side is automatically idempotent on K-Tech's side too.
 *   Success:  {"status": true, "message": "...", "data": {"reference": "...",
 *              "balance_after": ..., "pdf_base64": "..."}}
 *   Failure:  {"status": false, "message": "...", "code": "..."}
 *
 * SCOPE NOTE: the docs only showed full parameter tables + response
 * examples for NIN-by-NIN and NIN-by-phone. BVN slip's parameter table
 * wasn't visible in what was captured, so `bvn`+`tier` below is inferred
 * from the same pattern every other tiered endpoint here uses - confirm
 * against the live docs (Authentication tab expanded, "BVN Slips" section)
 * before relying on it in production. NIN-by-demographic, BVN Retrieval,
 * and Delinking continue to use Techhub because their K-Tech request bodies
 * were not captured. The documented NIN Validation, Personalization, and
 * IPE Clearance endpoints are implemented below.
 *
 * The API base URL is https://k-tech.com.ng/api/v1. Override it with
 * KTECH_BASE_URL only when deploying against a different environment.
 */


/**
 * Provider error text is written for the integrator, not the customer: e.g.
 * "Missing required parameters: api_key and/or nin" is what K-Tech returned for
 * a NIN-by-phone request, and it was shown verbatim in the customer's browser.
 * Anything that talks about keys/credentials/parameters/auth is replaced with a
 * neutral message; the raw text is still logged and kept in `raw` for support.
 */
const INTERNAL_PROVIDER_MESSAGE = /api[\s_-]?key|missing required|required parameter|unauthori[sz]ed|forbidden|invalid (key|token|credentials)|authenticat|x-api|idempotency/i;
export const PROVIDER_UNAVAILABLE_MESSAGE =
  'The verification service could not process this request right now. You have not been charged - please try again shortly.';

export function userSafeProviderMessage(message: string | undefined, fallback: string): string {
  if (!message) return fallback;
  return INTERNAL_PROVIDER_MESSAGE.test(message) ? PROVIDER_UNAVAILABLE_MESSAGE : message;
}

type KtechResponse = {
  status?: boolean;
  message?: string;
  code?: string;
  data?: {
    reference?: string;
    balance_after?: number;
    pdf_base64?: string;
    pdf_url?: string;
    user_data?: Record<string, unknown>;
    [key: string]: unknown;
  };
};

function mockPdfBase64() {
  return Buffer.from('%PDF-1.4\n% MAJOR DATA-LINK mock slip - MOCK_KTECH is on\n').toString('base64');
}

const KTECH_SUCCESS_STATUSES = new Set([
  'success', 'successful', 'completed', 'complete', 'done', 'approved',
  'processed', 'resolved', 'verified', 'cleared', 'ready', 'available', 'finished'
]);
const KTECH_FAILED_STATUSES = new Set([
  'failed', 'failure', 'rejected', 'declined', 'error', 'cancelled', 'canceled', 'reversed', 'refunded'
]);

export type KtechAccount = 'legacy' | 'nin' | 'nin_fallback' | 'nimc_personalization' | 'bvn' | 'async' | 'ipe' | 'validation' | 'personalization' | 'vtu';

export class KtechService {
  constructor(private readonly account: KtechAccount = 'async') {}

  private baseUrl() {
    return env.KTECH_BASE_URL.replace(/\/$/, '');
  }

  private apiKey() {
    const accountKey = this.account === 'nin' ? (env.NIMC_AGGREGATOR_NIN_API_KEY || env.KTECH_NIN_API_KEY)
      : this.account === 'nin_fallback' ? env.KTECH_VERIFICATIONS_NIN_API_KEY
      : this.account === 'nimc_personalization' ? env.NIMC_AGGREGATOR_PERSONALIZATION_API_KEY
      : this.account === 'bvn' ? (env.KTECH_VERIFICATIONS_BVN_API_KEY || env.KTECH_BVN_API_KEY)
        : this.account === 'async' ? (env.KTECH_VERIFICATIONS_ASYNC_API_KEY || env.KTECH_ASYNC_API_KEY)
          : this.account === 'ipe' ? (env.NIMC_AGGREGATOR_IPE_API_KEY || env.KTECH_IPE_API_KEY)
            : this.account === 'validation' ? (env.NIMC_AGGREGATOR_VALIDATION_API_KEY || env.KTECH_VALIDATION_API_KEY)
              : this.account === 'personalization' ? (env.KTECH_VERIFICATIONS_PERSONALIZATION_API_KEY || env.KTECH_PERSONALIZATION_API_KEY)
                : this.account === 'vtu' ? (env.KTECH_VERIFICATIONS_VTU_API_KEY || env.KTECH_VTU_API_KEY)
              : undefined;
    const key = accountKey || (this.account === 'legacy' ? env.KTECH_API_KEY : undefined);
    if (!key) throw new ApiError(500, `K-Tech ${this.account} account is not configured`, 'KTECH_NOT_CONFIGURED');
    return key;
  }

  private partnerWalletApiKeys() {
    const keys = this.account === 'async'
      ? [env.KTECH_VERIFICATIONS_ASYNC_API_KEY || env.KTECH_ASYNC_API_KEY, env.KTECH_API_KEY,
        env.KTECH_VERIFICATIONS_BVN_API_KEY || env.KTECH_BVN_API_KEY,
        env.KTECH_VERIFICATIONS_PERSONALIZATION_API_KEY || env.KTECH_PERSONALIZATION_API_KEY,
        env.KTECH_VERIFICATIONS_VTU_API_KEY || env.KTECH_VTU_API_KEY, env.KTECH_VERIFICATIONS_NIN_API_KEY]
      : [this.apiKey()];
    const uniqueKeys = [...new Set(keys.filter((key): key is string => Boolean(key)))];
    if (uniqueKeys.length === 0) throw new ApiError(500, 'K-Tech verification account is not configured', 'KTECH_NOT_CONFIGURED');
    return uniqueKeys;
  }

  assertConfigured() {
    this.apiKey();
  }

  /** Wallet endpoints shared by K-Tech accounts. The account-specific API key
   * is selected by this service instance, so NIN and verification wallets do
   * not accidentally read or fund the VTU wallet. */
  async getPartnerWalletBalance(): Promise<{ balance: number | null; raw: unknown }> {
    // Wallet balance belongs to the K-Tech verification partner account, not
    // to one particular service. If the async key is inactive, try the other
    // configured keys for this same account before reporting an auth failure.
    const uniqueKeys = this.partnerWalletApiKeys();
    let lastMessage = 'K-Tech could not return this account balance.';
    let lastBody: KtechResponse = {};
    for (const key of uniqueKeys) {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl()}/wallet/balance`, {
          headers: { 'X-API-Key': key },
          signal: AbortSignal.timeout(20_000)
        });
      } catch {
        throw new ApiError(502, 'Could not reach the K-Tech account. Try again shortly.', 'KTECH_WALLET_UNAVAILABLE');
      }
      const body = (await response.json().catch(() => ({}))) as KtechResponse;
      if (response.ok && body.status !== false) {
        const data = (body.data ?? {}) as Record<string, unknown>;
        const rawBalance = data.balance ?? data.wallet_balance;
        const balance = typeof rawBalance === 'number' ? rawBalance : typeof rawBalance === 'string' ? Number(rawBalance) : NaN;
        return { balance: Number.isFinite(balance) ? balance : null, raw: body };
      }
      lastMessage = body.message ?? lastMessage;
      lastBody = body;
      const inactiveKey = /api\s*key.{0,24}(?:not active|inactive|disabled)|(?:not active|inactive|disabled).{0,24}api\s*key/i.test(lastMessage);
      if (!inactiveKey || key === uniqueKeys[uniqueKeys.length - 1]) {
        throw new ApiError(502, lastMessage, 'KTECH_WALLET_BALANCE_FAILED');
      }
    }
    throw new ApiError(502, lastBody.message ?? lastMessage, 'KTECH_WALLET_BALANCE_FAILED');
  }

  async createPartnerFundingAccount(idempotencyKey: string): Promise<Record<string, unknown>> {
    const keys = this.partnerWalletApiKeys();
    let message = 'K-Tech could not create funding instructions.';
    for (const [index, key] of keys.entries()) {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl()}/wallet/funding-account`, {
          method: 'POST',
          headers: { 'X-API-Key': key, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
          body: '{}',
          signal: AbortSignal.timeout(30_000)
        });
      } catch {
        throw new ApiError(502, 'Could not reach K-Tech to create funding instructions.', 'KTECH_FUNDING_UNAVAILABLE');
      }
      const body = (await response.json().catch(() => ({}))) as KtechResponse;
      if (response.ok && body.status === true) return (body.data ?? {}) as Record<string, unknown>;
      message = body.message ?? message;
      const inactiveKey = /api\s*key.{0,24}(?:not active|inactive|disabled)|(?:not active|inactive|disabled).{0,24}api\s*key/i.test(message);
      if (!inactiveKey || index === keys.length - 1) {
        throw new ApiError(502, message, 'KTECH_FUNDING_FAILED');
      }
    }
    throw new ApiError(502, message, 'KTECH_FUNDING_FAILED');
  }

  private async requestNinSubscription(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: Record<string, unknown>; idempotencyKey?: string } = {}
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method,
        headers: {
          'X-API-Key': this.apiKey(),
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {})
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(30_000)
      });
    } catch {
      throw new ApiError(502, 'Could not reach the NIMC Aggregator API. Try again shortly.', 'KTECH_SUBSCRIPTION_UNAVAILABLE');
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || body.status === false) {
      const message = typeof body.message === 'string' ? body.message : 'NIMC Aggregator API request failed.';
      throw new ApiError(502, message, 'KTECH_SUBSCRIPTION_REQUEST_FAILED');
    }
    return body;
  }

  getNinSubscriptionPlan() {
    return this.requestNinSubscription('GET', '/subscriptions');
  }

  createNinSubscriptionCheckout(idempotencyKey: string, businessOwnerBvn: string) {
    // K-Tech selects the assigned plan. For merchants without online checkout,
    // its live response instructs us to provide the business owner's BVN so it
    // can request the ZenithPay dedicated virtual account. Never send a plan ID.
    return this.requestNinSubscription('POST', '/subscriptions/checkout', {
      body: { bvn: businessOwnerBvn },
      idempotencyKey
    });
  }

  checkNinSubscriptionPayment(reference: string) {
    return this.requestNinSubscription('GET', `/subscriptions/checkout/${encodeURIComponent(reference)}`);
  }

  async ninByNin(nin: string, tier: KtechNinSlipTier, idempotencyKey: string) {
    return this.postSlip('/verification/nin/by-nin', { nin, tier }, idempotencyKey);
  }

  async ninByPhone(phone: string, tier: TechhubSlipTier, idempotencyKey: string) {
    return this.postSlip('/verification/nin/by-phone', { phone, tier }, idempotencyKey);
  }

  async ninPersonalInformation(input: { nin?: string; phone?: string }, idempotencyKey: string) {
    if ((!input.nin && !input.phone) || (input.nin && input.phone)) {
      throw new ApiError(422, 'Provide either an NIN or a phone number for the Personal Information Slip.', 'INVALID_PERSONAL_INFO_LOOKUP');
    }
    return this.postSlip('/verification/nin/personal-info', input, idempotencyKey);
  }

  async bvnSlip(bvn: string, tier: TechhubBvnTier, idempotencyKey: string) {
    return this.postSlip('/verification/bvn/slip', { bvn, tier }, idempotencyKey);
  }

  // K-Tech's async NIN endpoints accept a request and return a ticket_id.
  // Poll the matching endpoint with that ticket until it resolves.
  async submitNinValidation(nin: string, validationType: string | undefined, idempotencyKey: string) {
    return this.postAsync(
      '/verification/nin/validation',
      { nin, ...(validationType ? { validation_type: validationType } : {}) },
      idempotencyKey
    );
  }

  async checkNinValidation(ticketId: string) {
    return this.getAsync('/verification/nin/validation', ticketId);
  }

  async submitPersonalization(trackingId: string, idempotencyKey: string) {
    return this.postAsync('/verification/nin/personalization', { tracking_id: trackingId }, idempotencyKey);
  }

  async checkPersonalization(ticketId: string) {
    return this.getAsync('/verification/nin/personalization', ticketId);
  }

  // BVN retrieval by phone number. The request enters K-Tech's admin queue and
  // returns a ticket_id, polled via /verification/bvn/retrieval/:ticketId.
  async submitBvnRetrieval(
    input: { first_name: string; last_name: string; phone_number: string },
    idempotencyKey: string
  ) {
    return this.postAsync('/verification/bvn/retrieval', input, idempotencyKey);
  }

  async checkBvnRetrieval(ticketId: string) {
    return this.getAsync('/verification/bvn/retrieval', ticketId);
  }

  async submitIpeClearance(trackingId: string, idempotencyKey: string) {
    return this.postAsync('/verification/nin/ipe-clearance', { tracking_id: trackingId }, idempotencyKey);
  }

  async submitTinGeneration(body: Record<string, unknown>, idempotencyKey: string) {
    if (env.MOCK_KTECH) {
      return { ok: true, reference: `MOCK-TIN-${Date.now()}`, message: 'TIN generation request queued (mock)', raw: { mock: true } };
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}/identity/tin-generation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey(),
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000)
      });
    } catch (error) {
      console.error('[ktech] network error calling /identity/tin-generation:', error);
      return { ok: false, message: 'Could not reach K-Tech. The request may still have been accepted; check its status before retrying.', raw: null };
    }
    const payload = await response.json().catch(() => ({})) as KtechResponse;
    const data = (payload.data ?? {}) as Record<string, unknown>;
    if (typeof data.balance_after === 'number') {
      void recordKtechBalance(data.balance_after).catch((error) => console.error('[ktech-balance] failed to record post-TIN balance:', error));
    }
    const reference = typeof data.reference === 'string' ? data.reference : undefined;
    if (!response.ok || payload.status !== true || !reference) {
      console.error(`[ktech] TIN generation submit failed (http=${response.status}):`, JSON.stringify(payload));
      return { ok: false, message: userSafeProviderMessage(payload.message, `K-Tech rejected the TIN request (HTTP ${response.status}).`), raw: payload };
    }
    return { ok: true, reference, message: payload.message ?? 'TIN generation request queued', raw: payload };
  }

  async submitIdentityRequest(path: '/identity/jamb' | '/identity/cac', body: Record<string, unknown>, idempotencyKey: string): Promise<TechhubAsyncSubmitResult> {
    if (env.MOCK_KTECH) return { ok: true, ticketId: `MOCK-KTECH-${Date.now()}`, message: 'Request submitted (mock)', raw: { mock: true } };
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey(), 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000)
      });
    } catch (error) {
      console.error(`[ktech] network error calling ${path}:`, error);
      return { ok: false, message: 'Could not reach K-Tech. The request may still have been accepted; check status before retrying.', raw: null };
    }
    const payload = await response.json().catch(() => ({})) as KtechResponse;
    const reference = typeof payload.data?.reference === 'string' ? payload.data.reference : undefined;
    if (typeof payload.data?.balance_after === 'number') {
      void recordKtechBalance(payload.data.balance_after).catch((error) => console.error('[ktech-balance] failed to record identity request balance:', error));
    }
    if (!response.ok || payload.status !== true || !reference) {
      console.error(`[ktech] identity request failed (path=${path}, http=${response.status}):`, JSON.stringify(payload));
      return { ok: false, message: userSafeProviderMessage(payload.message, `K-Tech rejected the request (HTTP ${response.status}).`), raw: payload };
    }
    return { ok: true, ticketId: reference, message: payload.message ?? 'Request submitted', raw: payload };
  }

  async checkIdentityRequest(reference: string): Promise<TechhubAsyncStatusResult> {
    return this.getAsync('/identity/requests', reference);
  }

  async checkIpeClearance(ticketId: string) {
    return this.getAsync('/verification/nin/ipe-clearance', ticketId);
  }

  private async postSlip(path: string, body: Record<string, unknown>, idempotencyKey: string): Promise<TechhubSlipResult> {
    if (env.MOCK_KTECH) {
      return {
        ok: true,
        message: 'PDF generated successfully (mock)',
        userData: { first_name: 'JOHN', last_name: 'DOE', gender: 'MALE', ...body },
        pdfBase64: mockPdfBase64(),
        raw: { mock: true }
      };
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey(),
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000)
      });
    } catch (error) {
      console.error(`[ktech] network error calling ${path}:`, error);
      // Our 45s timeout firing means K-Tech may still have produced the slip -
      // refunding here is how a customer ended up charged-by-provider but shown
      // "failed". Keep it pending; only a plain connection failure is a safe refund.
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (timedOut) {
        return { ok: false, ambiguous: true, message: 'The provider is taking longer than usual and may still complete this request. It will appear under Recent requests - please do not submit it again yet.', raw: null };
      }
      return { ok: false, message: 'Could not reach the verification provider - please try again shortly', raw: null };
    }

    const data = (await response.json().catch(() => ({}))) as KtechResponse;

    if (!response.ok && (response.status >= 500 || response.status === 408) && (data as { status?: unknown }).status !== false) {
      console.error(`[ktech] gateway/server error on slip lookup (path=${path}, http=${response.status}) - outcome unknown, leaving pending`);
      return { ok: false, ambiguous: true, message: 'The provider is taking longer than usual and may still complete this request. It will appear under Recent requests - please do not submit it again yet.', raw: data };
    }

    if (!response.ok || data.status !== true) {
      // `sentFields` = the NAMES of the body fields we sent (never values, they are personal data).
      // When K-Tech complains about a missing parameter this shows at a glance whether we sent it.
      console.error(`[ktech] slip lookup failed (path=${path}, http=${response.status}, sentFields=${Object.keys(body).join(',')}):`, JSON.stringify(data));
      return {
        ok: false,
        message: userSafeProviderMessage(data.message, `Verification provider returned HTTP ${response.status}`),
        raw: data
      };
    }

    if (typeof data.data?.balance_after === 'number') {
      void recordKtechBalance(data.data.balance_after).catch((error) =>
        console.error('[ktech-balance] failed to record post-slip balance:', error)
      );
    }

    return {
      ok: true,
      message: data.message ?? 'PDF generated successfully',
      // The one response example the docs showed (NIN by NIN/by phone) did
      // not include `user_data` at all - only reference/balance_after/
      // pdf_base64. Passed through if K-Tech does include it (BVN slip or a
      // fuller response than the doc excerpt showed); the in-app slip
      // preview (DigitalSlipPreview) simply shows the PDF-download action
      // instead of the name/photo card when it's absent, same as it already
      // does for any Techhub response with no user_data.
      userData: data.data?.user_data,
      pdfBase64: data.data?.pdf_base64,
      pdfUrl: data.data?.pdf_url,
      raw: data
    };
  }

  private async postAsync(
    path: string,
    body: Record<string, unknown>,
    idempotencyKey: string
  ): Promise<TechhubAsyncSubmitResult> {
    if (env.MOCK_KTECH) {
      return { ok: true, ticketId: `MOCK-KTECH-${Date.now()}`, message: 'Request submitted successfully (mock)', raw: { mock: true } };
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey(),
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify(body)
      });
    } catch (error) {
      console.error(`[ktech] network error calling ${path}:`, error);
      return { ok: false, message: 'Could not reach the verification provider - please try again shortly', raw: null };
    }

    const data = (await response.json().catch(() => ({}))) as KtechResponse;
    if (typeof data.data?.balance_after === 'number') {
      void recordKtechBalance(data.data.balance_after).catch((error) =>
        console.error('[ktech-balance] failed to record post-submit balance:', error)
      );
    }

    const ticketId = typeof data.data?.ticket_id === 'string' ? data.data.ticket_id : undefined;
    if (!response.ok || data.status !== true || !ticketId) {
      console.error(`[ktech] async submit failed (path=${path}, http=${response.status}):`, JSON.stringify(data));
      return { ok: false, message: userSafeProviderMessage(data.message, `Verification provider returned HTTP ${response.status}`), raw: data };
    }

    return { ok: true, ticketId, message: data.message ?? 'Request submitted successfully', raw: data };
  }

  private async getAsync(path: string, ticketId: string): Promise<TechhubAsyncStatusResult> {
    if (env.MOCK_KTECH) {
      return { ticketId, status: 'success', response: { note: 'Auto-approved - MOCK_KTECH is on' }, raw: { mock: true } };
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}/${encodeURIComponent(ticketId)}`, {
        headers: { 'X-API-Key': this.apiKey() }
      });
    } catch (error) {
      console.error(`[ktech] network error checking ${path} (ticket=${ticketId}):`, error);
      throw new ApiError(502, 'Could not reach the verification provider - please try again shortly', 'KTECH_STATUS_UNAVAILABLE');
    }

    const data = (await response.json().catch(() => ({}))) as KtechResponse;
    const payload = (data.data ?? {}) as Record<string, unknown>;
    const rawStatus = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
    if (!response.ok || data.status !== true || !rawStatus) {
      console.error(`[ktech] async status check failed (path=${path}, http=${response.status}):`, JSON.stringify(data));
      throw new ApiError(response.status >= 400 ? response.status : 502, data.message ?? 'Could not check request status', 'KTECH_STATUS_FAILED');
    }

    // Success words are matched on the exact string K-Tech sends. Anything not
    // listed stays 'pending' (never treated as a failure), and is logged below so
    // the real vocabulary can be added here from evidence rather than guesswork.
    const status = KTECH_SUCCESS_STATUSES.has(rawStatus)
      ? 'success'
      : KTECH_FAILED_STATUSES.has(rawStatus)
        ? 'failed'
        : 'pending';
    if (status === 'pending') {
      console.info(`[ktech] ${path} still pending (ticket=${ticketId}, providerStatus=${rawStatus}, keys=${Object.keys(payload).join(',')})`);
    }
    const nestedResponse = payload.response && typeof payload.response === 'object' && !Array.isArray(payload.response)
      ? payload.response
      : payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
        ? payload.result
        : {};
    const responseData = { ...payload, ...(nestedResponse as Record<string, unknown>) };
    return {
      ticketId: typeof payload.ticket_id === 'string' ? payload.ticket_id : ticketId,
      status,
      response: responseData as Record<string, unknown>,
      raw: data
    };
  }
}

export const ktechService = new KtechService('async');
export const ktechPersonalizationService = new KtechService('personalization');
export const ktechNinService = new KtechService('nin');
export const ktechNimcPersonalizationService = new KtechService('nimc_personalization');
export const ktechNinFallbackService = new KtechService('nin_fallback');
export const ktechBvnService = new KtechService('bvn');
export const ktechIpeService = new KtechService('ipe');
export const ktechValidationService = new KtechService('validation');
export const ktechAsyncService = ktechService;

// ---- Data & Airtime ----
//
// Same admin-switchable role as bilalsadasub.service.ts/provider.service.ts
// (Alrahuz) for these two - see activeDataAirtimeProvider() in
// vtu.routes.ts, which now also accepts 'ktech'.
//
// CONFIDENCE NOTE - read before relying on this in production: the docs
// captured a full curl example + parameter names for the *request* side of
// Buy Data (`{"network":"MTN","plan_id":"mtn-1gb-30d","phone":"..."}`), so
// buyData()/buyAirtime() below are on solid ground. The *response* body for
// a data/airtime purchase specifically was never shown (only NIN slip
// responses were) - normalize() below assumes it follows the same
// {status,message,data:{...}} envelope documented as universal ("All API
// responses share a consistent shape"), which is a safe bet, but the exact
// field names inside `data` (balance/cost reporting fields in particular)
// aren't confirmed. List Data Plan Categories and List Data Plans
// (GET /data/plans/:network[/categories]) were shown only as bare endpoint
// entries - no parameter table, no response example was captured at all -
// so fetchLiveDataPlans()/getDataPlanCategories() below are a best-effort
// guess at typical field names (plan_id/id, plan_name/name, amount/price,
// validity/duration), same spirit as validateSmartcard()/validateMeter()
// above for BilalSadaSub. Test each of these three against the real API
// (or re-check the docs with those accordions expanded) before switching
// PricingSettings.dataAirtimeProvider to 'ktech' in production - a field
// name mismatch here fails safely (empty plan list / a clear error), it
// just won't silently produce wrong data.

type KtechListResponse = { status?: boolean; message?: string; data?: unknown };

async function ktechRequest(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: Record<string, unknown>; idempotencyKey?: string } = {}
): Promise<KtechListResponse> {
  const key = env.KTECH_VERIFICATIONS_VTU_API_KEY || env.KTECH_VTU_API_KEY;
  if (!key) throw new ApiError(500, 'K-Tech VTU account is not configured', 'KTECH_NOT_CONFIGURED');
  const headers: Record<string, string> = { 'X-API-Key': key };
  if (options.body) {
    headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  }
  const response = await fetch(`${env.KTECH_BASE_URL.replace(/\/$/, '')}${path}`, {
    method,
    headers,
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });
  return (await response.json().catch(() => ({}))) as KtechListResponse;
}

function normalizePurchase(body: KtechListResponse): NormalizedProviderResponse {
  const data = (body.data ?? {}) as Record<string, unknown>;
  const success = body.status === true;
  return {
    status: success,
    providerRef: typeof data.reference === 'string' ? data.reference : undefined,
    message: body.message ?? (success ? 'Transaction processed' : 'Transaction failed')
    // No costKobo here on purpose - K-Tech's docs never showed a
    // balance-BEFORE figure for a purchase response (only balance_after, in
    // the NIN slip example), so there's no reliable delta to compute an
    // actual cost from. Left undefined ("unknown", not "free" - see the
    // identical note on NormalizedProviderResponse.costKobo);
    // processProviderPurchase falls back to the config-based estimate
    // (plan.providerAmount) it already has for data, and stays null for
    // airtime, same as every other provider without a delta available.
  };
}

async function fetchLiveDataPlans(network: string): Promise<DataPlan[]> {
  const body = await ktechRequest('GET', `/data/plans/${encodeURIComponent(network.toUpperCase())}`);
  const rows = Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : [];
  if (body.status !== true || !Array.isArray(body.data)) {
    console.error('[ktech] unexpected data-plans response shape', { network, body });
  }
  return rows.map((row) => ({
    id: String(row.plan_id ?? row.id ?? ''),
    networkId: 0, // K-Tech addresses networks by name (e.g. "MTN"), not a numeric ID - never read for this provider.
    name: String(row.plan_name ?? row.name ?? row.title ?? 'Data plan'),
    amount: Number(row.amount ?? row.price ?? 0),
    validity: String(row.validity ?? row.duration ?? '30 days')
  })).filter((plan) => plan.id && plan.amount > 0);
}

const planCache = new Map<string, { expiresAt: number; plans: Awaited<ReturnType<typeof dataPlanPricingService.applyPricing>> }>();
const CACHE_MS = 15 * 60 * 1000;

async function getAllDataPlans(network: string) {
  const key = network.toUpperCase();
  const cached = planCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.plans;

  const rawPlans = await fetchLiveDataPlans(network);
  console.log(`[ktech] ${key}: ${rawPlans.length} plan(s) loaded`);
  const priced = await dataPlanPricingService.applyPricing(rawPlans, key, PROVIDER);
  planCache.set(key, { expiresAt: Date.now() + CACHE_MS, plans: priced });
  return priced;
}

export async function getDataPlans(network: string, category?: string) {
  const plans = await getAllDataPlans(network);
  if (!category) return plans;
  const normalized = category.trim().toUpperCase();
  return plans.filter((plan) => (plan.planType ?? '').toUpperCase() === normalized);
}

export async function getDataPlanCategories(network: string) {
  const body = await ktechRequest('GET', `/data/plans/${encodeURIComponent(network.toUpperCase())}/categories`);
  if (body.status === true && Array.isArray(body.data)) {
    // Defensive against either shape: a plain string list, or objects like
    // { category, count } (the latter matches what this app's own
    // /data/plans/:network/categories endpoint returns for BilalSadaSub -
    // see getDataPlanCategories in bilalsadasub.service.ts - a reasonable
    // guess for K-Tech's own dashboard to follow the same convention).
    const rows = body.data as unknown[];
    if (rows.every((row) => typeof row === 'string')) {
      return (rows as string[]).map((category) => ({ category, count: 0 }));
    }
    return (rows as Record<string, unknown>[])
      .map((row) => ({ category: String(row.category ?? row.name ?? ''), count: Number(row.count ?? 0) }))
      .filter((row) => row.category);
  }
  // Endpoint shape didn't match what we guessed - fall back to deriving
  // categories from the full plan list client-side, same approach
  // bilalsadasub.service.ts uses (see BILAL_CATEGORY_ORDER/getDataPlanCategories
  // there), so the category filter still works even if the dedicated
  // categories endpoint's response shape turns out to differ from this guess.
  const plans = await getAllDataPlans(network);
  const counts = new Map<string, number>();
  for (const plan of plans) {
    const type = plan.planType?.trim();
    if (!type) continue;
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([category, count]) => ({ category, count }));
}

export async function getDataPlan(network: string, planId: string) {
  const plans = await getAllDataPlans(network);
  const plan = plans.find((p) => p.id === planId);
  if (!plan) throw new ApiError(404, 'Data plan not found', 'PLAN_NOT_FOUND');
  return plan;
}

export async function buyData(input: { network: string; phone: string; planId: string; reference: string }) {
  if (env.MOCK_KTECH) {
    return { status: true, message: 'Transaction processed (mock)', providerRef: input.reference } satisfies NormalizedProviderResponse;
  }
  const body = await ktechRequest('POST', '/data/purchase', {
    body: { network: input.network.toUpperCase(), plan_id: input.planId, phone: input.phone },
    idempotencyKey: input.reference
  });
  return normalizePurchase(body);
}

export async function buyAirtime(input: { network: string; phone: string; amount: number; reference: string }) {
  if (env.MOCK_KTECH) {
    return { status: true, message: 'Transaction processed (mock)', providerRef: input.reference } satisfies NormalizedProviderResponse;
  }
  // Buy Airtime's parameter table wasn't captured in the docs (only the bare
  // endpoint entry was) - this mirrors Buy Data's confirmed shape
  // (network/phone + the type-specific field, here `amount` instead of
  // `plan_id`), which is the standard shape for this kind of API. Confirm
  // against the live docs before relying on it.
  const body = await ktechRequest('POST', '/airtime/purchase', {
    body: { network: input.network.toUpperCase(), phone: input.phone, amount: input.amount },
    idempotencyKey: input.reference
  });
  return normalizePurchase(body);
}

// ---- Wallet & Funding ----
//
// Backs the "K-Tech Solutions — Wallet" section on the admin Provider
// Ledger page (see admin/provider-ledger.ts). Per the docs: "Every purchase
// debits your partner wallet directly - fund it via a permanent virtual
// account or a one-off Exact Transfer."
//
// CONFIDENCE NOTE: GET /wallet/balance was a documented endpoint (seen as a
// bare "GET /wallet/balance" entry), but its response body was never
// captured, so getWalletBalance() below guesses the balance lives at
// `data.balance` (a number or numeric string) - the same shape convention
// every other confirmed K-Tech response uses for numeric wallet figures
// (`data.balance_after` on a slip purchase). POST /wallet/funding-account
// and POST /wallet/fund/dynamic were seen only as bare endpoint entries too
// - no parameter table or response example at all - so their exact request
// body (especially fund/dynamic's amount field name) and response field
// names (account_number/bank_name/etc.) are unconfirmed guesses. Because of
// that, requestFundingInstructions() below returns the ENTIRE raw `data`
// object rather than picking out named fields, and the admin page renders
// whatever comes back generically (label: value rows) - so even if the
// guessed field names are wrong, nothing returned by K-Tech is hidden from
// the admin acting on it. Confirm against the live docs before depending on
// specific field names here.

export async function getWalletBalance(): Promise<{ balance: number | null; raw: unknown }> {
  const body = await ktechRequest('GET', '/wallet/balance');
  const data = (body.data ?? {}) as Record<string, unknown>;
  const rawBalance = data.balance ?? data.wallet_balance;
  const balance = typeof rawBalance === 'number' ? rawBalance : typeof rawBalance === 'string' ? Number(rawBalance) : undefined;
  return { balance: balance !== undefined && Number.isFinite(balance) ? balance : null, raw: body };
}

/** GET /wallet/balance, then persists the result to ProviderBalanceStatus
 *  (see recordKtechBalance above) so the admin ledger page reflects it
 *  immediately - used by the "Refresh live balance" button. */
export async function refreshWalletBalance() {
  const { balance, raw } = await getWalletBalance();
  if (balance !== null) await recordKtechBalance(balance);
  return { balance, raw };
}

/** POST /wallet/funding-account - a reusable, permanent virtual account
 *  number the admin can transfer into at any time to top up the K-Tech
 *  wallet. Returns K-Tech's raw `data` object (see CONFIDENCE NOTE above). */
export async function createFundingAccount(idempotencyKey: string): Promise<Record<string, unknown>> {
  const body = await ktechRequest('POST', '/wallet/funding-account', { body: {}, idempotencyKey });
  return (body.data ?? { message: body.message, status: body.status }) as Record<string, unknown>;
}

/** POST /wallet/fund/dynamic - a one-off "Exact Transfer" (an amount +
 *  account number good for a single payment) for a specific top-up amount.
 *  Returns K-Tech's raw `data` object (see CONFIDENCE NOTE above). */
export async function requestDynamicFunding(amount: number, idempotencyKey: string): Promise<Record<string, unknown>> {
  const body = await ktechRequest('POST', '/wallet/fund/dynamic', { body: { amount }, idempotencyKey });
  return (body.data ?? { message: body.message, status: body.status }) as Record<string, unknown>;
}
