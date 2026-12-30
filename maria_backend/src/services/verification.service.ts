import { createHash, randomUUID } from 'node:crypto';
import { Prisma, TransactionStatus, TransactionType } from '@prisma/client';
import { koboToNaira } from '../lib/money.js';
import { mergeSealedPII, openPII, sealPII } from '../lib/pii.js';
import { prisma } from '../lib/prisma.js';
import { ApiError } from '../middleware/error.js';
import { debitWallet, refundWallet } from './wallet.service.js';
import { notifyUser } from './notification.service.js';
import { emailAsyncDispatchAttention, emailTicketSubmitted, emailTicketProviderUpdate } from './service-ticket-email.service.js';
import { emailTicketCompleted } from './service-ticket-email.service.js';
import { recordProviderDebit, recordProviderRefundCredit } from './provider-ledger.service.js';
import { providerSignalsRefund } from '../lib/provider-refund.js';
import { createUserDelivery, createUserDeliveryLink } from './user-delivery.service.js';
import { renderUserDeliverySlip } from './user-delivery-result.service.js';
import {
  techhubService,
  type TechhubAsyncSubmitResult,
  type TechhubBvnTier,
  type TechhubSlipTier,
  type TechhubSlipResult
} from './techhub.service.js';
import { ktechService, ktechPersonalizationService, ktechNinService, ktechNinFallbackService, ktechNimcPersonalizationService, ktechBvnService, ktechIpeService, ktechValidationService, type KtechNinSlipTier } from './ktech.service.js';
import { hubbuService } from './hubbu.service.js';
import { flagPendingReconciliation } from './provider-reconciliation.service.js';
import { decryptCacPII } from './cac.service.js';
import { ktechAccountForService, type KtechProviderAccount } from './provider-accounts.service.js';
import { activeNimcServiceAccount } from './pricing-settings.service.js';

type IdentityProvider = 'techhub' | 'ktech' | 'hubbu';
async function providerForService(service: VerificationServiceKey): Promise<IdentityProvider> {
  const row = await getOrCreateVerificationPricingRow(service);
  const value = row.provider.toLowerCase();
  return value === 'hubbu' || value === 'ktech' ? value : 'techhub';
}

function providerAccountMetadata(service: string, provider: string, account?: KtechProviderAccount) {
  return provider === 'ktech' ? { provider_account: account ?? ktechAccountForService(service) } : {};
}
async function asyncProviderForService(service: VerificationServiceKey): Promise<'techhub' | 'ktech'> {
  const provider = await providerForService(service);
  if (provider === 'hubbu') throw new ApiError(422, 'Hubbu does not document async status polling for this service yet.', 'PROVIDER_SERVICE_UNSUPPORTED');
  return provider;
}

/**
 * Matches VerificationServiceX.key in the Flutter app's
 * lib/features/verification/presentation/providers/verification_provider.dart
 * - keep the two in sync if either side ever adds/renames a service.
 */
const SERVICE_KEYS = [
  'NIN_SLIP_PREMIUM',
  'NIN_SLIP_STANDARD',
  'NIN_SLIP_REGULAR',
  'NIN_SLIP_VNIN',
  'NIN_SLIP_INFORMATION',
  'NIN_PHONE_SLIP_PREMIUM',
  'NIN_PHONE_SLIP_STANDARD',
  'NIN_PHONE_SLIP_REGULAR',
  'NIN_PHONE_SLIP_VNIN',
  'NIN_PHONE_SLIP_INFORMATION',
  'NIN_DEMOGRAPHIC',
  'BVN_SLIP_PREMIUM',
  'BVN_SLIP_STANDARD',
  'NIN_DELINKING',
  'NIN_VALIDATION_GENERAL',
  'NIN_VALIDATION_NO_RECORD',
  'NIN_VALIDATION_SIM',
  'NIN_VALIDATION_BANK',
  'NIN_VALIDATION_UPDATE_RECORDS',
  'NIN_VALIDATION_MODIFICATION',
  'NIN_VALIDATION_PHOTO_ERROR',
  'NIN_VALIDATION_VNIN',
  'NIN_PERSONALIZATION',
  'BVN_RETRIEVAL',
  'IPE_CLEARANCE',
  'JAMB_CBT_PRACTICE',
  'JAMB_ORIGINAL_RESULT',
  'JAMB_ADMISSION_LETTER',
  'JAMB_EXAM_SLIP',
  'JAMB_RESULT_SLIP',
  'JAMB_ADMISSION_STATUS',
  'JAMB_REPRINT_REGISTRATION_SLIP',
  'JAMB_REPRINT_CHANGE_OF_COURSE_SLIP',
  'JAMB_REPRINT_ORIGINAL_RESULT_SLIP',
  'JAMB_CAPS_SCORE_SCREENSHOT',
  'JAMB_RETRIEVE_EMAIL',
  'JAMB_OLEVEL_UPLOAD_CHECK',
  'JAMB_REPRINT_INDEMNITY_FORM',
  'JAMB_TRANSFER_APPROVAL_CHECK'
] as const;

export type VerificationServiceKey = (typeof SERVICE_KEYS)[number];

/**
 * Provider cost (naira) - what Techhub actually charges us per call, taken
 * directly from https://techhubltd.co/api_summary.php (confirmed against a
 * screenshot of that page). Techhub does not price NIN/BVN slip tiers
 * (Premium/Standard/Regular/VNIN) separately - it quotes one flat "NIN
 * Slips" / "BVN Slips" rate that applies across all of them, so every tier
 * within a slip family shares the same providerCostKobo below. NIN
 * Delinking (₦3,500) isn't listed on that summary page - confirmed
 * separately.
 *
 * This is PROVIDER COST, not the selling price shown to users - it's the
 * floor `sellingPriceKobo` falls back to only until an admin sets a real
 * selling price (with markup) via PATCH /api/admin/service-prices/:service
 * or the AdminJS "Verification Pricing" page. Nothing here needs a
 * redeploy to change afterward - only affects rows not yet created.
 */
const DEFAULTS: Record<VerificationServiceKey, { label: string; price: number }> = {
  NIN_SLIP_PREMIUM: { label: 'NIN Slip (Premium) — by NIN', price: 120 },
  NIN_SLIP_STANDARD: { label: 'NIN Slip (Standard) — by NIN', price: 120 },
  NIN_SLIP_REGULAR: { label: 'NIN Slip (Regular) — by NIN', price: 120 },
  NIN_SLIP_VNIN: { label: 'NIN Slip (VNIN) — by NIN', price: 120 },
  NIN_SLIP_INFORMATION: { label: 'NIN Information Slip — by NIN', price: 200 },
  NIN_PHONE_SLIP_PREMIUM: { label: 'NIN Slip (Premium) — by Phone', price: 130 },
  NIN_PHONE_SLIP_STANDARD: { label: 'NIN Slip (Standard) — by Phone', price: 130 },
  NIN_PHONE_SLIP_REGULAR: { label: 'NIN Slip (Regular) — by Phone', price: 130 },
  NIN_PHONE_SLIP_VNIN: { label: 'NIN Slip (VNIN) — by Phone', price: 180 },
  NIN_PHONE_SLIP_INFORMATION: { label: 'NIN Personal Information Slip — by Phone', price: 200 },
  NIN_DEMOGRAPHIC: { label: 'NIN Slip — by Demographic', price: 130 },
  BVN_SLIP_PREMIUM: { label: 'BVN Slip (Premium)', price: 80 },
  BVN_SLIP_STANDARD: { label: 'BVN Slip (Standard)', price: 80 },
  NIN_DELINKING: { label: 'NIN Delinking', price: 3500 },
  // NIN Validation used to be ONE flat-priced service regardless of which of
  // Techhub's 8 validation_type variants was requested. That was wrong: a
  // live submit response confirmed 'sim' actually costs ₦300 at Techhub, not
  // the old flat ₦1000 default - and techhub.co's OWN dashboard prices three
  // of the eight variants (v.nin validation, modification, photographic
  // error) 20% higher than the rest (₦1,200 vs ₦1,000 there), which is
  // consistent with those three being pricier to fulfill on their side too.
  // Only NIN_VALIDATION_SIM's ₦300 is a confirmed real provider cost from an
  // actual API response; the other seven are ESTIMATES carrying that same
  // ~1.5x-of-confirmed / 1.2x-between-tiers ratio - update each via the
  // "Verification Pricing" admin page (or PATCH /api/admin/service-prices)
  // once its real Techhub cost is confirmed, no redeploy needed.
  NIN_VALIDATION_GENERAL: { label: 'NIN Validation — General', price: 300 },
  NIN_VALIDATION_NO_RECORD: { label: 'NIN Validation — No Record Found', price: 300 },
  NIN_VALIDATION_SIM: { label: 'NIN Validation — SIM Validation', price: 300 }, // confirmed
  NIN_VALIDATION_BANK: { label: 'NIN Validation — Bank Validation', price: 300 },
  NIN_VALIDATION_UPDATE_RECORDS: { label: 'NIN Validation — Update Records', price: 300 },
  NIN_VALIDATION_MODIFICATION: { label: 'NIN Validation — Modification', price: 360 },
  NIN_VALIDATION_PHOTO_ERROR: { label: 'NIN Validation — Photographic Error', price: 360 },
  NIN_VALIDATION_VNIN: { label: 'NIN Validation — v.NIN Validation', price: 360 },
  NIN_PERSONALIZATION: { label: 'NIN Personalization', price: 300 },
  BVN_RETRIEVAL: { label: 'BVN Retrieval', price: 700 },
  IPE_CLEARANCE: { label: 'IPE Clearance', price: 450 },
  JAMB_CBT_PRACTICE: { label: 'JAMB CBT Practice Software', price: 5000 },
  JAMB_ORIGINAL_RESULT: { label: 'JAMB Original Result', price: 2250 },
  JAMB_ADMISSION_LETTER: { label: 'JAMB Admission Letter', price: 2000 },
  JAMB_EXAM_SLIP: { label: 'JAMB Exam Slip', price: 500 },
  JAMB_RESULT_SLIP: { label: 'JAMB Result Slip', price: 800 },
  JAMB_ADMISSION_STATUS: { label: 'JAMB Admission Status', price: 700 },
  JAMB_REPRINT_REGISTRATION_SLIP: { label: 'JAMB Reprint Registration Slip', price: 700 },
  JAMB_REPRINT_CHANGE_OF_COURSE_SLIP: { label: 'JAMB Reprint Change of Course Slip', price: 700 },
  JAMB_REPRINT_ORIGINAL_RESULT_SLIP: { label: 'JAMB Reprint Original Result Slip', price: 1000 },
  JAMB_CAPS_SCORE_SCREENSHOT: { label: 'JAMB CAPS Score Screenshot', price: 1000 },
  JAMB_RETRIEVE_EMAIL: { label: 'Retrieve JAMB Email', price: 1000 },
  JAMB_OLEVEL_UPLOAD_CHECK: { label: "Check JAMB O'Level Upload", price: 700 },
  JAMB_REPRINT_INDEMNITY_FORM: { label: 'JAMB Reprint Indemnity Form', price: 1000 },
  JAMB_TRANSFER_APPROVAL_CHECK: { label: 'Check JAMB Transfer Approval', price: 1000 }
};

// Maps the validation_type string Techhub's API (and our own zod enum in
// verification.routes.ts) expects onto the priced service key it should be
// billed under. 'nin_validation' (Techhub's own default when validation_type
// is omitted) and any unrecognized value both fall back to the GENERAL tier.
const NIN_VALIDATION_SERVICE_BY_TYPE: Record<string, VerificationServiceKey> = {
  nin_validation: 'NIN_VALIDATION_GENERAL',
  no_record: 'NIN_VALIDATION_NO_RECORD',
  sim: 'NIN_VALIDATION_SIM',
  bank_validation: 'NIN_VALIDATION_BANK',
  update_records: 'NIN_VALIDATION_UPDATE_RECORDS',
  modification: 'NIN_VALIDATION_MODIFICATION',
  photo_error: 'NIN_VALIDATION_PHOTO_ERROR',
  'v.nin_validation': 'NIN_VALIDATION_VNIN'
};

function priceToKobo(amount: number) {
  return BigInt(Math.round(amount * 100));
}

/**
 * Same reasoning as result-pin.service.ts's getOrCreateServicePricingRow():
 * a plain findUnique + conditional create, deliberately NOT an upsert (an
 * empty `update` object on the "row already exists" path throws). Never
 * resets an admin's already-configured price back to the default.
 */
async function getOrCreateVerificationPricingRow(service: VerificationServiceKey) {
  const defaults = DEFAULTS[service];
  const existing = await prisma.servicePricing.findUnique({ where: { service } });
  if (existing) return existing;

  try {
    return await prisma.servicePricing.create({
      data: {
        service,
        provider: 'techhub',
        label: defaults.label,
        providerCostKobo: priceToKobo(defaults.price)
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return prisma.servicePricing.findUniqueOrThrow({ where: { service } });
    }
    throw error;
  }
}

/** Throws SERVICE_INACTIVE if disabled - use right before spending money on this service. */
export async function getVerificationPrice(service: VerificationServiceKey) {
  const row = await getOrCreateVerificationPricingRow(service);
  if (!row.isActive) {
    throw new ApiError(422, `${row.label} is currently unavailable`, 'SERVICE_INACTIVE');
  }
  const unitKobo = row.sellingPriceKobo ?? row.providerCostKobo;
  return {
    service: row.service,
    label: row.label,
    unitPrice: koboToNaira(unitKobo),
    providerCostKobo: row.providerCostKobo
  };
}

/** Public price list for every screen to read from - never throws on a disabled service. */
export async function listVerificationPrices() {
  const rows = await Promise.all(SERVICE_KEYS.map((key) => getOrCreateVerificationPricingRow(key)));
  return rows.map((row) => ({
    service: row.service,
    label: row.label,
    unitPrice: koboToNaira(row.sellingPriceKobo ?? row.providerCostKobo),
    provider: row.provider,
    isActive: row.isActive
  }));
}

/** Admin-facing listing, merged into the same /api/admin/service-prices endpoint as result pins. */
export async function listVerificationPricesForAdmin() {
  const rows = await Promise.all(SERVICE_KEYS.map((key) => getOrCreateVerificationPricingRow(key)));
  return rows.map((row) => ({
    service: row.service,
    label: row.label,
    provider_cost: koboToNaira(row.providerCostKobo),
    selling_price: row.sellingPriceKobo ? koboToNaira(row.sellingPriceKobo) : null,
    is_active: row.isActive
  }));
}

// ── Slip lookups (synchronous) ──────────────────────────────────

export type SlipPurchaseResult = {
  status: boolean;
  pending?: boolean;
  /** Background mode: the provider call is still running - poll GET /verification/slip/:reference. */
  processing?: boolean;
  transactionId?: string;
  message: string;
  reference: string;
  userData?: Record<string, unknown>;
  pdfBase64?: string;
  pdfUrl?: string;
  downloadToken?: string;
  downloadUrl?: string;
  balanceAfter: number;
};

const INSTANT_VERIFICATION_MAX_PENDING_MS = 2 * 60 * 1000;

async function failAndRefundInstantVerification(transaction: {
  id: string;
  userId: string;
  status: TransactionStatus;
  updatedAt: Date;
  metadata: Prisma.JsonValue | null;
}, reason: string) {
  const metadata = (transaction.metadata as Record<string, unknown> | null) ?? {};
  if (transaction.status === TransactionStatus.FAILED && metadata.provider_outcome === 'unconfirmed_refund_pending') {
    await refundWallet({ transactionId: transaction.id, userId: transaction.userId, reason: 'instant verification could not be confirmed' });
    await prisma.transaction.update({
      where: { id: transaction.id },
      data: { metadata: { ...metadata, provider_outcome: 'unconfirmed_refunded' } as Prisma.InputJsonValue }
    });
    return true;
  }
  if (transaction.status !== TransactionStatus.PENDING) return false;
  const claimed = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: TransactionStatus.PENDING, updatedAt: transaction.updatedAt },
    data: {
      status: TransactionStatus.FAILED,
      metadata: { ...metadata, provider_outcome: 'unconfirmed_refund_pending', failure_message: reason.slice(0, 500) } as Prisma.InputJsonValue
    }
  });
  if (claimed.count !== 1) return false;
  await refundWallet({ transactionId: transaction.id, userId: transaction.userId, reason: 'instant verification could not be confirmed' });
  await prisma.transaction.update({
    where: { id: transaction.id },
    data: { metadata: { ...metadata, provider_outcome: 'unconfirmed_refunded' } as Prisma.InputJsonValue }
  });
  return true;
}

/** Instant NIN/BVN lookups must not leave customer funds held for manual review. */
export async function refundStaleInstantVerifications() {
  const cutoff = new Date(Date.now() - INSTANT_VERIFICATION_MAX_PENDING_MS);
  const stale = await prisma.transaction.findMany({
    where: {
      type: { in: [TransactionType.NIN_VERIFICATION, TransactionType.BVN_VERIFICATION] },
      OR: [
        { status: TransactionStatus.PENDING, updatedAt: { lt: cutoff } },
        { status: TransactionStatus.FAILED, metadata: { path: ['provider_outcome'], equals: 'unconfirmed_refund_pending' } }
      ]
    },
    orderBy: { updatedAt: 'asc' },
    take: 100
  });
  for (const transaction of stale) {
    try {
      await failAndRefundInstantVerification(transaction, 'The instant verification provider did not confirm this request in time.');
    } catch (error) {
      console.error('[instant-verification] could not release stale pending charge', transaction.id, error);
    }
  }
}

/**
 * Shared by all four slip flows (NIN-by-NIN, NIN-by-Phone, NIN-by-Demographic,
 * BVN Slip): debit first, call the selected identity provider, refund on
 * failure. Exactly the same
 * shape as result-pin.service.ts's purchaseResultPin() - see that function's
 * comments for why the idempotent-replay branch reads back from the
 * transaction's own metadata instead of re-calling the provider.
 *
 * PII handling: `operational` (service/mode/tier) stays as plain, readable
 * metadata - it's what the admin transaction list filters/sorts on and
 * carries no identity information on its own. `pii` (the submitted
 * nin/phone/bvn/names/dob, and - once the provider responds - the full
 * user_data + generated slip PDF) is encrypted with sealPII() before it ever
 * reaches Prisma, so a database dump, backup, or a support agent browsing
 * the admin panel never sees it in the clear. See src/lib/pii.ts and the
 * "View PII" admin action on the Transaction resource for the one
 * (audited, SUPER_ADMIN-only) place it's ever decrypted again.
 */
async function purchaseSlip(params: {
  userId: string;
  service: VerificationServiceKey;
  // This value must match the upstream that receives the request. It is
  // persisted on both the customer transaction and provider ledger entry.
  provider: IdentityProvider;
  transactionType: typeof TransactionType.NIN_VERIFICATION | typeof TransactionType.BVN_VERIFICATION;
  description: string;
  operational: Record<string, unknown>;
  pii: Record<string, unknown>;
  idempotencyKey?: string;
  call: (reference: string) => Promise<TechhubSlipResult & { selectedProvider?: IdentityProvider; selectedAccount?: KtechProviderAccount }>;
  /**
   * Debit, then return right away while the provider call finishes in the
   * background (the customer polls GET /verification/slip/:reference). Without
   * it the HTTP request stays open for the provider's whole response time,
   * which browsers/proxies cut off on slow lookups.
   */
  background?: boolean;
}): Promise<SlipPurchaseResult> {
  const startedAt = Date.now();
  const price = await getVerificationPrice(params.service);

  const debit = await debitWallet({
    userId: params.userId,
    amount: price.unitPrice,
    type: params.transactionType,
    description: params.description,
    metadata: {
      service: params.service,
      ...providerAccountMetadata(params.service, params.provider),
      ...params.operational,
      unit_price: price.unitPrice,
      pii: sealPII(params.pii)
    } as Prisma.InputJsonValue,
    idempotencyKey: params.idempotencyKey,
    // Techhub quotes one flat rate per slip family (see the DEFAULTS comment
    // above) - fixed and known up front, no balance-delta correction needed.
    costKobo: price.providerCostKobo
  });
  const debitedAfterMs = Date.now() - startedAt;

  if (debit.reused && debit.transaction.status !== TransactionStatus.PENDING) {
    const metadata = debit.transaction.metadata as Record<string, unknown> | null;
    const pii = openPII<{ user_data?: Record<string, unknown>; pdf_base64?: string; pdf_url?: string }>(metadata?.pii);
    return {
      status: debit.transaction.status === TransactionStatus.SUCCESS,
      message: 'Transaction already processed',
      reference: debit.reference,
      transactionId: debit.transaction.id,
      userData: pii?.user_data,
      pdfBase64: pii?.pdf_base64,
      pdfUrl: pii?.pdf_url,
      balanceAfter: koboToNaira(debit.transaction.balanceAfterKobo)
    };
  }

  if (debit.reused && debit.transaction.status === TransactionStatus.PENDING) {
    const reusedMetadata = debit.transaction.metadata as Record<string, unknown> | null;
    return {
      status: false,
      pending: true,
      // Still running (as opposed to parked for admin review): the caller keeps polling.
      processing: reusedMetadata?.provider_outcome !== 'unknown',
      transactionId: debit.transaction.id,
      message: 'This request is still being checked. Review transaction history before trying again.',
      reference: debit.reference,
      balanceAfter: koboToNaira(debit.transaction.balanceAfterKobo)
    };
  }

  const settle = async (): Promise<SlipPurchaseResult> => {
    const providerStartedAt = Date.now();
    let provider: TechhubSlipResult & { selectedProvider?: IdentityProvider; selectedAccount?: KtechProviderAccount };
    let actualProvider = params.provider;
    let actualAccount = params.provider === 'ktech' ? ktechAccountForService(params.service) : undefined;
    try {
      provider = await params.call(debit.reference);
      actualProvider = provider.selectedProvider ?? params.provider;
      actualAccount = provider.selectedAccount ?? (actualProvider === 'ktech' ? ktechAccountForService(params.service) : undefined);
    } catch (error) {
      console.error('[slip] instant provider call threw', { service: params.service, provider: params.provider, reference: debit.reference, error });
      provider = {
        ok: false,
        ambiguous: true,
        message: 'The verification provider did not confirm this instant request.',
        raw: null
      };
    }
    const providerMs = Date.now() - providerStartedAt;
    console.info('[slip-timing] provider responded', {
      service: params.service,
      provider: params.provider,
      reference: debit.reference,
      providerMs,
      ok: provider.ok,
      ambiguous: Boolean(provider.ambiguous)
    });

    if (provider.ok) {
      // Hubbu can return a download token/URL instead of an inline PDF. Do not
      // make another upstream request before responding to verification; the
      // authenticated document endpoint retrieves the PDF on demand.
      const inlinePdf = provider.pdfBase64;

      const existingMetadata = debit.transaction.metadata as Record<string, unknown> | null;
      await prisma.transaction.update({
        where: { id: debit.transaction.id },
        data: {
          status: TransactionStatus.SUCCESS,
          provider: actualProvider,
          metadata: {
            service: params.service,
            ...providerAccountMetadata(params.service, actualProvider, actualAccount),
            ...params.operational,
            unit_price: price.unitPrice,
            pii: mergeSealedPII(existingMetadata?.pii, {
              ...params.pii,
              user_data: provider.userData,
              pdf_base64: inlinePdf,
              pdf_url: provider.pdfUrl,
              hubbu_download_token: provider.downloadToken,
              hubbu_download_url: provider.downloadUrl
            })
          } as Prisma.InputJsonValue
        }
      });

      // Techhub quotes one flat rate per slip family, already stored as
      // price.providerCostKobo above - no balance-delta correction available
      // or needed (unlike Alrahuz data/airtime).
      await recordProviderDebit({
        provider: actualProvider,
        amountKobo: price.providerCostKobo,
        relatedTransactionId: debit.transaction.id,
        description: params.description
      }).catch((error) => {
        console.error('[provider-ledger] failed to record debit for', debit.transaction.id, error);
      });

      return {
        status: true,
        message: provider.message,
        reference: debit.reference,
        transactionId: debit.transaction.id,
        userData: provider.userData,
        pdfBase64: inlinePdf,
        pdfUrl: provider.pdfUrl,
        downloadToken: provider.downloadToken,
        balanceAfter: debit.balanceAfter
      };
    }

    if (provider.ambiguous) {
      // NIN/BVN slip verification is sold as an instant lookup. Do not leave
      // the customer's charge held for manual reconciliation when the provider
      // times out or gives an unreadable response; close and refund it.
      const reason = provider.message || 'The provider did not confirm this instant verification.';
      const refundTarget = actualAccount
        ? await prisma.transaction.update({
            where: { id: debit.transaction.id },
            data: {
              provider: actualProvider,
              metadata: {
                ...((debit.transaction.metadata as Record<string, unknown> | null) ?? {}),
                provider_account: actualAccount
              } as Prisma.InputJsonValue
            }
          })
        : debit.transaction;
      let settled = await failAndRefundInstantVerification(refundTarget, reason);
      let current = settled ? null : await prisma.transaction.findUnique({ where: { id: debit.transaction.id } });
      if (current?.status === TransactionStatus.PENDING) {
        settled = await failAndRefundInstantVerification(current, reason);
        current = settled ? null : await prisma.transaction.findUnique({ where: { id: debit.transaction.id } });
      }
      if (current?.status === TransactionStatus.SUCCESS) {
        return {
          status: true,
          message: 'Verification completed successfully.',
          reference: debit.reference,
          transactionId: debit.transaction.id,
          balanceAfter: koboToNaira(current.balanceAfterKobo)
        };
      }
      const refunded = settled || current?.status === TransactionStatus.REVERSED;
      const user = refunded ? await prisma.user.findUnique({ where: { id: params.userId }, select: { walletBalanceKobo: true } }) : null;
      return {
        status: false,
        transactionId: debit.transaction.id,
        message: `${reason}${refunded ? ' Your payment has been refunded to your wallet.' : ' Please contact support so we can resolve this promptly.'}`,
        reference: debit.reference,
        balanceAfter: user ? koboToNaira(user.walletBalanceKobo) : debit.balanceAfter
      };
    }

    await prisma.transaction.update({
      where: { id: debit.transaction.id },
      data: {
        status: TransactionStatus.FAILED,
        provider: actualProvider,
        // Keep the provider's own reason so the polling endpoint can show the
        // customer WHY it failed (e.g. "NIN not found"), not a generic message.
        metadata: {
          ...((debit.transaction.metadata as Record<string, unknown> | null) ?? {}),
          ...(actualAccount ? { provider_account: actualAccount } : {}),
          failure_message: String(provider.message ?? '').slice(0, 300)
        } as Prisma.InputJsonValue
      }
    });
    const refunded = await refundWallet({ transactionId: debit.transaction.id, userId: params.userId });

    return {
      status: false,
      message: provider.message,
      reference: debit.reference,
      transactionId: debit.transaction.id,
      balanceAfter: koboToNaira(refunded.balanceAfterKobo)
    };
  };

  const finish = async (): Promise<SlipPurchaseResult> => {
    const result = await settle();
    // One grep-able line per request so a slow one can be pinned on a stage:
    // our own DB work (debit) vs the provider vs everything after it.
    console.info('[slip-timing]', {
      service: params.service,
      provider: params.provider,
      reference: debit.reference,
      outcome: result.status ? 'success' : result.pending ? 'pending' : 'failed',
      debitMs: debitedAfterMs,
      totalMs: Date.now() - startedAt,
      background: Boolean(params.background)
    });
    return result;
  };

  if (!params.background) return finish();

  void finish().catch((error) => settleUnexpectedFailure(params, debit, error));
  return {
    status: false,
    pending: true,
    processing: true,
    message: 'Verification in progress',
    reference: debit.reference,
    transactionId: debit.transaction.id,
    balanceAfter: debit.balanceAfter
  };
}

/**
 * A background settle() threw (DB hiccup after the provider answered, provider
 * client misconfigured, ...). Nothing else is awaiting it, so without this the
 * customer would poll "processing" forever. A configuration error means the
 * provider never saw the request - refund. Anything else is unknown: park it
 * for reconciliation rather than refund a slip that may have been issued.
 */
async function settleUnexpectedFailure(
  params: { userId: string; provider: IdentityProvider },
  debit: { transaction: { id: string } },
  error: unknown
) {
  console.error('[slip] background settle failed', debit.transaction.id, error);
  try {
    const current = await prisma.transaction.findUnique({ where: { id: debit.transaction.id } });
    if (!current || current.status !== TransactionStatus.PENDING) return;
    const neverReachedProvider = error instanceof ApiError && /NOT_CONFIGURED$/.test(error.code ?? '');
    if (neverReachedProvider) {
      const metadata = (current.metadata as Record<string, unknown> | null) ?? {};
      await prisma.transaction.update({
        where: { id: current.id },
        data: { status: TransactionStatus.FAILED, provider: params.provider, metadata: { ...metadata, failure_message: 'This service is temporarily unavailable.' } as Prisma.InputJsonValue }
      });
      await refundWallet({ transactionId: current.id, userId: params.userId });
      return;
    }
    const metadata = (current.metadata as Record<string, unknown> | null) ?? {};
    await prisma.transaction.update({
      where: { id: current.id },
      data: { provider: params.provider, metadata: { ...metadata, provider_outcome: 'unknown' } as Prisma.InputJsonValue }
    });
    await flagPendingReconciliation({ transactionId: current.id, provider: params.provider, providerMessage: error instanceof Error ? error.message : String(error) });
  } catch (inner) {
    console.error('[slip] could not record background failure', debit.transaction.id, inner);
  }
}

export type SlipStatus =
  | { state: 'processing' }
  | { state: 'review'; message: string }
  | { state: 'success'; reference: string; transactionId: string; userData?: Record<string, unknown>; pdfBase64?: string; pdfUrl?: string }
  | { state: 'failed'; message: string };

/**
 * What the customer's page polls after a background slip purchase. Scoped to
 * the owner and to slip transactions only. The document bytes are sent once,
 * when the request has succeeded; while it is processing this is a tiny reply.
 */
export async function getSlipStatus(params: { userId: string; reference: string }): Promise<SlipStatus> {
  let transaction = await prisma.transaction.findFirst({
    where: {
      userId: params.userId,
      reference: params.reference,
      type: { in: [TransactionType.NIN_VERIFICATION, TransactionType.BVN_VERIFICATION] }
    }
  });
  if (!transaction) throw new ApiError(404, 'Request not found', 'TRANSACTION_NOT_FOUND');
  if (transaction.status === TransactionStatus.PENDING
    && Date.now() - transaction.updatedAt.getTime() >= INSTANT_VERIFICATION_MAX_PENDING_MS) {
    await failAndRefundInstantVerification(transaction, 'The instant verification provider did not confirm this request in time.');
    transaction = await prisma.transaction.findUnique({ where: { id: transaction.id } }) ?? transaction;
  }
  const metadata = transaction.metadata as Record<string, unknown> | null;

  if (transaction.status === TransactionStatus.SUCCESS) {
    const pii = openPII<{ user_data?: Record<string, unknown>; pdf_base64?: string; pdf_url?: string }>(metadata?.pii);
    return { state: 'success', reference: transaction.reference, transactionId: transaction.id, userData: pii?.user_data, pdfBase64: pii?.pdf_base64, pdfUrl: pii?.pdf_url };
  }
  if (transaction.status === TransactionStatus.PENDING) {
    return metadata?.provider_outcome === 'unknown'
      ? { state: 'review', message: 'We could not confirm this request with the provider yet. Our team has been alerted and will settle it - if it did not succeed, your payment is refunded. Please do not submit it again.' }
      : { state: 'processing' };
  }
  const reason = typeof metadata?.failure_message === 'string' && metadata.failure_message ? `${metadata.failure_message}. ` : '';
  return { state: 'failed', message: `${reason}Your payment has been refunded to your wallet.` };
}

const NIN_SLIP_SERVICE_BY_TIER: Record<KtechNinSlipTier, VerificationServiceKey> = {
  information: 'NIN_SLIP_INFORMATION',
  premium: 'NIN_SLIP_PREMIUM',
  standard: 'NIN_SLIP_STANDARD',
  regular: 'NIN_SLIP_REGULAR',
  vnin: 'NIN_SLIP_VNIN'
};

type NinPhoneTier = TechhubSlipTier | 'information';
const NIN_PHONE_SLIP_SERVICE_BY_TIER: Record<NinPhoneTier, VerificationServiceKey> = {
  premium: 'NIN_PHONE_SLIP_PREMIUM',
  standard: 'NIN_PHONE_SLIP_STANDARD',
  regular: 'NIN_PHONE_SLIP_REGULAR',
  vnin: 'NIN_PHONE_SLIP_VNIN',
  information: 'NIN_PHONE_SLIP_INFORMATION'
};

const BVN_SLIP_SERVICE_BY_TIER: Record<TechhubBvnTier, VerificationServiceKey> = {
  premium: 'BVN_SLIP_PREMIUM',
  standard: 'BVN_SLIP_STANDARD'
};

function providerReportedInsufficientBalance(result: TechhubSlipResult) {
  const evidence = `${result.message ?? ''} ${JSON.stringify(result.raw ?? {})}`;
  return /insufficient.{0,30}balance|balance.{0,30}insufficient|low.{0,20}balance|wallet.{0,30}(?:empty|low|insufficient)/i.test(evidence);
}

async function nimcFirstWithKtechFallback(
  reference: string,
  submitToNimc: (reference: string) => Promise<TechhubSlipResult>,
  submitToKtech: (reference: string) => Promise<TechhubSlipResult>
): Promise<TechhubSlipResult & { selectedProvider: IdentityProvider; selectedAccount: KtechProviderAccount }> {
  const nimc = await submitToNimc(reference);
  if (nimc.ok || nimc.ambiguous || !providerReportedInsufficientBalance(nimc)) {
    return { ...nimc, selectedProvider: 'ktech', selectedAccount: 'nimc_aggregator_api' };
  }

  console.warn('[verification-fallback] NIMC Aggregator reported insufficient balance; trying K-Tech Verifications', { reference });
  try {
    ktechNinFallbackService.assertConfigured();
    return { ...(await submitToKtech(reference)), selectedProvider: 'ktech', selectedAccount: 'ktech_verifications' };
  } catch (error) {
    return {
      ok: false,
      ambiguous: false,
      message: 'The NIMC Aggregator account has insufficient balance, and the K-Tech fallback account is not configured.',
      raw: { nimc_response: nimc.raw, fallback_error: error instanceof Error ? error.message : String(error) },
      selectedProvider: 'ktech',
      selectedAccount: 'nimc_aggregator_api'
    };
  }
}

export async function purchaseNinByNin(params: { userId: string; nin: string; tier: KtechNinSlipTier; idempotencyKey?: string; background?: boolean }) {
  const selectedAccount = await activeNimcServiceAccount();
  const provider: IdentityProvider = 'ktech';
  (selectedAccount === 'nimc_aggregator_api' ? ktechNinService : ktechNinFallbackService).assertConfigured();
  return purchaseSlip({
    userId: params.userId,
    service: NIN_SLIP_SERVICE_BY_TIER[params.tier],
    provider,
    transactionType: TransactionType.NIN_VERIFICATION,
    description: `NIN ${params.tier === 'information' ? 'Information ' : ''}slip (${params.tier}) by NIN`,
    operational: { mode: 'by_nin', tier: params.tier, provider, provider_account: selectedAccount },
    pii: { nin: params.nin },
    idempotencyKey: params.idempotencyKey,
    background: params.background,
    call: (reference) => selectedAccount === 'nimc_aggregator_api'
      ? nimcFirstWithKtechFallback(
        reference,
        (key) => params.tier === 'information'
          ? ktechNinService.ninPersonalInformation({ nin: params.nin }, key)
          : ktechNinService.ninByNin(params.nin, params.tier, key),
        (key) => params.tier === 'information'
          ? ktechNinFallbackService.ninPersonalInformation({ nin: params.nin }, key)
          : ktechNinFallbackService.ninByNin(params.nin, params.tier, key)
      )
      : (async () => ({
        ...(params.tier === 'information'
          ? await ktechNinFallbackService.ninPersonalInformation({ nin: params.nin }, reference)
          : await ktechNinFallbackService.ninByNin(params.nin, params.tier, reference)),
        selectedProvider: 'ktech' as const,
        selectedAccount: 'ktech_verifications' as const
      }))()
  });
}

export async function purchaseNinByPhone(params: {
  userId: string;
  phone: string;
  tier: NinPhoneTier;
  idempotencyKey?: string;
  background?: boolean;
}) {
  const service = NIN_PHONE_SLIP_SERVICE_BY_TIER[params.tier];
  const selectedAccount = await activeNimcServiceAccount();
  const provider: IdentityProvider = 'ktech';
  (selectedAccount === 'nimc_aggregator_api' ? ktechNinService : ktechNinFallbackService).assertConfigured();
  return purchaseSlip({
    userId: params.userId,
    service,
    provider,
    transactionType: TransactionType.NIN_VERIFICATION,
    description: `NIN slip (${params.tier}) by Phone`,
    operational: { mode: 'by_phone', tier: params.tier, provider, provider_account: selectedAccount },
    pii: { phone: params.phone },
    idempotencyKey: params.idempotencyKey,
    background: params.background,
    call: (reference) => selectedAccount === 'nimc_aggregator_api'
      ? nimcFirstWithKtechFallback(
        reference,
        (key) => params.tier === 'information'
          ? ktechNinService.ninPersonalInformation({ phone: params.phone }, key)
          : ktechNinService.ninByPhone(params.phone, params.tier, key),
        (key) => params.tier === 'information'
          ? ktechNinFallbackService.ninPersonalInformation({ phone: params.phone }, key)
          : ktechNinFallbackService.ninByPhone(params.phone, params.tier, key)
      )
      : (async () => ({
        ...(params.tier === 'information'
          ? await ktechNinFallbackService.ninPersonalInformation({ phone: params.phone }, reference)
          : await ktechNinFallbackService.ninByPhone(params.phone, params.tier, reference)),
        selectedProvider: 'ktech' as const,
        selectedAccount: 'ktech_verifications' as const
      }))()
  });
}

export function purchaseNinByDemographic(params: {
  userId: string;
  firstname: string;
  lastname: string;
  dob: string;
  gender?: string;
  idempotencyKey?: string;
  background?: boolean;
}) {
  return providerForService('NIN_DEMOGRAPHIC').then(async (provider) => {
  if (provider === 'hubbu') hubbuService.assertConfigured();
  return purchaseSlip({
    userId: params.userId,
    service: 'NIN_DEMOGRAPHIC',
    provider,
    transactionType: TransactionType.NIN_VERIFICATION,
    description: 'NIN slip by demographic details',
    operational: { mode: 'by_demographic', provider },
    pii: {
      firstname: params.firstname,
      lastname: params.lastname,
      dob: params.dob,
      gender: params.gender
    },
    idempotencyKey: params.idempotencyKey,
    background: params.background,
    call: () => provider === 'hubbu'
      ? hubbuService.ninByDemographic({ first_name: params.firstname, last_name: params.lastname, dob: params.dob, gender: params.gender ?? '' })
      : techhubService.ninByDemographic({
        firstname: params.firstname,
        lastname: params.lastname,
        dob: params.dob,
        gender: params.gender
      })
  });
  });
}

export async function purchaseBvnSlip(params: { userId: string; bvn: string; tier: TechhubBvnTier; idempotencyKey?: string; background?: boolean }) {
  const service = BVN_SLIP_SERVICE_BY_TIER[params.tier];
  const provider: IdentityProvider = await providerForService(service);
  if (provider === 'hubbu') hubbuService.assertConfigured();
  else if (provider === 'ktech') ktechBvnService.assertConfigured();
  return purchaseSlip({
    userId: params.userId,
    service,
    provider,
    transactionType: TransactionType.BVN_VERIFICATION,
    description: `BVN slip (${params.tier})`,
    operational: { tier: params.tier, provider },
    pii: { bvn: params.bvn },
    idempotencyKey: params.idempotencyKey,
    background: params.background,
    call: (reference) =>
      provider === 'ktech'
        ? ktechBvnService.bvnSlip(params.bvn, params.tier, reference)
        : provider === 'hubbu'
          ? hubbuService.bvnSlip(params.bvn, params.tier)
          : techhubService.bvnSlip(params.bvn, params.tier)
  });
}

// ── Async services (submit + poll) ──────────────────────────────

export type AsyncSubmitResult = { reference: string; ticketId: string; balanceAfter: number };
export type AsyncStatusResult = { ticketId: string; status: 'pending' | 'success' | 'failed'; response: Record<string, unknown> | null };

function ktechProviderReference(raw: unknown): string | undefined {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const outer = record(raw);
  const data = record(outer?.data);
  const nestedData = record(data?.data);
  for (const candidate of [outer?.provider_reference, outer?.reference, data?.provider_reference, data?.reference, nestedData?.provider_reference, nestedData?.reference]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * Shared by all five async flows. Debits immediately (the wallet charge
 * happens at submit time, same as the upstream provider's own docs
 * describe for its balance), submits to the selected provider, and refunds
 * right away if that provider rejects the submission outright. If accepted,
 * the transaction stays PENDING with providerRef = the provider's ticket_id;
 * the eventual
 * success/failure (and any refund for a failure) only happens later, when
 * checkAsyncServiceStatus() below is polled and the provider reports an outcome.
 *
 * Same PII split as purchaseSlip() above: `operational` metadata (service,
 * ticket_id) stays plaintext; `pii` (nin/email/tracking_id/names/phone, plus
 * Techhub's submit_raw once it responds) is sealed with sealPII().
 */
async function submitAsyncService(params: {
  userId: string;
  service: VerificationServiceKey;
  description: string;
  operational: Record<string, unknown>;
  pii: Record<string, unknown>;
  idempotencyKey?: string;
  provider: 'techhub' | 'ktech';
  providerAccount?: KtechProviderAccount;
  call: (reference: string) => ReturnType<typeof techhubService.submitDelinking>;
}): Promise<AsyncSubmitResult> {
  const price = await getVerificationPrice(params.service);

  const debit = await debitWallet({
    userId: params.userId,
    amount: price.unitPrice,
    type: TransactionType.IDENTITY_SERVICE_REQUEST,
    description: params.description,
    metadata: {
      service: params.service,
      ...providerAccountMetadata(params.service, params.provider, params.providerAccount),
      ...params.operational,
      unit_price: price.unitPrice,
      pii: sealPII(params.pii)
    } as Prisma.InputJsonValue,
    idempotencyKey: params.idempotencyKey,
    costKobo: price.providerCostKobo
  });

  if (debit.reused) {
    const metadata = debit.transaction.metadata as Record<string, unknown> | null;
    const ticketId = metadata?.ticket_id?.toString();
    if (ticketId) {
      return { reference: debit.reference, ticketId, balanceAfter: koboToNaira(debit.transaction.balanceAfterKobo) };
    }
    // Reused but never actually reached Techhub (submit failed last time,
    // already refunded) - fall through and retry the submission below.
  }

  let result: TechhubAsyncSubmitResult;
  try {
    result = await params.call(debit.reference);
  } catch (error) {
    result = { ok: false, message: error instanceof Error ? error.message : 'Provider submit failed.', raw: null };
  }

  if (!result.ok || !result.ticketId) {
    const failureText = (result.message || 'Provider did not accept the request.').slice(0, 700);
    const failureEvidence = `${failureText} ${JSON.stringify(result.raw ?? {})}`;
    const insufficientBalance = /insufficient.{0,30}balance|balance.{0,30}insufficient|low.{0,20}balance|wallet.{0,30}(empty|low|insufficient)/i.test(failureEvidence);
    const manualTicketId = `MANUAL-${debit.reference}`;
    const existingMetadata = debit.transaction.metadata as Record<string, unknown> | null;
    const failedAt = new Date().toISOString();
    await prisma.transaction.update({
      where: { id: debit.transaction.id },
      data: {
        provider: null,
        providerRef: manualTicketId,
        metadata: {
          service: params.service,
          ...providerAccountMetadata(params.service, params.provider, params.providerAccount),
          ...params.operational,
          unit_price: price.unitPrice,
          ticket_id: manualTicketId,
          manual_ticket_id: manualTicketId,
          manual_dispatch_required: true,
          provider_submit_failure: {
            provider: params.provider,
            failed_at: failedAt,
            reason: failureText,
            insufficient_balance: insufficientBalance
          },
          pii: mergeSealedPII(existingMetadata?.pii, { ...params.pii, submit_raw: result.raw ?? null })
        } as Prisma.InputJsonValue
      }
    });
    await emailAsyncDispatchAttention(debit.transaction.id, failureText);
    void notifyUser({
      userId: params.userId,
      type: 'SYSTEM',
      title: `${params.description} is waiting for provider dispatch`,
      body: 'Your request was received and remains pending while an admin retries it with the provider. Your wallet has not been refunded.',
      data: { transactionId: debit.transaction.id, reference: debit.reference },
      showAsPopup: true
    }).catch((error) => console.error('[notifications] Could not notify user about queued async dispatch', error));
    return { reference: debit.reference, ticketId: manualTicketId, balanceAfter: debit.balanceAfter };
  }

  const existingMetadata = debit.transaction.metadata as Record<string, unknown> | null;
  const providerReference = params.provider === 'ktech' ? ktechProviderReference(result.raw) : undefined;
  await prisma.transaction.update({
    where: { id: debit.transaction.id },
    data: {
      provider: params.provider,
      providerRef: result.ticketId,
      metadata: {
        service: params.service,
        ...providerAccountMetadata(params.service, params.provider, params.providerAccount),
        ...params.operational,
        unit_price: price.unitPrice,
        ticket_id: result.ticketId,
        ...(providerReference ? { provider_reference: providerReference } : {}),
        pii: mergeSealedPII(existingMetadata?.pii, { ...params.pii, submit_raw: result.raw })
      } as Prisma.InputJsonValue
      // status intentionally left PENDING - see checkAsyncServiceStatus below.
    }
  });

  // The provider has accepted the request and returned its ticket ID. Send
  // the user and admin references only after this point, not on a failed submit.
  void emailTicketSubmitted(debit.transaction.id);

  return { reference: debit.reference, ticketId: result.ticketId, balanceAfter: debit.balanceAfter };
}

/**
 * Polls the provider for a ticket this user already submitted. Settles (and,
 * on failure, refunds) the underlying Transaction the first time the provider
 * reports success/failed; safe to call repeatedly after that since it reads
 * straight back from our own DB once a ticket is no longer PENDING.
 */
async function checkAsyncServiceStatus(params: {
  userId: string;
  ticketId: string;
  call: (ticketId: string, provider: 'techhub' | 'ktech', providerAccount?: KtechProviderAccount) => ReturnType<typeof techhubService.checkDelinking>;
}): Promise<AsyncStatusResult> {
  // Keep the normal ticket lookup narrow and indexable. Combining this with
  // the legacy metadata fallback in one OR makes Postgres consider a JSON
  // scan across the whole transaction table for every status poll.
  let transaction = await prisma.transaction.findFirst({
    where: {
      userId: params.userId,
      providerRef: params.ticketId,
      OR: [
        { provider: { in: ['techhub', 'ktech'] } },
        { provider: null, metadata: { path: ['manual_dispatch_required'], equals: true } }
      ]
    }
  });
  // Older tickets stored their user-facing ticket ID only inside metadata.
  // This fallback runs only when the indexed providerRef lookup misses and is
  // scoped to one user's transactions rather than being part of a table-wide OR.
  if (!transaction) {
    transaction = await prisma.transaction.findFirst({
      where: {
        userId: params.userId,
        provider: { in: ['techhub', 'ktech'] },
        metadata: { path: ['manual_ticket_id'], equals: params.ticketId }
      }
    });
  }
  if (!transaction) {
    throw new ApiError(404, 'Unknown ticket_id', 'TICKET_NOT_FOUND');
  }

  const ticketMetadata = transaction.metadata as Record<string, unknown> | null;
  const ticketId = transaction.providerRef && transaction.providerRef !== params.ticketId
    ? transaction.providerRef : params.ticketId;
  if (transaction.status === TransactionStatus.PENDING && transaction.provider === null
    && params.ticketId.startsWith('MANUAL-') && ticketMetadata?.manual_dispatch_required === true) {
    return { ticketId, status: 'pending', response: null };
  }

  // REVERSED is a settled state too: it is exactly what a FAILED ticket becomes the
  // moment refundWallet() has credited the customer. Leaving it out meant the next
  // poll called the provider again, wrote `FAILED` back over `REVERSED`, and tried
  // to refund a second time.
  //
  // A failed ticket without a provider refund stays FAILED. Recheck it by polling
  // so a later provider-confirmed refund can still be passed back to the customer.
  // It stays cheap and quiet: unless the provider reports an actual refund,
  // settleAsyncTransaction() changes nothing and sends no notification.
  const awaitingPossibleProviderRefund =
    transaction.status === TransactionStatus.FAILED && ['ktech', 'ktech_dispatching', 'techhub'].includes(transaction.provider ?? '');
  const isClosed =
    transaction.status === TransactionStatus.SUCCESS ||
    transaction.status === TransactionStatus.FAILED ||
    transaction.status === TransactionStatus.REVERSED;

  // What we already have stored for a ticket that is closed on our side.
  const storedResult = (): AsyncStatusResult => {
    const metadata = transaction.metadata as Record<string, unknown> | null;
    const pii = openPII<{ response?: Record<string, unknown> | null }>(metadata?.pii);
    return {
      ticketId,
      status: transaction.status === TransactionStatus.SUCCESS ? 'success' : 'failed',
      response: pii?.response ?? null
    };
  };

  if (isClosed && !awaitingPossibleProviderRefund) return storedResult();

  const provider = transaction.provider === 'ktech' || transaction.provider === 'ktech_dispatching' ? 'ktech' : 'techhub';
  const accountValue = ticketMetadata?.provider_account;
  const providerAccount = accountValue === 'nimc_aggregator_api' || accountValue === 'ktech_verifications' ? accountValue : undefined;
  // Manual requests at K-Tech receive a MANUAL-* tracking ticket; there is no
  // upstream provider ticket to poll. Their terminal result arrives by webhook.
  if (provider === 'ktech' && ticketId.startsWith('MANUAL-')) {
    return isClosed ? storedResult() : { ticketId, status: 'pending', response: null };
  }

  let result: Awaited<ReturnType<typeof params.call>>;
  try {
    result = await params.call(ticketId, provider, providerAccount);
  } catch (error) {
    // The extra re-check of a failed ticket is best-effort: it must never turn
    // a ticket we can already answer from our own DB into an error just because the
    // provider is unreachable right now. (For a genuinely pending ticket the error
    // still propagates exactly as before.)
    if (awaitingPossibleProviderRefund) {
      console.warn('[async-status] could not re-check failed IPE ticket for a provider refund', ticketId, error);
      return storedResult();
    }
    throw error;
  }
  return settleAsyncTransaction(transaction, result);
}

type AsyncOutcome = {
  ticketId: string;
  status: 'pending' | 'success' | 'failed';
  response: Record<string, unknown> | null;
  raw: unknown;
};

function findResponseValue(value: unknown, names: string[]): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(obj)) {
    if (names.includes(key.toLowerCase()) && typeof item === 'string' && item.trim()) return item.trim();
  }
  for (const item of Object.values(obj)) {
    const nested = findResponseValue(item, names);
    if (nested) return nested;
  }
  return undefined;
}

function findFilePayload(value: unknown): { base64?: string; fileName?: string; mimeType?: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const fileKeys = Object.keys(obj).filter((key) => /^(file|document|pdf|result_file|output_file|attachment)$/i.test(key));
  for (const key of fileKeys) {
    const candidate = obj[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      const raw = candidate.trim();
      if (/^data:[^;]+;base64,/i.test(raw) || /^[A-Za-z0-9+/\s]+=*$/.test(raw)) {
        return { base64: raw, fileName: findResponseValue(obj, ['file_name', 'filename', 'name']), mimeType: findResponseValue(obj, ['mime_type', 'content_type', 'mimetype']) };
      }
    }
    if (candidate && typeof candidate === 'object') {
      const section = candidate as Record<string, unknown>;
      const encoded = [section.pdf_base64, section.file_base64, section.document_base64, section.base64, section.content, section.data]
        .find((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (encoded) return {
        base64: encoded,
        fileName: findResponseValue(section, ['file_name', 'filename', 'name']),
        mimeType: findResponseValue(section, ['mime_type', 'content_type', 'mimetype'])
      };
      const nested = findFilePayload(candidate);
      if (nested) return nested;
    }
  }
  for (const item of Object.values(obj)) {
    const nested = findFilePayload(item);
    if (nested) return nested;
  }
  return undefined;
}

async function deliverAsyncResult(
  transaction: Prisma.TransactionGetPayload<Record<string, never>>,
  response: Record<string, unknown> | null,
  outcome: 'success' | 'failure' = 'success'
) {
  const resultPayload = response ?? {};
  const message = findResponseValue(resultPayload, ['message', 'description', 'note', 'remarks']);
  const url = findResponseValue(resultPayload, ['pdf_url', 'file_url', 'download_url', 'document_url', 'slip_url', 'certificate_url', 'certificate_pdf_url', 'result_url', 'report_url', 'url']);
  // Do not treat an arbitrary `base64` field as the delivered document: identity
  // responses can include a photo in base64 alongside the actual PDF. Accept
  // explicit file/document fields from K-Tech and the other async providers.
  let base64 = findResponseValue(resultPayload, [
    'pdf_base64', 'certificate_pdf_base64', 'attestation_pdf_base64',
    'publication_pdf_base64', 'submission_pdf_base64', 'file_base64',
    'document_base64', 'base64_data', 'file_data', 'result_pdf_base64', 'report_base64'
  ]);
  const filePayload = findFilePayload(resultPayload);
  base64 ??= filePayload?.base64;

  const previous = await prisma.userDelivery.findFirst({ where: { userId: transaction.userId, reference: transaction.reference } });
  if (previous) return { id: previous.id, created: false };

  const admin = await prisma.adminUser.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  if (!admin) throw new Error('No active admin is available to own the automated delivery');
  const metadata = transaction.metadata as Record<string, unknown> | null;
  const service = String(metadata?.service ?? 'Identity service').replaceAll('_', ' ');
  const title = `${service} ${outcome === 'success' ? 'result' : 'status update'}`;
  const resultMessage = message?.slice(0, 500) || (outcome === 'success'
    ? 'Your request was completed successfully. The provider did not include an additional result message.'
    : 'The provider reported that this request could not be completed.');
  const description = message?.slice(0, 2000) || (outcome === 'success' ? 'Your completed result is ready to download.' : 'The provider reported that this request could not be completed.');
  const fileName = filePayload?.fileName || findResponseValue(response, ['file_name', 'filename']) || `${transaction.reference}.pdf`;
  if (outcome === 'success' && url) {
    const delivery = await createUserDeliveryLink({ userId: transaction.userId, adminId: admin.id, title, description, fileName, mimeType: findResponseValue(response, ['mime_type', 'content_type']) || 'application/pdf', url, reference: transaction.reference });
    return { id: delivery.id, created: true };
  }
  if (outcome === 'failure' || !base64) {
    const pdf = await renderUserDeliverySlip({ title, message: resultMessage, reference: transaction.reference, outcome });
    const delivery = await createUserDelivery({
      userId: transaction.userId,
      adminId: admin.id,
      title,
      description: resultMessage,
      fileName: `${transaction.reference}-${outcome === 'success' ? 'result' : 'status'}.pdf`,
      mimeType: 'application/pdf',
      base64: pdf.toString('base64'),
      reference: transaction.reference,
      outcome
    });
    return { id: delivery.id, created: true };
  }
  const dataUriMime = base64?.match(/^data:([^;]+);base64,/)?.[1];
  const mimeType = dataUriMime || filePayload?.mimeType || findResponseValue(response, ['mime_type', 'content_type', 'mimetype']) || 'application/pdf';
  const encoded = base64!.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  const delivery = await createUserDelivery({ userId: transaction.userId, adminId: admin.id, title, description, fileName, mimeType, base64: encoded, reference: transaction.reference, outcome });
  return { id: delivery.id, created: true };
}

/** Backfill terminal async provider outcomes that were settled before every
 * outcome was written to My Deliveries. Safe to call repeatedly. */
export async function ensureAsyncOutcomeDeliveries(userId: string) {
  const transactions = await prisma.transaction.findMany({
    where: {
      userId,
      type: TransactionType.IDENTITY_SERVICE_REQUEST,
      provider: { in: ['ktech', 'ktech_dispatching', 'techhub'] },
      status: { in: [TransactionStatus.SUCCESS, TransactionStatus.FAILED] }
    },
    orderBy: { updatedAt: 'desc' },
    take: 200
  });
  if (!transactions.length) return;
  const existingDeliveries = await prisma.userDelivery.findMany({
    where: { userId, reference: { in: transactions.map((transaction) => transaction.reference) } },
    select: { reference: true }
  });
  const existingReferences = new Set(existingDeliveries.map((delivery) => delivery.reference));
  for (const transaction of transactions) {
    if (existingReferences.has(transaction.reference)) continue;
    const metadata = transaction.metadata as Record<string, unknown> | null;
    const response = openPII<{ response?: Record<string, unknown> | null }>(metadata?.pii)?.response ?? null;
    try {
      await deliverAsyncResult(transaction, response, transaction.status === TransactionStatus.SUCCESS ? 'success' : 'failure');
    } catch (error) {
      console.error('[async-delivery] could not backfill terminal outcome', { transactionId: transaction.id, error });
    }
  }
}

async function notifyAsyncResult(transaction: Prisma.TransactionGetPayload<Record<string, never>>, status: 'success' | 'failed', response: Record<string, unknown> | null, deliveryId?: string) {
  const providerMessage = response ? findResponseValue(response, ['message', 'description', 'note', 'remarks']) : undefined;
  const service = String((transaction.metadata as Record<string, unknown> | null)?.service ?? 'Request').replaceAll('_', ' ');
  const guidance = status === 'failed' && service === 'NIN PERSONALIZATION'
    && /tracking|not verified|could not be verified|ipe|clearance/i.test(providerMessage ?? '')
    && !/submit it for ipe clearance/i.test(providerMessage ?? '')
    ? ' This tracking ID may need IPE Clearance first. Submit it for IPE Clearance, then try Personalization again.'
    : '';
  const body = status === 'success'
    ? [providerMessage?.slice(0, 400), deliveryId ? 'Your result is ready in My Deliveries.' : 'Your request was completed successfully.'].filter(Boolean).join(' ')
    : `${providerMessage?.slice(0, 500) || 'Your request could not be completed.'}${guidance} The provider confirmed a refund, and the amount has been returned to your wallet.`;
  await notifyUser({
    userId: transaction.userId,
    type: 'SYSTEM',
    title: status === 'success' ? `${service} completed` : `${service} update`,
    body,
    data: { transactionId: transaction.id, reference: transaction.reference, ...(deliveryId ? { delivery_id: deliveryId } : {}) },
    showAsPopup: true
  });
}

/**
 * K-Tech can send progress callbacks before a terminal result. Persist each
 * distinct update so the user sees the same provider message in Recent
 * Requests / Activity, and push it once without repeating webhook retries.
 */
async function recordAsyncProgressUpdate(
  transaction: Prisma.TransactionGetPayload<Record<string, never>>,
  result: AsyncOutcome
) {
  if (transaction.status !== TransactionStatus.PENDING) return;
  const metadata = (transaction.metadata as Record<string, unknown> | null) ?? {};
  const service = String(metadata.service ?? 'Identity service').replaceAll('_', ' ');
  const provider = transaction.provider === 'ktech' || transaction.provider === 'ktech_dispatching' ? 'K-Tech' : 'the provider';
  const providerMessage = findResponseValue(result.response ?? {}, ['message', 'description', 'note', 'remarks']);
  const message = providerMessage?.slice(0, 500) || `Your ${service} request is being processed by ${provider}.`;
  const fingerprint = createHash('sha256').update(`${result.status}\n${message}`).digest('hex');
  const updates = Array.isArray(metadata.provider_updates) ? metadata.provider_updates : [];
  if (metadata.provider_update_fingerprint === fingerprint || updates.some((item) => item && typeof item === 'object' && (item as Record<string, unknown>).fingerprint === fingerprint)) return;
  const nextMetadata = {
    ...metadata,
    progress_notes: message,
    provider_update_fingerprint: fingerprint,
    provider_updates: [...updates, { provider, status: result.status, message, fingerprint, at: new Date().toISOString() }].slice(-20),
    pii: mergeSealedPII(metadata.pii, { ...(result.response ? { response: result.response } : {}) })
  } as Prisma.InputJsonValue;
  const saved = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: TransactionStatus.PENDING, updatedAt: transaction.updatedAt },
    data: { metadata: nextMetadata }
  });
  if (saved.count !== 1) return;

  await notifyUser({
    userId: transaction.userId,
    type: 'SYSTEM',
    title: `${service} update`,
    body: message,
    data: { transactionId: transaction.id, reference: transaction.reference, ticket_id: result.ticketId },
    showAsPopup: true
  });
  void emailTicketProviderUpdate(transaction.id, message);
}

/**
 * Applies a provider-reported outcome to a still-PENDING async transaction.
 * Shared by the polling path (checkAsyncServiceStatus) and the K-Tech webhook
 * (settleKtechTicket), so both settle - and refund - in exactly the same way.
 *
 * Only a PENDING row is ever settled. Anything else is returned as-is, which is
 * what makes a redelivered webhook, or a webhook racing a poll, harmless.
 */
async function settleAsyncTransaction(
  transaction: Prisma.TransactionGetPayload<Record<string, never>>,
  incoming: AsyncOutcome
): Promise<AsyncStatusResult> {
  const provider = transaction.provider === 'ktech' || transaction.provider === 'ktech_dispatching' ? 'ktech' : 'techhub';
  const existingMetadata = (transaction.metadata as Record<string, unknown> | null) ?? {};

  // The provider itself handed the money back (status "refunded"/"reversed", or a
  // *.refunded event). That is different from a plain "failed": it overrides the
  // IPE no-refund rule below and applies even if we had already closed the ticket
  // (as FAILED without a refund, or as SUCCESS). A refund always means failed.
  const refundedByProvider = providerSignalsRefund(incoming.raw, incoming.response);
  const result: AsyncOutcome = refundedByProvider ? { ...incoming, status: 'failed' } : incoming;

  if (refundedByProvider && transaction.status !== TransactionStatus.PENDING) {
    if (transaction.status !== TransactionStatus.REVERSED) {
      await refundAfterProviderRefund(transaction, provider);
    }
    return { ticketId: result.ticketId, status: 'failed', response: null };
  }

  if (transaction.status !== TransactionStatus.PENDING) {
    // Recover a delivery if persistence failed after the transaction settled but
    // before the webhook was acknowledged. Existing rows are checked by reference.
    if (transaction.status === TransactionStatus.SUCCESS) {
      const sealed = (transaction.metadata as Record<string, unknown> | null)?.pii;
      const saved = openPII<{ response?: Record<string, unknown> | null }>(sealed)?.response ?? result.response;
      const delivery = await deliverAsyncResult(transaction, saved);
      if (delivery?.created) await notifyAsyncResult(transaction, 'success', saved, delivery.id);
      await emailTicketCompleted(transaction.id, Boolean(delivery));
    } else if (transaction.status === TransactionStatus.FAILED && result.status === 'failed') {
      // Older failed tickets may predate failure slips in My Deliveries. This
      // idempotent lookup also repairs a delivery missed after settlement.
      await deliverAsyncResult(transaction, result.response, 'failure');
    }
    return {
      ticketId: result.ticketId,
      status: transaction.status === TransactionStatus.SUCCESS ? 'success' : 'failed',
      response: null
    };
  }
  if (result.status === 'pending') {
    await recordAsyncProgressUpdate(transaction, result);
    return { ticketId: result.ticketId, status: 'pending', response: null };
  }

  if (result.status === 'success') {
    await prisma.transaction.update({
      where: { id: transaction.id },
      data: {
        status: TransactionStatus.SUCCESS,
        ...(transaction.provider === 'ktech_dispatching' ? { provider: 'ktech', providerRef: result.ticketId } : {}),
        metadata: {
          ...existingMetadata,
          ...(findResponseValue(result.response ?? {}, ['message', 'description', 'note', 'remarks']) ? { progress_notes: findResponseValue(result.response ?? {}, ['message', 'description', 'note', 'remarks'])?.slice(0, 500) } : {}),
          ...(transaction.provider === 'ktech_dispatching' ? { ticket_id: result.ticketId } : {}),
          pii: mergeSealedPII(existingMetadata.pii, { response: result.response, check_raw: result.raw })
        } as Prisma.InputJsonValue
      }
    });

    // costKobo was captured at submit time in submitAsyncService() above
    // (the provider charges its balance on submit, as their own docs
    // describe) - reuse it here rather than re-deriving the price, since
    // pricing could have changed between submit and this eventual outcome.
    if (transaction.costKobo) {
      await recordProviderDebit({
        provider,
        amountKobo: transaction.costKobo,
        relatedTransactionId: transaction.id,
        description: transaction.description
      }).catch((error) => {
        console.error('[provider-ledger] failed to record debit for', transaction.id, error);
      });
    }

    const delivery = await deliverAsyncResult(transaction, result.response);
    await notifyAsyncResult(transaction, 'success', result.response, delivery?.id);
    await emailTicketCompleted(transaction.id, Boolean(delivery));

    return { ticketId: result.ticketId, status: 'success', response: result.response };
  }

  // A failure status alone does not mean the upstream provider returned its
  // charge. Credit the user's wallet only when the provider explicitly signals
  // a refund. This covers every async service, including IPE and Personalization.
  const refundable = refundedByProvider;

  await prisma.transaction.update({
    where: { id: transaction.id },
    data: {
      status: TransactionStatus.FAILED,
        ...(transaction.provider === 'ktech_dispatching' ? { provider: 'ktech', providerRef: result.ticketId } : {}),
      metadata: {
        ...existingMetadata,
      ...(findResponseValue(result.response ?? {}, ['message', 'description', 'note', 'remarks']) ? { progress_notes: findResponseValue(result.response ?? {}, ['message', 'description', 'note', 'remarks'])?.slice(0, 500) } : {}),
          ...(transaction.provider === 'ktech_dispatching' ? { ticket_id: result.ticketId } : {}),
        pii: mergeSealedPII(existingMetadata.pii, { response: result.response, check_raw: result.raw })
      } as Prisma.InputJsonValue
    }
  });

  if (refundable) {
    await refundWallet({ transactionId: transaction.id, userId: transaction.userId });
    await notifyAsyncResult(transaction, 'failed', result.response);
  } else {
    // No provider refund was reported: keep the charge and explain why once.
    await notifyUser({
      userId: transaction.userId,
      type: 'WALLET',
      title: `${serviceLabelForOutcome(existingMetadata)} was not successful`,
      body: [findResponseValue(result.response, ['message', 'description', 'note', 'remarks'])?.slice(0, 400), `Your request (₦${koboToNaira(transaction.amountKobo).toLocaleString('en-NG', { minimumFractionDigits: 2 })}) could not be completed. The provider did not return a refund for this request, so the charge remains.`].filter(Boolean).join(' '),
      data: { transactionId: transaction.id },
      showAsPopup: true
    });
  }
  await deliverAsyncResult(transaction, result.response, 'failure');
  return { ticketId: result.ticketId, status: 'failed', response: result.response };
}

function serviceLabelForOutcome(metadata: Record<string, unknown>) {
  return String(metadata.service ?? 'Service').replaceAll('_', ' ');
}

/**
 * Refunds the customer for a ticket that was ALREADY closed on our side (FAILED
 * with no refund - the IPE case - or SUCCESS) when the provider later refunds it.
 *
 * refundWallet() is itself idempotent (it atomically claims the REVERSED state),
 * so a redelivered webhook or a webhook racing a poll cannot pay the customer
 * twice. The provider-ledger credit is only recorded for a ticket that had been
 * SUCCESS, because that is the only state in which we had recorded a
 * PURCHASE_DEBIT to offset - a ticket that failed never produced one.
 */
async function refundAfterProviderRefund(
  transaction: Prisma.TransactionGetPayload<Record<string, never>>,
  provider: 'techhub' | 'ktech'
) {
  const wasSuccess = transaction.status === TransactionStatus.SUCCESS;

  // No intermediate status write: refundWallet() moves the row straight to
  // REVERSED from any non-REVERSED state, and if it threw after a pre-write the
  // ticket would be left marked FAILED with the customer still unrefunded.
  await refundWallet({
    transactionId: transaction.id,
    userId: transaction.userId,
    reason: 'provider refunded this request'
  });

  if (wasSuccess && transaction.costKobo) {
    await recordProviderRefundCredit({
      provider,
      amountKobo: transaction.costKobo,
      relatedTransactionId: transaction.id,
      description: `Provider refund: ${transaction.description}`
    }).catch((error) => {
      console.error('[provider-ledger] failed to record provider refund credit for', transaction.id, error);
    });
  }
}

/**
 * Called by POST /api/webhooks/ktech when K-Tech pushes the final outcome of an
 * async ticket (NIN validation / personalization / IPE clearance), so the
 * customer is settled - and refunded on failure - without waiting for them to
 * press "Check status". Returns `handled: false` for a ticket we don't know.
 */
export async function settleKtechTicket(params: {
  ticketId?: string;
  reference?: string;
  clientReference?: string;
  status: 'pending' | 'success' | 'failed';
  response: Record<string, unknown> | null;
  raw: unknown;
}) {
  const identifiers = [
    ...(params.ticketId ? [
      { providerRef: params.ticketId },
      // Older async rows retained the upstream ticket only in JSON metadata.
      { metadata: { path: ['ticket_id'], equals: params.ticketId } }
    ] : []),
    ...(params.reference ? [{ reference: params.reference }] : []),
    ...(params.reference ? [{ metadata: { path: ['provider_reference'], equals: params.reference } }] : []),
    ...(params.clientReference ? [
      { id: params.clientReference },
      { reference: params.clientReference },
      { metadata: { path: ['client_reference'], equals: params.clientReference } }
    ] : [])
  ];
  if (identifiers.length === 0) return { handled: false as const };
  let transaction = await prisma.transaction.findFirst({
    where: {
      // Some existing MariaDigital async rows were created while the provider
      // was labelled Techhub; MDL callbacks identify the same stored ticket.
      // Accept both provider labels, while still requiring an identity request
      // and an exact ticket/reference match.
      provider: { in: ['ktech', 'techhub', 'ktech_dispatching'] },
      type: { in: [TransactionType.IDENTITY_SERVICE_REQUEST, TransactionType.CAC_SERVICE_REQUEST] },
      OR: identifiers
    }
  });
  // Older rows can lack a searchable provider_reference; K-Tech may also send
  // a retry after polling has already closed the ticket. Search a bounded set
  // of recent terminal as well as pending requests, then save the exact mapping
  // so subsequent webhook retries take the indexed lookup path above.
  if (!transaction && params.reference) {
    const candidateTransactions = await prisma.transaction.findMany({
      where: {
        provider: { in: ['ktech', 'techhub', 'ktech_dispatching'] },
        type: { in: [TransactionType.IDENTITY_SERVICE_REQUEST, TransactionType.CAC_SERVICE_REQUEST] },
        status: { in: [TransactionStatus.PENDING, TransactionStatus.SUCCESS, TransactionStatus.FAILED, TransactionStatus.REVERSED] }
      },
      orderBy: { updatedAt: 'desc' },
      take: 500
    });
    transaction = candidateTransactions.find((candidate) => {
      const pii = decryptTransactionPII(candidate.metadata);
      return ktechProviderReference(pii?.submit_raw) === params.reference;
    }) ?? null;
    if (transaction) {
      const metadata = transaction.metadata as Record<string, unknown> | null;
      await prisma.transaction.update({
        where: { id: transaction.id },
        data: { metadata: { ...metadata, provider_reference: params.reference } as Prisma.InputJsonValue }
      });
    }
  }
  if (!transaction) return { handled: false as const };

  const outcome = await settleAsyncTransaction(transaction, {
    ...params,
    ticketId: params.ticketId ?? transaction.providerRef ?? transaction.reference
  });
  return { handled: true as const, transactionId: transaction.id, status: outcome.status };
}

export function submitDelinking(params: { userId: string; nin: string; email: string; idempotencyKey?: string }) {
  return submitAsyncService({
    userId: params.userId,
    service: 'NIN_DELINKING',
    description: 'NIN delinking request',
    operational: {},
    pii: { nin: params.nin, email: params.email },
    idempotencyKey: params.idempotencyKey,
    provider: 'techhub',
    call: () => techhubService.submitDelinking(params.nin, params.email)
  });
}
export function checkDelinkingStatus(params: { userId: string; ticketId: string }) {
  return checkAsyncServiceStatus({
    userId: params.userId,
    ticketId: params.ticketId,
    call: (id) => techhubService.checkDelinking(id)
  });
}

export function submitNinValidation(params: { userId: string; nin: string; validationType?: string; idempotencyKey?: string }) {
  const service = NIN_VALIDATION_SERVICE_BY_TYPE[params.validationType ?? 'nin_validation'] ?? 'NIN_VALIDATION_GENERAL';
  return activeNimcServiceAccount().then((providerAccount) =>
    submitAsyncService({
      userId: params.userId,
      service,
      provider: 'ktech',
      providerAccount,
      description: `NIN validation request (${params.validationType ?? 'nin_validation'})`,
      operational: { validation_type: params.validationType ?? 'nin_validation', provider: 'ktech', provider_account: providerAccount },
      pii: { nin: params.nin },
      idempotencyKey: params.idempotencyKey,
      call: (reference) => providerAccount === 'nimc_aggregator_api'
        ? ktechValidationService.submitNinValidation(params.nin, params.validationType, reference)
        : ktechService.submitNinValidation(params.nin, params.validationType, reference)
    })
  );
}
export async function checkNinValidationStatus(params: { userId: string; ticketId: string }) {
  return checkAsyncServiceStatus({ userId: params.userId, ticketId: params.ticketId, call: (id, provider, account) =>
    provider === 'ktech'
      ? (account === 'ktech_verifications' ? ktechService : ktechValidationService).checkNinValidation(id)
      : techhubService.checkNinValidation(id) });
}

export function submitPersonalization(params: { userId: string; trackingId: string; idempotencyKey?: string }) {
  return activeNimcServiceAccount().then((providerAccount) =>
    submitAsyncService({
      userId: params.userId, service: 'NIN_PERSONALIZATION', provider: 'ktech', providerAccount,
      description: 'NIN personalization request', operational: { provider: 'ktech', provider_account: providerAccount }, pii: { tracking_id: params.trackingId },
      idempotencyKey: params.idempotencyKey,
      call: (reference) => providerAccount === 'nimc_aggregator_api'
        ? ktechNimcPersonalizationService.submitPersonalization(params.trackingId, reference)
        : ktechPersonalizationService.submitPersonalization(params.trackingId, reference)
    })
  );
}
export async function checkPersonalizationStatus(params: { userId: string; ticketId: string }) {
  return checkAsyncServiceStatus({ userId: params.userId, ticketId: params.ticketId, call: (id, provider, account) =>
    provider === 'ktech'
      ? (account === 'nimc_aggregator_api' ? ktechNimcPersonalizationService : ktechPersonalizationService).checkPersonalization(id)
      : techhubService.checkPersonalization(id) });
}

export function submitBvnRetrieval(params: {
  userId: string;
  firstName: string;
  lastName: string;
  phoneNumber: string;
  idempotencyKey?: string;
}) {
  // Follows the admin's per-service provider setting (Techhub or K-Tech).
  return asyncProviderForService('BVN_RETRIEVAL').then((provider) =>
    submitAsyncService({
      userId: params.userId,
      service: 'BVN_RETRIEVAL',
      provider,
      description: 'BVN retrieval request',
      operational: { provider },
      pii: { first_name: params.firstName, last_name: params.lastName, phone_number: params.phoneNumber },
      idempotencyKey: params.idempotencyKey,
      call: (reference) => {
        const input = { first_name: params.firstName, last_name: params.lastName, phone_number: params.phoneNumber };
        return provider === 'ktech'
          ? ktechBvnService.submitBvnRetrieval(input, reference)
          : techhubService.submitBvnRetrieval(input);
      }
    })
  );
}
export function checkBvnRetrievalStatus(params: { userId: string; ticketId: string }) {
  return checkAsyncServiceStatus({
    userId: params.userId,
    ticketId: params.ticketId,
    call: (id, provider) =>
      provider === 'ktech' ? ktechBvnService.checkBvnRetrieval(id) : techhubService.checkBvnRetrieval(id)
  });
}

// IPE follows the shared account choice on /admin/providers and keeps that
// account in transaction metadata so polling and manual dispatch use the same key.
export function submitIpeClearance(params: { userId: string; trackingId: string; idempotencyKey?: string }) {
  return activeNimcServiceAccount().then((providerAccount) => submitAsyncService({
    userId: params.userId, service: 'IPE_CLEARANCE', provider: 'ktech', providerAccount,
    description: 'IPE clearance request', operational: { provider: 'ktech', provider_account: providerAccount }, pii: { tracking_id: params.trackingId },
    idempotencyKey: params.idempotencyKey,
    call: (reference) => (providerAccount === 'nimc_aggregator_api' ? ktechIpeService : ktechService).submitIpeClearance(params.trackingId, reference)
  }));
}
export async function checkIpeClearanceStatus(params: { userId: string; ticketId: string }) {
  return checkAsyncServiceStatus({ userId: params.userId, ticketId: params.ticketId, call: (id, provider, account) =>
    provider === 'ktech'
      ? (account === 'ktech_verifications' ? ktechService : ktechIpeService).checkIpeClearance(id)
      : techhubService.checkIpeClearance(id) });
}

export const JAMB_SERVICES = {
  cbt_practice_software: { key: 'JAMB_CBT_PRACTICE', title: 'JAMB CBT Practice Software', apiService: 'cbt_practice_software' },
  original_result: { key: 'JAMB_ORIGINAL_RESULT', title: 'JAMB Original Result', apiService: 'original_result' },
  admission_letter: { key: 'JAMB_ADMISSION_LETTER', title: 'JAMB Admission Letter', apiService: 'admission_letter' },
  exam_slip: { key: 'JAMB_EXAM_SLIP', title: 'JAMB Exam Slip', apiService: 'exam_slip' },
  result_slip: { key: 'JAMB_RESULT_SLIP', title: 'JAMB Result Slip', apiService: 'result_slip' },
  admission_status: { key: 'JAMB_ADMISSION_STATUS', title: 'JAMB Admission Status', apiService: 'admission_status' },
  reprint_registration_slip: { key: 'JAMB_REPRINT_REGISTRATION_SLIP', title: 'JAMB Reprint Registration Slip', apiService: 'reprint_registration_slip' },
  reprint_change_of_course_slip: { key: 'JAMB_REPRINT_CHANGE_OF_COURSE_SLIP', title: 'JAMB Reprint Change of Course Slip', apiService: 'reprint_change_of_course_slip' },
  reprint_original_result_slip: { key: 'JAMB_REPRINT_ORIGINAL_RESULT_SLIP', title: 'JAMB Reprint Original Result Slip', apiService: 'reprint_original_result_slip' },
  caps_score_screenshot: { key: 'JAMB_CAPS_SCORE_SCREENSHOT', title: 'JAMB CAPS Score Screenshot', apiService: 'caps_score_screenshot' },
  retrieve_jamb_email: { key: 'JAMB_RETRIEVE_EMAIL', title: 'Retrieve JAMB Email', apiService: 'retrieve_jamb_email' },
  check_olevel_upload: { key: 'JAMB_OLEVEL_UPLOAD_CHECK', title: "Check O'Level Upload", apiService: 'check_olevel_upload' },
  reprint_indemnity_form: { key: 'JAMB_REPRINT_INDEMNITY_FORM', title: 'JAMB Reprint Indemnity Form', apiService: 'reprint_indemnity_form' },
  check_transfer_approval: { key: 'JAMB_TRANSFER_APPROVAL_CHECK', title: 'Check JAMB Transfer Approval', apiService: 'check_transfer_approval' }
} as const;
export type JambServiceType = keyof typeof JAMB_SERVICES;

export type JambRequestFields = {
  registration_number?: string; candidate_full_name?: string; exam_year?: number;
  email?: string; phone_number?: string; organization_name?: string;
  approximate_staff?: string; approximate_trainees?: string; whatsapp_number?: string;
};

export async function listJambPrices() {
  return Promise.all(Object.entries(JAMB_SERVICES).map(async ([type, item]) => {
    const row = await getOrCreateVerificationPricingRow(item.key);
    return { type, title: item.title, unitPrice: koboToNaira(row.sellingPriceKobo ?? row.providerCostKobo), isActive: row.isActive };
  }));
}

export function submitJambRequest(params: { userId: string; service: JambServiceType; fields: JambRequestFields; idempotencyKey?: string }) {
  const item = JAMB_SERVICES[params.service];
  return submitAsyncService({
    userId: params.userId, service: item.key, provider: 'ktech', description: item.title,
    operational: { jamb_service: params.service, provider: 'ktech' },
    pii: params.fields,
    idempotencyKey: params.idempotencyKey,
    call: (reference) => ktechService.submitIdentityRequest('/identity/jamb', { service: item.apiService, ...params.fields }, reference)
  });
}

export function checkJambRequestStatus(params: { userId: string; reference: string }) {
  return checkAsyncServiceStatus({ userId: params.userId, ticketId: params.reference, call: (id) => ktechService.checkIdentityRequest(id) });
}

// ── Bulk submit (NIN Validation + IPE Clearance) ───────────────────
// Each line is sent through the SAME single-item submit used by the
// one-at-a-time form. That means every line gets its own wallet debit, its
// own ticket, its own refund if the provider rejects it at submit time, and
// the same provider routing (NIN Validation follows the admin's provider
// setting, IPE stays pinned to K-Tech). Neither provider documents a batch
// endpoint, so the fan-out happens here, on our side.
export const BULK_SUBMIT_MAX = 50;
const BULK_CONCURRENCY = 4;

export type BulkSubmitItemResult = {
  input: string;
  status: 'submitted' | 'failed' | 'skipped';
  ticket_id: string | null;
  reference: string | null;
  message: string;
};

export type BulkSubmitSummary = {
  results: BulkSubmitItemResult[];
  submitted_count: number;
  failed_count: number;
  skipped_count: number;
  balance_after: number | null;
  message: string;
};

/**
 * Per-line idempotency key derived from the batch key. Re-sending the same
 * batch (same Idempotency-Key header, e.g. after a dropped connection) replays
 * each line's original request instead of debiting again. The hash keeps the
 * value inside the provider's 8-128 character limit.
 */
function bulkItemIdempotencyKey(batchKey: string | undefined, index: number, input: string) {
  return createHash('sha256').update(`${batchKey ?? randomUUID()}:${index}:${input}`).digest('hex');
}

async function runBulkSubmit(params: {
  inputs: string[];
  idempotencyKey?: string;
  submitOne: (input: string, idempotencyKey: string) => Promise<AsyncSubmitResult>;
}): Promise<BulkSubmitSummary> {
  const results: BulkSubmitItemResult[] = new Array(params.inputs.length);
  const queue: number[] = [];
  const seen = new Set<string>();

  params.inputs.forEach((input, index) => {
    if (seen.has(input)) {
      results[index] = {
        input,
        status: 'skipped',
        ticket_id: null,
        reference: null,
        message: 'Duplicate line in this batch - skipped so it is not charged twice.'
      };
      return;
    }
    seen.add(input);
    queue.push(index);
  });

  let stoppedMessage: string | null = null;
  let balanceAfter: number | null = null;
  let cursor = 0;

  const worker = async () => {
    while (cursor < queue.length) {
      const index = queue[cursor++];
      const input = params.inputs[index];

      if (stoppedMessage) {
        results[index] = { input, status: 'skipped', ticket_id: null, reference: null, message: stoppedMessage };
        continue;
      }

      try {
        const submitted = await params.submitOne(input, bulkItemIdempotencyKey(params.idempotencyKey, index, input));
        balanceAfter = submitted.balanceAfter;
        results[index] = {
          input,
          status: 'submitted',
          ticket_id: submitted.ticketId,
          reference: submitted.reference,
          message: 'Submitted - track it in Recent requests below.'
        };
      } catch (error) {
        // Out of money: every remaining line would fail the same way, so stop
        // here rather than hammer the provider. The line that hit the limit
        // was never debited (the debit is what raised the error).
        if (error instanceof ApiError && error.code === 'INSUFFICIENT_BALANCE') {
          stoppedMessage = 'Not submitted - wallet balance ran out. Top up and submit the remaining lines.';
        }
        results[index] = {
          input,
          status: 'failed',
          ticket_id: null,
          reference: null,
          message: error instanceof Error ? error.message : 'Submission failed.'
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, queue.length) }, () => worker()));

  const submittedCount = results.filter((r) => r.status === 'submitted').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const skippedCount = results.filter((r) => r.status === 'skipped').length;

  return {
    results,
    submitted_count: submittedCount,
    failed_count: failedCount,
    skipped_count: skippedCount,
    balance_after: balanceAfter,
    message: `${submittedCount} submitted, ${failedCount} failed, ${skippedCount} skipped.`
  };
}

export function submitNinValidationBulk(params: { userId: string; nins: string[]; validationType?: string; idempotencyKey?: string }) {
  return runBulkSubmit({
    inputs: params.nins,
    idempotencyKey: params.idempotencyKey,
    submitOne: (nin, idempotencyKey) =>
      submitNinValidation({ userId: params.userId, nin, validationType: params.validationType, idempotencyKey })
  });
}

export function submitIpeClearanceBulk(params: { userId: string; trackingIds: string[]; idempotencyKey?: string }) {
  return runBulkSubmit({
    inputs: params.trackingIds,
    idempotencyKey: params.idempotencyKey,
    submitOne: (trackingId, idempotencyKey) => submitIpeClearance({ userId: params.userId, trackingId, idempotencyKey })
  });
}

export function submitPersonalizationBulk(params: { userId: string; trackingIds: string[]; idempotencyKey?: string }) {
  return runBulkSubmit({
    inputs: params.trackingIds,
    idempotencyKey: params.idempotencyKey,
    submitOne: (trackingId, idempotencyKey) => submitPersonalization({ userId: params.userId, trackingId, idempotencyKey })
  });
}

export type ServiceTicketEntry = {
  transaction_id: string;
  reference: string;
  /** The VerificationServiceKey this request was submitted under - lets a combined
   * table (e.g. Validation's four detail types in one list) label each row correctly. */
  service: string;
  ticket_id: string | null;
  status: string;
  message: string;
  amount: number;
  tracking_id: string | null;
  nin: string | null;
  result_nin: string | null;
  email: string | null;
  has_document: boolean;
  created_at: string;
  updated_at: string;
};

function resultNinFromResponse(response: unknown): string | null {
  const explicit = findResponseValue(response, ['new_nin', 'newnin', 'new nin', 'personalized_nin']);
  if (explicit && /^\d{11}$/.test(explicit)) return explicit;
  const findLabeledNin = (value: unknown): string | null => {
    if (typeof value === 'string') return value.match(/\b(?:new\s*)?nin(?:\s*(?:number|no\.?))?\s*[:=-]\s*(\d{11})(?!\d)/i)?.[1] ?? null;
    if (!value || typeof value !== 'object') return null;
    for (const [key, child] of Object.entries(value)) {
      if (/^(new_?nin|nin|nin_number|personalized_nin)$/i.test(key)) {
        const candidate = String(child).trim();
        if (/^\d{11}$/.test(candidate)) return candidate;
      }
    }
    for (const child of Object.values(value)) {
      const found = findLabeledNin(child);
      if (found) return found;
    }
    return null;
  };
  return findLabeledNin(response);
}

function asyncArtifact(pii: Record<string, unknown> | null, keys: string[]) {
  const visited = new Set<object>();
  const visit = (value: unknown): string | null => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || visited.has(value)) return null;
    visited.add(value);
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    for (const [key, child] of Object.entries(record)) {
      if (/pdf|slip|file|document|result|response|data|user_data/i.test(key)) {
        const found = visit(child);
        if (found) return found;
      }
    }
    return null;
  };
  return visit(pii);
}

function friendlyTicketMessage(status: TransactionStatus): string {
  switch (status) {
    case TransactionStatus.SUCCESS:
      return 'Completed';
    case TransactionStatus.FAILED:
      return 'Rejected — refunded to wallet';
    case TransactionStatus.REVERSED:
      return 'Reversed — refunded to wallet';
    default:
      return 'Submitted, awaiting provider response';
  }
}

/**
 * Every async (ticket-based) service submitted through submitAsyncService()
 * above shares the same shape: TransactionType.IDENTITY_SERVICE_REQUEST,
 * with `service` on the metadata. Unlike listVerificationHistory (the
 * `/history` route), this deliberately does NOT filter to
 * status: SUCCESS only or a 7-day window — Personalization, BVN Retrieval,
 * IPE Clearance and NIN Validation can all sit PENDING for hours to weeks,
 * and the reference screenshots' "Transactions" tables are specifically
 * there to track a request while it's still in that state, with a
 * "Check Status" action per row (see PersonalizationPage.tsx /
 * BvnRetrievalPage.tsx on the frontend).
 */
export async function listServiceTickets(userId: string, services: string | string[]): Promise<ServiceTicketEntry[]> {
  const wanted = new Set(Array.isArray(services) ? services : [services]);
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const transactions = await prisma.transaction.findMany({
    where: { userId, type: TransactionType.IDENTITY_SERVICE_REQUEST, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: 200
  });

  return transactions
    .filter((transaction) => {
      const metadata = transaction.metadata as Record<string, unknown> | null;
      return typeof metadata?.service === 'string' && wanted.has(metadata.service);
    })
    .slice(0, 30)
    .map((transaction) => {
      const metadata = transaction.metadata as Record<string, unknown> | null;
      const pii = openPII<Record<string, unknown> & { tracking_id?: string; nin?: string; email?: string }>(metadata?.pii);
      const manualDispatchRequired = metadata?.manual_dispatch_required === true;
      const service = String(metadata?.service ?? '');
      const completed = transaction.status === TransactionStatus.SUCCESS;
      const resultNin = completed && (service === 'IPE_CLEARANCE' || service === 'NIN_PERSONALIZATION')
        ? resultNinFromResponse(pii?.response) ?? resultNinFromResponse(pii?.check_raw) ?? resultNinFromResponse(metadata?.progress_notes)
        : completed && service.startsWith('NIN_VALIDATION_') && typeof pii?.nin === 'string' && /^\d{11}$/.test(pii.nin)
          ? pii.nin : null;
      return {
        transaction_id: transaction.id,
        reference: transaction.reference,
        service: String(metadata?.service ?? ''),
        ticket_id: typeof metadata?.ticket_id === 'string' ? metadata.ticket_id : null,
        status: transaction.status.toLowerCase(),
       message: manualDispatchRequired
         ? 'The provider did not accept the request yet. It is queued for admin dispatch.'
         : findResponseValue(pii?.response, ['message', 'description', 'note', 'remarks'])?.slice(0, 500) || friendlyTicketMessage(transaction.status),
        amount: koboToNaira(transaction.amountKobo),
        tracking_id: typeof pii?.tracking_id === 'string' ? pii.tracking_id : null,
        nin: typeof pii?.nin === 'string' ? pii.nin : null,
        result_nin: resultNin,
        email: typeof pii?.email === 'string' ? pii.email : null,
        has_document: Boolean(asyncArtifact(pii, [
          'pdf_base64', 'certificate_pdf_base64', 'attestation_pdf_base64',
          'publication_pdf_base64', 'submission_pdf_base64', 'file_base64',
          'document_base64', 'base64_data', 'file_data'
        ]) || asyncArtifact(pii, ['pdf_url', 'slip_url', 'download_url', 'file_url', 'document_url', 'certificate_url', 'certificate_pdf_url', 'result_url', 'report_url'])),
        created_at: transaction.createdAt.toISOString(),
        updated_at: transaction.updatedAt.toISOString()
      };
    });
}

/**
 * Decrypts the PII sealed on a verification Transaction's metadata. Call only
 * from SUPER_ADMIN-gated, audit-logged admin views/actions; never from a
 * user-facing endpoint.
 */
export function decryptTransactionPII(metadata: unknown): Record<string, unknown> | null {
  const parsed = metadata as Record<string, unknown> | null;
  return openPII(parsed?.pii);
}

const MANUALLY_DISPATCHABLE_KTECH_SERVICES = new Set<string>([
  'NIN_DELINKING',
  'NIN_VALIDATION_GENERAL',
  'NIN_VALIDATION_NO_RECORD',
  'NIN_VALIDATION_SIM',
  'NIN_VALIDATION_BANK',
  'NIN_VALIDATION_UPDATE_RECORDS',
  'NIN_VALIDATION_MODIFICATION',
  'NIN_VALIDATION_PHOTO_ERROR',
  'NIN_VALIDATION_VNIN',
  'NIN_PERSONALIZATION',
  'BVN_RETRIEVAL',
  'IPE_CLEARANCE',
  ...Object.values(JAMB_SERVICES).map((entry) => entry.key)
]);

/**
 * Manually route an existing, already-debited async ticket to K-Tech when no
 * provider/ticket was recorded at initial submission. Reuses the transaction
 * reference as K-Tech's idempotency key so retries cannot create duplicate
 * provider jobs or charge the user again.
 */
export async function manuallyDispatchPendingTicketToKtech(transactionId: string) {
  const transaction = await prisma.transaction.findUnique({ where: { id: transactionId } });
  if (!transaction || transaction.type !== TransactionType.IDENTITY_SERVICE_REQUEST) {
    return { ok: false as const, message: 'This is not a supported identity ticket.' };
  }
  const pendingMetadata = transaction.metadata as Record<string, unknown> | null;
  const awaitingManualDispatch = pendingMetadata?.manual_dispatch_required === true
    && Boolean(transaction.providerRef?.startsWith('MANUAL-'));
  if (transaction.status !== TransactionStatus.PENDING || transaction.provider !== null || (transaction.providerRef !== null && !awaitingManualDispatch)) {
    return { ok: false as const, message: 'This request is no longer available for manual dispatch.' };
  }

  const metadata = transaction.metadata as Record<string, unknown> | null;
  const service = typeof metadata?.service === 'string' ? metadata.service : '';
  if (!MANUALLY_DISPATCHABLE_KTECH_SERVICES.has(service)) {
    return { ok: false as const, message: 'K-Tech dispatch is not supported for this service.' };
  }
  const pii = decryptTransactionPII(metadata);
  if (!pii) return { ok: false as const, message: 'The encrypted request details could not be read.' };

  const validationType = typeof metadata?.validation_type === 'string' ? metadata.validation_type : undefined;
  const nin = typeof pii.nin === 'string' ? pii.nin : undefined;
  const trackingId = typeof pii.tracking_id === 'string' ? pii.tracking_id : undefined;
  const requestedAccount = metadata?.provider_account;
  const followsAdminAccountChoice = service.startsWith('NIN_VALIDATION_') || service === 'NIN_PERSONALIZATION' || service === 'IPE_CLEARANCE';
  const dispatchAccount: KtechProviderAccount = followsAdminAccountChoice
    ? await activeNimcServiceAccount()
    : requestedAccount === 'nimc_aggregator_api' || requestedAccount === 'ktech_verifications'
      ? requestedAccount : ktechAccountForService(service);
  const dispatchProvider = service === 'NIN_DELINKING' ? 'techhub' : 'ktech';
  const jambFields = Object.fromEntries(
    ['registration_number', 'candidate_full_name', 'exam_year', 'email', 'phone_number', 'organization_name', 'approximate_staff', 'approximate_trainees', 'whatsapp_number']
      .filter((key) => pii[key] !== undefined)
      .map((key) => [key, pii[key]])
  );
  if (service === 'NIN_DELINKING' && (!nin || typeof pii.email !== 'string' || !pii.email)) {
    return { ok: false as const, message: 'The NIN delinking request is missing its NIN or email address.' };
  }
  if (service === 'BVN_RETRIEVAL' && (!pii.first_name || !pii.last_name || !pii.phone_number)) {
    return { ok: false as const, message: 'The BVN retrieval request is missing a name or phone number.' };
  }
  if (service.startsWith('NIN_VALIDATION_') && !nin) {
    return { ok: false as const, message: 'The NIN is missing from this request.' };
  }
  if ((service === 'NIN_PERSONALIZATION' || service === 'IPE_CLEARANCE') && !trackingId) {
    return { ok: false as const, message: 'The tracking ID is missing from this request.' };
  }

  const jambService = typeof metadata?.jamb_service === 'string'
    ? JAMB_SERVICES[metadata.jamb_service as JambServiceType] : undefined;
  try {
    if (service !== 'NIN_DELINKING') {
      (service === 'BVN_RETRIEVAL' ? ktechBvnService
        : service === 'NIN_PERSONALIZATION' ? (dispatchAccount === 'nimc_aggregator_api' ? ktechNimcPersonalizationService : ktechPersonalizationService)
        : service === 'IPE_CLEARANCE' ? (dispatchAccount === 'nimc_aggregator_api' ? ktechIpeService : ktechService)
          : service.startsWith('NIN_VALIDATION_') ? (dispatchAccount === 'nimc_aggregator_api' ? ktechValidationService : ktechService)
            : ktechService).assertConfigured();
    }
  } catch {
    const keyName = service === 'BVN_RETRIEVAL' ? 'KTECH_VERIFICATIONS_BVN_API_KEY'
      : service === 'NIN_PERSONALIZATION'
        ? (dispatchAccount === 'nimc_aggregator_api' ? 'NIMC_AGGREGATOR_PERSONALIZATION_API_KEY' : 'KTECH_VERIFICATIONS_PERSONALIZATION_API_KEY')
        : service === 'IPE_CLEARANCE'
          ? (dispatchAccount === 'nimc_aggregator_api' ? 'NIMC_AGGREGATOR_IPE_API_KEY' : 'KTECH_VERIFICATIONS_ASYNC_API_KEY')
          : service.startsWith('NIN_VALIDATION_')
            ? (dispatchAccount === 'nimc_aggregator_api' ? 'NIMC_AGGREGATOR_VALIDATION_API_KEY' : 'KTECH_VERIFICATIONS_ASYNC_API_KEY')
            : 'KTECH_VERIFICATIONS_ASYNC_API_KEY';
    return { ok: false as const, message: `Provider is not configured. Check ${keyName}.` };
  }

  const claimed = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: TransactionStatus.PENDING, provider: null, providerRef: transaction.providerRef },
    data: { provider: 'ktech_dispatching' }
  });
  if (claimed.count !== 1) return { ok: false as const, message: 'Another admin has already picked up this request.' };

  let result: TechhubAsyncSubmitResult;
  try {
    result = service === 'NIN_DELINKING'
      ? await techhubService.submitDelinking(nin!, String(pii.email ?? ''))
      : jambService
        ? await ktechService.submitIdentityRequest('/identity/jamb', { service: jambService.apiService, ...jambFields }, transaction.reference)
        : service === 'BVN_RETRIEVAL'
          ? await ktechBvnService.submitBvnRetrieval({
              first_name: String(pii.first_name), last_name: String(pii.last_name), phone_number: String(pii.phone_number)
            }, transaction.reference)
        : service.startsWith('NIN_VALIDATION_')
      ? await (dispatchAccount === 'nimc_aggregator_api' ? ktechValidationService : ktechService).submitNinValidation(nin!, validationType, transaction.reference)
      : service === 'NIN_PERSONALIZATION'
        ? await (dispatchAccount === 'nimc_aggregator_api' ? ktechNimcPersonalizationService : ktechPersonalizationService).submitPersonalization(trackingId!, transaction.reference)
        : await (dispatchAccount === 'nimc_aggregator_api' ? ktechIpeService : ktechService).submitIpeClearance(trackingId!, transaction.reference);
  } catch (error) {
    result = { ok: false, message: error instanceof Error ? error.message : 'K-Tech dispatch failed.', raw: null };
  }

  if (!result.ok || !result.ticketId) {
    const attempt = {
      provider: dispatchProvider,
      attempted_at: new Date().toISOString(),
      error: result.message || 'K-Tech did not return a ticket ID.'
    };
    const manualTicketId = `MANUAL-${transaction.reference}`;
    const failureText = attempt.error.slice(0, 700);
    const insufficientBalance = /insufficient.{0,30}balance|balance.{0,30}insufficient|low.{0,20}balance|wallet.{0,30}(empty|low|insufficient)/i.test(`${failureText} ${JSON.stringify(result.raw ?? {})}`);
    await prisma.transaction.updateMany({
      where: { id: transaction.id, provider: 'ktech_dispatching', status: TransactionStatus.PENDING },
      data: {
        provider: null,
        providerRef: manualTicketId,
        metadata: { ...metadata, ...(followsAdminAccountChoice ? { provider_account: dispatchAccount } : {}), ticket_id: manualTicketId, manual_dispatch_required: true,
          provider_submit_failure: { provider: service === 'NIN_DELINKING' ? 'techhub' : 'ktech', failed_at: attempt.attempted_at, reason: failureText, insufficient_balance: insufficientBalance },
          manual_provider_dispatch: attempt } as Prisma.InputJsonValue
      }
    });
    const completedByWebhook = await prisma.transaction.findUnique({ where: { id: transaction.id } });
    if (completedByWebhook?.provider === 'ktech' && completedByWebhook.providerRef) {
      return { ok: true as const, ticketId: completedByWebhook.providerRef, reference: transaction.reference };
    }
    await emailAsyncDispatchAttention(transaction.id, failureText);
    return { ok: false as const, message: attempt.error };
  }

  const dispatchedAt = new Date().toISOString();
  const providerReference = ktechProviderReference(result.raw);
  await prisma.transaction.updateMany({
    where: { id: transaction.id, provider: 'ktech_dispatching', status: TransactionStatus.PENDING },
    data: {
      provider: dispatchProvider,
      providerRef: result.ticketId,
      metadata: {
        ...metadata,
        ...providerAccountMetadata(service, 'ktech', dispatchAccount),
        provider: dispatchProvider,
        ticket_id: result.ticketId,
        manual_dispatch_required: false,
        provider_submit_failure: null,
        ...(providerReference ? { provider_reference: providerReference } : {}),
        manual_provider_dispatch: { provider: 'ktech', attempted_at: dispatchedAt, dispatched_at: dispatchedAt },
        pii: mergeSealedPII(metadata?.pii, { submit_raw: result.raw })
      } as Prisma.InputJsonValue
    }
  });
  void emailTicketSubmitted(transaction.id);
  return { ok: true as const, ticketId: result.ticketId, reference: transaction.reference };
}

/** Dispatch an already-paid TIN request to K-Tech's documented async TIN endpoint. */
export async function manuallyDispatchPendingTinToKtech(transactionId: string) {
  const transaction = await prisma.transaction.findUnique({ where: { id: transactionId } });
  if (!transaction || transaction.type !== TransactionType.TIN_CERTIFICATE_REQUEST) {
    return { ok: false as const, message: 'This is not a TIN request.' };
  }
  if (transaction.status !== TransactionStatus.PENDING || transaction.provider !== null || transaction.providerRef !== null) {
    return { ok: false as const, message: 'This request is no longer available for manual dispatch.' };
  }
  const metadata = transaction.metadata as Record<string, unknown> | null;
  const pii = decryptTransactionPII(metadata);
  if (!pii) return { ok: false as const, message: 'The encrypted TIN request details could not be read.' };

  const requestType = metadata?.tin_type;
  let body: Record<string, unknown>;
  if (requestType === 'individual') {
    const nin = typeof pii.nin_number === 'string' ? pii.nin_number : '';
    const firstName = typeof pii.first_name === 'string' ? pii.first_name : '';
    const surname = typeof pii.surname === 'string' ? pii.surname : '';
    const dateOfBirth = typeof pii.date_of_birth === 'string' ? pii.date_of_birth : '';
    if (!/^\d{11}$/.test(nin) || !firstName || !surname || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
      return { ok: false as const, message: 'The individual TIN request is missing required details.' };
    }
    body = { tin_type: 'individual', nin, first_name: firstName, last_name: surname, date_of_birth: dateOfBirth };
  } else if (requestType === 'corporate') {
    const rcNumber = typeof pii.rc_number === 'string' ? pii.rc_number : '';
    const organizationType = typeof pii.organization_type === 'string' ? pii.organization_type : '';
    if (!rcNumber || organizationType.length < 2) {
      return { ok: false as const, message: 'The company TIN request is missing required details.' };
    }
    body = { tin_type: 'company', business_type: organizationType, business_reg_no: rcNumber };
  } else {
    return { ok: false as const, message: 'The TIN request type is not supported by K-Tech.' };
  }

  try { ktechService.assertConfigured(); }
  catch { return { ok: false as const, message: 'K-Tech is not configured. Check KTECH_VERIFICATIONS_ASYNC_API_KEY.' }; }

  const claimed = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: TransactionStatus.PENDING, provider: null, providerRef: null },
    data: { provider: 'ktech_dispatching' }
  });
  if (claimed.count !== 1) return { ok: false as const, message: 'Another admin has already picked up this request.' };

  let result: Awaited<ReturnType<typeof ktechService.submitTinGeneration>>;
  try { result = await ktechService.submitTinGeneration(body, transaction.reference); }
  catch (error) { result = { ok: false, message: error instanceof Error ? error.message : 'K-Tech TIN dispatch failed.', raw: null }; }

  if (!result.ok || !result.reference) {
    const attempt = { provider: 'ktech', attempted_at: new Date().toISOString(), error: result.message || 'K-Tech did not return a TIN reference.' };
    await prisma.transaction.updateMany({
      where: { id: transaction.id, provider: 'ktech_dispatching', status: TransactionStatus.PENDING },
      data: { provider: null, metadata: { ...metadata, manual_provider_dispatch: attempt } as Prisma.InputJsonValue }
    });
    return { ok: false as const, message: attempt.error };
  }

  const dispatchedAt = new Date().toISOString();
  await prisma.transaction.updateMany({
    where: { id: transaction.id, provider: 'ktech_dispatching', status: TransactionStatus.PENDING },
    data: {
      provider: 'ktech', providerRef: result.reference,
      metadata: {
        ...metadata, ...providerAccountMetadata(typeof metadata?.service === 'string' ? metadata.service : 'TIN_INDIVIDUAL', 'ktech'), provider: 'ktech', provider_ref: result.reference,
        manual_provider_dispatch: { provider: 'ktech', attempted_at: dispatchedAt, dispatched_at: dispatchedAt },
        pii: mergeSealedPII(metadata?.pii, { submit_raw: result.raw })
      } as Prisma.InputJsonValue
    }
  });
  return { ok: true as const, providerReference: result.reference, reference: transaction.reference };
}

export async function manuallyDispatchPendingCacToKtech(transactionId: string) {
  const transaction = await prisma.transaction.findUnique({ where: { id: transactionId } });
  if (!transaction || transaction.type !== TransactionType.CAC_SERVICE_REQUEST || transaction.status !== TransactionStatus.PENDING) {
    return { ok: false as const, message: 'Pending CAC request not found.' };
  }
  const metadata = transaction.metadata as Record<string, unknown> | null;
  if (transaction.provider || transaction.providerRef || metadata?.ticket_id) {
    return { ok: false as const, message: 'This CAC request has already been dispatched.' };
  }
  const pii = decryptCacPII(transaction);
  const cacType = typeof metadata?.cac_type === 'string' ? metadata.cac_type : undefined;
  if (!pii || !cacType || !pii.proposed_name_1) return { ok: false as const, message: 'CAC request details are unavailable.' };
  try { ktechService.assertConfigured(); }
  catch { return { ok: false as const, message: 'K-Tech is not configured. Check KTECH_VERIFICATIONS_ASYNC_API_KEY.' }; }

  const claimed = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: TransactionStatus.PENDING, provider: null, providerRef: null },
    data: { provider: 'ktech_dispatching' }
  });
  if (claimed.count !== 1) return { ok: false as const, message: 'Another admin has already picked up this request.' };

  const result = await ktechService.submitIdentityRequest('/identity/cac', {
    type: cacType,
    proposed_name_1: pii.proposed_name_1,
    ...(pii.proposed_name_2 ? { proposed_name_2: pii.proposed_name_2 } : {}),
    details: {
      business_nature: pii.business_nature,
      business_address: pii.business_address,
      proprietor_full_name: pii.proprietor_full_name,
      proprietor_phone: pii.proprietor_phone,
      proprietor_email: pii.proprietor_email,
      proprietor_residential_address: pii.proprietor_residential_address,
      proprietor_date_of_birth: pii.proprietor_date_of_birth,
      proprietor_gender: pii.proprietor_gender,
      proprietor_nin: pii.proprietor_nin,
      supporting_documents: pii.supporting_documents
    }
  }, transaction.reference);
  if (!result.ok || !result.ticketId) {
    await prisma.transaction.updateMany({
      where: { id: transaction.id, provider: 'ktech_dispatching', status: TransactionStatus.PENDING },
      data: { provider: null }
    });
    return { ok: false as const, message: result.message };
  }
  await prisma.transaction.update({
    where: { id: transaction.id },
    data: {
      provider: 'ktech', providerRef: result.ticketId,
      metadata: { ...metadata, ...providerAccountMetadata(`CAC_${cacType.toUpperCase()}`, 'ktech'), ticket_id: result.ticketId, provider_reference: result.ticketId,
        pii: mergeSealedPII(metadata?.pii, { submit_raw: result.raw }) } as Prisma.InputJsonValue
    }
  });
  void emailTicketSubmitted(transaction.id);
  return { ok: true as const, reference: transaction.reference, providerReference: result.ticketId };
}
