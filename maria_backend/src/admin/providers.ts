import type { Request, Router } from 'express';
import type { AdminSessionUser } from './auth.js';
import { Prisma, TransactionStatus } from '@prisma/client';
import { nanoid } from 'nanoid';
import { prisma } from '../lib/prisma.js';
import { KTECH_ACCOUNT_SERVICES, ktechProviderAccountStatus, type KtechProviderAccount } from '../services/provider-accounts.service.js';
import { ktechNinService, ktechService } from '../services/ktech.service.js';
import { getPricingSettings, updatePricingSettings } from '../services/pricing-settings.service.js';

declare module 'express-session' {
  interface SessionData { adminUser?: AdminSessionUser; }
}

type ProviderSummary = {
  id: KtechProviderAccount;
  label: string;
  description: string;
  configured: boolean;
  configuredKeys: string[];
  missingKeys: string[];
  total: number;
  pending: number;
  success: number;
  failed: number;
  balance: number | null;
  fundingDetails: unknown;
  subscriptionPlan: unknown;
  subscriptionCheckout: unknown;
  recordsSince: Date | null;
};

// Existing transactions were tagged under the opposite provider card. Keep
// their history mapping separate from balance snapshots, which follow the
// currently configured account keys directly.
const DISPLAY_RECORD_SOURCE: Record<KtechProviderAccount, KtechProviderAccount> = {
  nimc_aggregator_api: 'ktech_verifications',
  ktech_verifications: 'nimc_aggregator_api'
};

function requireFinanceOrSuper(req: Request) {
  const admin = req.session?.adminUser;
  return admin && admin.role !== 'SUPPORT' ? admin : null;
}

function field(req: Request, name: string) {
  const value = (req as unknown as { fields?: Record<string, string | string[] | undefined> }).fields?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

async function loadProviders(): Promise<ProviderSummary[]> {
  const configured = ktechProviderAccountStatus();
  const snapshots = await prisma.providerAccountSnapshot.findMany();
  const snapshotsByAccount = new Map(snapshots.map((snapshot) => [snapshot.providerAccount, snapshot]));
  return Promise.all(configured.map(async (provider) => {
    const recordSource = DISPLAY_RECORD_SOURCE[provider.id];
    const recordsSince = provider.id === 'nimc_aggregator_api'
      ? subscriptionRecordsStart(snapshotsByAccount.get(provider.id)?.subscriptionCheckout)
      : null;
    // Count in one parameterized PostgreSQL query. Using JSONB operators here
    // keeps this independent from Prisma's JSON path filter translation, which
    // can vary by Prisma client version even though the stored metadata is the
    // same JSONB shape.
    const rows = await prisma.$queryRaw<Array<{ status: TransactionStatus; count: bigint }>>(Prisma.sql`
      SELECT "status", COUNT(*)::bigint AS "count"
      FROM "Transaction"
      WHERE (
        "metadata" ->> 'provider_account' = ${recordSource}
        OR (
          "provider" IN ('ktech', 'ktech_dispatching')
          AND ("metadata" ->> 'provider_account' IS NULL OR "metadata" ->> 'provider_account' = ${recordSource})
          AND "metadata" ->> 'service' IN (${Prisma.join(KTECH_ACCOUNT_SERVICES[recordSource].services)})
        )
      )
      ${recordsSince ? Prisma.sql`AND "createdAt" >= ${recordsSince}` : Prisma.empty}
      GROUP BY "status"
    `);
    const counts = new Map(rows.map((row) => [row.status, Number(row.count)]));
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const pending = counts.get(TransactionStatus.PENDING) ?? 0;
    const success = counts.get(TransactionStatus.SUCCESS) ?? 0;
    const failed = (counts.get(TransactionStatus.FAILED) ?? 0) + (counts.get(TransactionStatus.REVERSED) ?? 0);
    return {
      id: provider.id,
      label: provider.label,
      description: provider.description,
      configured: provider.configured,
      configuredKeys: provider.configuredKeys,
      missingKeys: provider.missingKeys,
      total,
      pending,
      success,
      failed,
      balance: snapshotsByAccount.get(provider.id)?.balance ?? null,
      fundingDetails: snapshotsByAccount.get(provider.id)?.fundingDetails ?? null,
      subscriptionPlan: snapshotsByAccount.get(provider.id)?.subscriptionPlan ?? null,
      subscriptionCheckout: snapshotsByAccount.get(provider.id)?.subscriptionCheckout ?? null,
      recordsSince
    };
  }));
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

function fundingRows(value: unknown) {
  return detailRows(value);
}

function subscriptionCheckoutFields(value: unknown) {
  const records: Array<Record<string, unknown>> = [];
  const visit = (item: unknown, depth: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || depth > 4) return;
    const record = item as Record<string, unknown>;
    records.push(record);
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(value, 0);
  records.reverse();
  const find = (...keys: string[]) => {
    for (const record of records) {
      for (const key of keys) {
        const match = Object.entries(record).find(([candidate]) => candidate.toLowerCase() === key.toLowerCase())?.[1];
        if (match !== undefined && match !== null && String(match).trim()) return match;
      }
    }
    return undefined;
  };
  const text = (...keys: string[]) => {
    const found = find(...keys);
    return found === undefined ? '' : String(found);
  };
  return {
    reference: text('reference', 'payment_reference'),
    plan: text('plan_name', 'plan'),
    amount: find('amount', 'subscription_amount', 'exact_amount'),
    accountNumber: text('account_number', 'accountNumber', 'virtual_account_number'),
    accountName: text('account_name', 'accountName', 'virtual_account_name'),
    bank: text('bank_name', 'bankName', 'virtual_account_bank'),
    status: text('payment_status', 'subscription_status', 'status'),
    confirmedAt: text('paid_at', 'payment_confirmed_at', 'confirmed_at', 'activated_at'),
    expiresAt: text('expires_at', 'expiresAt'),
    checkoutUrl: text('checkout_url', 'checkoutUrl', 'payment_url')
  };
}

function subscriptionRecordsStart(value: unknown): Date | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const direct = (value as Record<string, unknown>).records_start_at;
  if (typeof direct !== 'string' && !(direct instanceof Date)) return null;
  const parsed = direct instanceof Date ? new Date(direct.getTime()) : new Date(direct);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function subscriptionPaymentConfirmed(value: unknown) {
  const status = subscriptionCheckoutFields(value).status.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ['paid', 'success', 'successful', 'active', 'activated', 'completed', 'confirmed', 'settled'].includes(status);
}

function subscriptionCheckoutPanel(value: unknown) {
  const fields = subscriptionCheckoutFields(value);
  const amount = typeof fields.amount === 'number' || typeof fields.amount === 'string' ? Number(fields.amount) : NaN;
  const amountText = Number.isFinite(amount)
    ? `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '';
  const rows: Array<[string, string]> = [
    ['Plan', fields.plan],
    ['Exact subscription fee', amountText],
    ['Account number', fields.accountNumber],
    ['Account name', fields.accountName],
    ['Bank', fields.bank],
    ['Payment reference', fields.reference],
    ['Status', fields.status],
    ['Account expiry', fields.expiresAt]
  ].filter((row): row is [string, string] => Boolean(row[1]));
  const details = rows.length
    ? `<div class="subscription-payment-grid">${rows.map(([label, item]) => `<div><span>${escapeHtml(label)}</span><b>${escapeHtml(item)}</b></div>`).join('')}</div>`
    : detailRows(value);
  const paymentLink = /^https:\/\//i.test(fields.checkoutUrl)
    ? `<a class="payment-link" href="${escapeHtml(fields.checkoutUrl)}" target="_blank" rel="noopener noreferrer">Open payment page</a>`
    : '';
  const checkForm = fields.reference
    ? `<form method="post" action="/admin/providers/nimc_aggregator_api/subscription-status"><input type="hidden" name="reference" value="${escapeHtml(fields.reference)}"><button type="submit">Check this payment status</button></form>`
    : '';
  return `<div class="subscription-warning"><strong>Exact amount required.</strong> Only a transfer of the exact NIMC Aggregator subscription fee activates this plan. A different amount may be credited to the partner wallet but will not activate the subscription.</div>${details}${paymentLink}${checkForm}`;
}

function detailRows(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const rows: Array<[string, unknown]> = [];
  const collect = (item: unknown, path: string, depth: number) => {
    if (rows.length >= 80 || /(?:api[_-]?key|token|secret|authorization)/i.test(path)) return;
    if (item === null || item === undefined) return;
    if (Array.isArray(item)) {
      item.slice(0, 30).forEach((child, index) => collect(child, `${path} ${index + 1}`, depth + 1));
      return;
    }
    if (typeof item === 'object' && depth < 4) {
      for (const [key, child] of Object.entries(item as Record<string, unknown>)) collect(child, path ? `${path} · ${key}` : key, depth + 1);
      return;
    }
    rows.push([path, item]);
  };
  collect(value, '', 0);
  return rows.map(([key, item]) => {
    const text = String(item);
    const safeLink = /^https:\/\//i.test(text) ? `<a href="${escapeHtml(text)}" target="_blank" rel="noopener noreferrer">Open payment page</a>` : escapeHtml(text);
    return `<div class="funding-row"><span>${escapeHtml(key.replace(/_/g, ' '))}</span><b>${safeLink}</b></div>`;
  }).join('');
}

function renderPage(providers: ProviderSummary[], selectedAccount: 'nimc_aggregator_api' | 'ktech_verifications', notice?: string, error?: string) {
  const cards = providers.map((provider) => `
    <article class="provider-card">
      <div class="card-heading"><div>${provider.id === 'ktech_verifications' ? '<div class="eyebrow">PARTNER ACCOUNTS</div>' : ''}<h2>${escapeHtml(provider.label)}</h2><p>${escapeHtml(provider.description)}</p></div>
        <span class="health ${provider.configured ? 'ready' : 'missing'}">${provider.configured ? 'ENV KEYS READY' : 'ENV KEYS INCOMPLETE'}</span>
      </div>
      <div class="metrics">
        <div class="metric"><span>Total records</span><b>${provider.total.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Pending</span><b>${provider.pending.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Successful</span><b>${provider.success.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Failed / reversed</span><b>${provider.failed.toLocaleString('en-NG')}</b></div>
      </div>
      ${provider.id === 'nimc_aggregator_api' && provider.recordsSince ? `<p class="record-period">Records counted from the confirmed subscription on ${escapeHtml(provider.recordsSince.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }))}.</p>` : ''}
      <div class="keys"><strong>Environment keys</strong><span>${provider.configuredKeys.length} of ${provider.configuredKeys.length + provider.missingKeys.length} configured</span>
        <div class="key-list">${[...provider.configuredKeys.map((key) => `<code class="key-ok">${escapeHtml(provider.id === 'nimc_aggregator_api' ? key.replace(/^KTECH_/, '') : key)} · configured</code>`), ...provider.missingKeys.map((key) => `<code class="key-missing">${escapeHtml(provider.id === 'nimc_aggregator_api' ? key.replace(/^KTECH_/, '') : key)} · missing</code>`)].join('')}</div>
      </div>
      <section class="account-tools">
        <div class="account-balance"><span>Last reported account balance</span><b>${provider.balance === null ? 'Not checked yet' : `₦${provider.balance.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</b></div>
        <form method="post" action="/admin/providers/${provider.id}/refresh-balance"><button type="submit">Refresh balance</button></form>
        ${provider.id === 'ktech_verifications' ? '<form method="post" action="/admin/providers/ktech_verifications/funding-account"><button type="submit">Get / refresh funding account</button></form>' : ''}
      </section>
      ${provider.id === 'nimc_aggregator_api' ? '<div class="info">The subscription plan already assigned to this account will be used. The business owner’s BVN is sent only to request the ZenithPay virtual account and is not saved here. Pay the exact amount shown, then check the payment reference below.</div>' : ''}
      ${provider.id === 'nimc_aggregator_api' ? `<section class="subscription-tools">
        <div class="subscription-actions">
          <form method="post" action="/admin/providers/nimc_aggregator_api/subscription-plan"><button type="submit">Refresh assigned subscription plan</button></form>
          <form class="checkout-form" method="post" action="/admin/providers/nimc_aggregator_api/subscription-checkout"><label>Business owner's BVN<input name="bvn" inputmode="numeric" pattern="[0-9]{11}" minlength="11" maxlength="11" autocomplete="off" required placeholder="Enter 11-digit BVN"></label><button type="submit" class="gold">Request ZenithPay virtual account</button></form>
        </div>
        <form class="status-form" method="post" action="/admin/providers/nimc_aggregator_api/subscription-status"><label>Payment reference<input name="reference" required autocomplete="off" placeholder="Enter checkout reference"></label><button type="submit">Check payment status</button></form>
        ${provider.subscriptionPlan ? `<details class="funding" open><summary>Assigned subscription plan · services and prices</summary>${detailRows(provider.subscriptionPlan) || '<p class="empty">No plan details returned.</p>'}</details>` : ''}
        ${provider.subscriptionCheckout ? `<section class="subscription-result"><h3>ZenithPay subscription payment</h3>${subscriptionCheckoutPanel(provider.subscriptionCheckout)}</section>` : ''}
      </section>` : ''}
      ${provider.id === 'ktech_verifications' && provider.fundingDetails ? `<details class="funding"><summary>Saved funding account details</summary>${fundingRows(provider.fundingDetails) || '<p class="empty">K-Tech returned no displayable account fields.</p>'}</details>` : ''}
    </article>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Providers | MARIA Digital</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f3f6fb;color:#102b58;font:15px Arial,sans-serif}main{max-width:1180px;margin:0 auto;padding:30px 22px 50px}.top{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:24px}.top h1{font-size:30px;margin:0}.top p{color:#5e7190;margin:7px 0 0}.top a{color:#0b2f73;font-weight:700;text-decoration:none}.provider-card{background:#fff;border:1px solid #d8e3f3;border-radius:16px;padding:24px;margin:18px 0;box-shadow:0 5px 18px #12315c0c}.card-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px}.eyebrow{font-size:11px;letter-spacing:.11em;color:#b38306;font-weight:800}.card-heading h2{margin:7px 0;font-size:23px}.card-heading p{margin:0;color:#667891}.health{padding:8px 12px;border-radius:99px;font-size:11px;font-weight:800;white-space:nowrap}.ready{background:#dcfce7;color:#166534}.missing{background:#fff0d8;color:#92400e}.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:22px 0}.metric{background:#f5f8fd;border:1px solid #e3ebf6;border-radius:11px;padding:15px}.metric span{display:block;color:#60718b;font-size:12px}.metric b{display:block;color:#0b2f73;font-size:25px;margin-top:6px}.record-period{margin:-10px 0 18px;color:#60718b;font-size:12px}.keys{border-top:1px solid #e7edf6;padding:17px 0}.keys>strong{margin-right:12px}.keys>span{color:#667891;font-size:13px}.key-list{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.key-list code{padding:7px 9px;border-radius:8px;font-size:12px}.key-ok{background:#e9f8ef;color:#166534}.key-missing{background:#fff0d8;color:#92400e}.account-tools{border-top:1px solid #e7edf6;padding-top:16px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}.account-balance{min-width:230px;flex:1}.account-balance span,.account-balance b{display:block}.account-balance span{color:#60718b;font-size:12px}.account-balance b{margin-top:5px;font-size:20px}.account-tools button,.subscription-tools button,.subscription-result button{border:0;border-radius:8px;padding:10px 14px;background:#0b2f73;color:white;font-weight:700;cursor:pointer}.subscription-tools{border-top:1px solid #e7edf6;margin-top:16px;padding-top:16px}.subscription-actions{display:flex;gap:10px;flex-wrap:wrap}.subscription-tools button.gold{background:#d4af37;color:#172b4d}.status-form{display:flex;align-items:end;gap:10px;flex-wrap:wrap;margin-top:14px}.status-form label{display:flex;flex-direction:column;gap:5px;color:#60718b;font-size:12px}.status-form input{padding:10px;border:1px solid #cad7e8;border-radius:7px;min-width:250px}.funding{margin-top:16px;border:0;border-top:1px solid #e7edf6;padding-top:14px}.funding-row{display:flex;justify-content:space-between;gap:16px;padding:9px 2px;border-bottom:1px solid #edf1f7}.funding-row span{text-transform:capitalize;color:#60718b}.funding-row b{word-break:break-word;text-align:right}.info{margin-top:16px;padding:12px;border-radius:9px;background:#f2f6ff;color:#405981;font-size:13px}.subscription-result{border-top:1px solid #e7edf6;margin-top:16px;padding-top:16px}.subscription-result h3{margin:0 0 12px;font-size:16px}.subscription-warning{padding:12px 14px;border:1px solid #f2d881;border-radius:9px;background:#fff8df;color:#684d00;margin-bottom:14px;line-height:1.45}.subscription-payment-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.subscription-payment-grid>div{background:#f5f8fd;border:1px solid #e3ebf6;border-radius:9px;padding:12px}.subscription-payment-grid span{display:block;color:#60718b;font-size:11px;text-transform:uppercase;letter-spacing:.04em}.subscription-payment-grid b{display:block;color:#0b2f73;font-size:16px;overflow-wrap:anywhere;margin-top:5px}.subscription-result form{margin-top:14px}.payment-link{display:inline-block;margin-top:14px;color:#0b2f73;font-weight:700}@media(max-width:700px){.top{align-items:flex-start;flex-direction:column}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.card-heading{flex-direction:column}.provider-card{padding:18px}.subscription-payment-grid{grid-template-columns:1fr}}
    .routing{background:#fff;border:1px solid #d8e3f3;border-radius:14px;padding:20px 22px;margin:18px 0;box-shadow:0 5px 18px #12315c0c}.routing h2{margin:0 0 6px;font-size:19px}.routing p{margin:0 0 14px;color:#60718b}.routing form{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.routing select{min-width:300px;padding:11px;border:1px solid #cad7e8;border-radius:8px;color:#102b58;background:#fff}.routing button{border:0;border-radius:8px;padding:11px 15px;background:#0b2f73;color:#fff;font-weight:700;cursor:pointer}.checkout-form{display:flex;align-items:end;gap:10px;flex-wrap:wrap}.checkout-form label{display:flex;flex-direction:column;gap:5px;color:#60718b;font-size:12px}.checkout-form input{padding:10px;border:1px solid #cad7e8;border-radius:7px;min-width:220px}.checkout-form button{border:0;border-radius:8px;padding:10px 14px;background:#d4af37;color:#172b4d;font-weight:700;cursor:pointer}@media(max-width:700px){.routing select{min-width:0;width:100%}.checkout-form input{width:100%}}
    </style></head><body><main><header class="top"><div><h1>Providers</h1><p>Partner accounts, configured environment keys, and request record counts.</p></div><a href="/admin">← Admin dashboard</a></header>${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ''}${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}<section class="routing"><h2>Identity service API routing</h2><p>This choice routes NIN slip verifications, IPE Clearance, NIN Personalization, and NIN Validation through one account. It takes effect on new requests.</p><form method="post" action="/admin/providers/service-routing"><label for="service-account">Active API</label><select id="service-account" name="account"><option value="nimc_aggregator_api" ${selectedAccount === 'nimc_aggregator_api' ? 'selected' : ''}>NIMC Aggregator API · Subscription</option><option value="ktech_verifications" ${selectedAccount === 'ktech_verifications' ? 'selected' : ''}>K-Tech Verifications · Wallet funding</option></select><button type="submit">Save API selection</button></form></section>${cards}</main></body></html>`;
}

export function registerProvidersRoutes(router: Router) {
  router.get('/providers', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const [providers, settings] = await Promise.all([loadProviders(), getPricingSettings()]);
    res.type('html').send(renderPage(
      providers,
      settings.nimcServiceAccount === 'ktech_verifications' ? 'ktech_verifications' : 'nimc_aggregator_api',
      typeof req.query.notice === 'string' ? req.query.notice : undefined,
      typeof req.query.error === 'string' ? req.query.error : undefined
    ));
  });

  router.post('/providers/service-routing', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const account = field(req, 'account');
    if (account !== 'nimc_aggregator_api' && account !== 'ktech_verifications') {
      return res.redirect('/admin/providers?error=Select+a+valid+API+account');
    }
    try {
      await updatePricingSettings({ nimcServiceAccount: account });
      return res.redirect(`/admin/providers?notice=${encodeURIComponent(`Identity services now route through ${account === 'nimc_aggregator_api' ? 'NIMC Aggregator API' : 'K-Tech Verifications'}`)}`);
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Could not update API selection')}`);
    }
  });

  router.post('/providers/:account/refresh-balance', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const account = req.params.account;
    if (account !== 'nimc_aggregator_api' && account !== 'ktech_verifications') {
      return res.redirect('/admin/providers?error=Unknown+provider+account');
    }
    try {
      const service = account === 'nimc_aggregator_api' ? ktechNinService : ktechService;
      const { balance } = await service.getPartnerWalletBalance();
      if (balance === null) return res.redirect('/admin/providers?error=Provider+did+not+return+a+balance');
      await prisma.providerAccountSnapshot.upsert({
        where: { providerAccount: account },
        create: { providerAccount: account, balance },
        update: { balance }
      });
      return res.redirect(`/admin/providers?notice=${encodeURIComponent(`${account === 'nimc_aggregator_api' ? 'NIMC Aggregator API' : 'K-Tech Verifications'} balance updated`)}`);
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Balance refresh failed')}`);
    }
  });

  router.post('/providers/ktech_verifications/funding-account', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    try {
      const data = await ktechService.createPartnerFundingAccount(`admin-funding-${nanoid()}`);
      await prisma.providerAccountSnapshot.upsert({
        where: { providerAccount: 'ktech_verifications' },
        create: { providerAccount: 'ktech_verifications', fundingDetails: data as Prisma.InputJsonValue },
        update: { fundingDetails: data as Prisma.InputJsonValue }
      });
      return res.redirect('/admin/providers?notice=K-Tech+funding+account+details+saved');
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Funding account request failed')}`);
    }
  });

  router.post('/providers/nimc_aggregator_api/subscription-plan', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    try {
      const plan = await ktechNinService.getNinSubscriptionPlan();
      await prisma.providerAccountSnapshot.upsert({
        where: { providerAccount: 'nimc_aggregator_api' },
        create: { providerAccount: 'nimc_aggregator_api', subscriptionPlan: plan as Prisma.InputJsonValue },
        update: { subscriptionPlan: plan as Prisma.InputJsonValue }
      });
      return res.redirect('/admin/providers?notice=NIMC+subscription+plan+updated');
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Could not load subscription plan')}`);
    }
  });

  router.post('/providers/nimc_aggregator_api/subscription-checkout', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const bvn = field(req, 'bvn');
    if (!/^\d{11}$/.test(bvn)) {
      return res.redirect('/admin/providers?error=Enter+the+business+owner%27s+11-digit+BVN+to+request+the+ZenithPay+account');
    }
    try {
      const checkout = await ktechNinService.createNinSubscriptionCheckout(`nimc-subscription-${nanoid()}`, bvn);
      await prisma.providerAccountSnapshot.upsert({
        where: { providerAccount: 'nimc_aggregator_api' },
        create: { providerAccount: 'nimc_aggregator_api', subscriptionCheckout: checkout as Prisma.InputJsonValue },
        update: { subscriptionCheckout: checkout as Prisma.InputJsonValue }
      });
      return res.redirect('/admin/providers?notice=ZenithPay+subscription+virtual+account+requested');
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Could not generate subscription checkout')}`);
    }
  });

  router.post('/providers/nimc_aggregator_api/subscription-status', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const reference = field(req, 'reference');
    if (!reference) return res.redirect('/admin/providers?error=Enter+a+payment+reference');
    try {
      const status = await ktechNinService.checkNinSubscriptionPayment(reference);
      const snapshot = await prisma.providerAccountSnapshot.findUnique({ where: { providerAccount: 'nimc_aggregator_api' } });
      const previous = snapshot?.subscriptionCheckout;
      const previousRecord = previous && typeof previous === 'object' && !Array.isArray(previous)
        ? previous as Record<string, unknown>
        : {};
      const previousFields = subscriptionCheckoutFields(previous);
      const alreadyStarted = subscriptionRecordsStart(previous) !== null;
      const checkout: Record<string, unknown> = Object.keys(previousRecord).length
        ? { ...previousRecord, last_status_check: status }
        : { last_status_check: status };
      if (previousFields.reference === reference && subscriptionPaymentConfirmed(status) && !alreadyStarted) {
        const confirmedAt = subscriptionCheckoutFields(status).confirmedAt;
        const parsedConfirmedAt = confirmedAt ? new Date(confirmedAt) : null;
        checkout.records_start_at = parsedConfirmedAt && !Number.isNaN(parsedConfirmedAt.getTime())
          ? parsedConfirmedAt.toISOString()
          : new Date().toISOString();
      }
      await prisma.providerAccountSnapshot.upsert({
        where: { providerAccount: 'nimc_aggregator_api' },
        create: { providerAccount: 'nimc_aggregator_api', subscriptionCheckout: checkout as Prisma.InputJsonValue },
        update: { subscriptionCheckout: checkout as Prisma.InputJsonValue }
      });
      const notice = checkout.records_start_at
        ? 'Subscription+payment+confirmed+and+NIMC+records+counter+started'
        : 'ZenithPay+subscription+payment+status+updated';
      return res.redirect(`/admin/providers?notice=${notice}`);
    } catch (error) {
      return res.redirect(`/admin/providers?error=${encodeURIComponent(error instanceof Error ? error.message : 'Could not check payment status')}`);
    }
  });
}
