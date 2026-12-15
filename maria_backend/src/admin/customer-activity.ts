import type { Router } from 'express';
import { TransactionStatus, TransactionType } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import type { AdminSessionUser } from './auth.js';
import { logAdminAction } from './audit.js';
import { decryptTransactionPII } from '../services/verification.service.js';

declare module 'express-session' {
  interface SessionData { adminUser?: AdminSessionUser; }
}

const usageTypes = [
  TransactionType.DATA_PURCHASE, TransactionType.AIRTIME_PURCHASE,
  TransactionType.ELECTRICITY_PURCHASE, TransactionType.CABLE_PURCHASE,
  TransactionType.RESULT_PIN, TransactionType.SMS, TransactionType.NIN_VERIFICATION,
  TransactionType.BVN_VERIFICATION, TransactionType.IDENTITY_SERVICE_REQUEST,
  TransactionType.NIN_MODIFICATION, TransactionType.BVN_LICENSE_ONBOARDING,
  TransactionType.CAC_SERVICE_REQUEST, TransactionType.BVN_MODIFICATION,
  TransactionType.TIN_CERTIFICATE_REQUEST,
  TransactionType.BIRTH_ATTESTATION, TransactionType.NEWSPAPER_PUBLICATION,
  TransactionType.BVN_CRM
] as const;

const validationServiceKeys = [
  'NIN_VALIDATION_GENERAL', 'NIN_VALIDATION_NO_RECORD', 'NIN_VALIDATION_SIM',
  'NIN_VALIDATION_BANK', 'NIN_VALIDATION_UPDATE_RECORDS', 'NIN_VALIDATION_MODIFICATION',
  'NIN_VALIDATION_PHOTO_ERROR', 'NIN_VALIDATION_VNIN'
];

const money = (kobo: bigint) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] ?? char);

/** AdminJS companion page for identifying loyal customers and inspecting what
 * they bought. Rankings use successful service transactions; the activity feed
 * includes every service transaction status, including pending and reversed. */
export function registerCustomerActivityRoutes(router: Router) {
  router.get('/customer-activity', async (req, res) => {
    const admin = req.session?.adminUser;
    if (!admin) return res.redirect('/admin/login');
    const requestedDays = Number(req.query.days);
    const days = [7, 30, 90, 365].includes(requestedDays) ? requestedDays : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const serviceWhere = { type: { in: [...usageTypes] }, createdAt: { gte: since } };
    const successfulWhere = { ...serviceWhere, status: TransactionStatus.SUCCESS };
    const asyncServiceWhere = { type: TransactionType.IDENTITY_SERVICE_REQUEST, createdAt: { gte: since } };
    const [grouped, recent, totalIpe, validationCounts, totalBvnRetrieval, totalAsyncServices, totalNinVerifications] = await Promise.all([
      prisma.transaction.groupBy({ by: ['userId'], where: successfulWhere, _count: { _all: true }, _sum: { amountKobo: true }, _max: { createdAt: true } }),
      prisma.transaction.findMany({
        where: serviceWhere, take: 100, orderBy: { createdAt: 'desc' },
        select: { id: true, type: true, status: true, amountKobo: true, description: true, createdAt: true, metadata: true, user: { select: { fullName: true, email: true } } }
      }),
      prisma.transaction.count({ where: { ...asyncServiceWhere, metadata: { path: ['service'], equals: 'IPE_CLEARANCE' } } }),
      Promise.all(validationServiceKeys.map((service) => prisma.transaction.count({ where: { ...asyncServiceWhere, metadata: { path: ['service'], equals: service } } }))),
      prisma.transaction.count({ where: { ...asyncServiceWhere, metadata: { path: ['service'], equals: 'BVN_RETRIEVAL' } } }),
      prisma.transaction.count({ where: asyncServiceWhere }),
      prisma.transaction.count({ where: { type: TransactionType.NIN_VERIFICATION, createdAt: { gte: since } } })
    ]);
    const totalValidation = validationCounts.reduce((sum, count) => sum + count, 0);
    const canViewFullIdentifiers = admin.role === 'SUPER_ADMIN';
    if (canViewFullIdentifiers && recent.length > 0) {
      await logAdminAction({
        adminId: admin.id,
        action: 'VIEW_CUSTOMER_ACTIVITY_IDENTIFIERS',
        targetType: 'CustomerActivity',
        metadata: { periodDays: days, transactionIds: recent.map((tx) => tx.id), count: recent.length }
      });
    }
    const ranked = [...grouped].sort((a, b) => Number(b._sum.amountKobo ?? 0n) - Number(a._sum.amountKobo ?? 0n)).slice(0, 30);
    const users = await prisma.user.findMany({ where: { id: { in: ranked.map((row) => row.userId) } }, select: { id: true, fullName: true, email: true } });
    const usersById = new Map(users.map((user) => [user.id, user]));
    const totalKobo = grouped.reduce((total, row) => total + (row._sum.amountKobo ?? 0n), 0n);
    const totalPurchases = grouped.reduce((total, row) => total + row._count._all, 0);
    const options = [7, 30, 90, 365].map((value) => `<option value="${value}" ${value === days ? 'selected' : ''}>Last ${value} days</option>`).join('');
    const rankings = ranked.map((row, index) => {
      const user = usersById.get(row.userId);
      return `<tr><td>${index + 1}</td><td><b>${esc(user?.fullName ?? 'Unknown user')}</b><br><small>${esc(user?.email ?? '')}</small></td><td>${row._count._all}</td><td><b>${money(row._sum.amountKobo ?? 0n)}</b></td><td>${row._max.createdAt?.toLocaleString() ?? '—'}</td></tr>`;
    }).join('');
    const statusColor: Record<TransactionStatus, string> = { PENDING: '#a16207', SUCCESS: '#15803d', FAILED: '#b91c1c', REVERSED: '#6b7280' };
    const submittedIdentifiers = (metadataValue: unknown) => {
      const pii = decryptTransactionPII(metadataValue);
      if (!pii) return [] as Array<{ label: string; value: string }>;
      const fields: Array<[string, string[]]> = [
        ['NIN', ['nin', 'nin_number', 'new_nin']],
        ['BVN', ['bvn', 'bvn_number', 'new_bvn']],
        ['Tracking ID', ['tracking_id', 'trackingId']],
        ['Phone', ['phone', 'phone_number']]
      ];
      const output: Array<{ label: string; value: string }> = [];
      for (const [label, keys] of fields) {
        for (const key of keys) {
          const value = pii[key];
          if (typeof value === 'string' && value.trim()) output.push({ label, value: value.trim() });
          else if (Array.isArray(value)) {
            for (const item of value.slice(0, 25)) {
              if (typeof item === 'string' && item.trim()) output.push({ label, value: item.trim() });
            }
          }
          if (output.some((item) => item.label === label)) break;
        }
      }
      return output;
    };
    const activity = recent.map((tx) => {
      const identifiers = canViewFullIdentifiers
        ? submittedIdentifiers(tx.metadata).map(({ label, value }) => `<div><b>${esc(label)}:</b> ${esc(value)}</div>`).join('') || '—'
        : '<small>Full IDs are restricted to Super Admins</small>';
      return `<tr><td><b>${esc(tx.user.fullName)}</b><br><small>${esc(tx.user.email)}</small></td><td>${esc(tx.description)}</td><td>${esc(tx.type.replaceAll('_', ' '))}</td><td>${identifiers}</td><td><b style="color:${statusColor[tx.status]}">${esc(tx.status)}</b></td><td>${money(tx.amountKobo)}</td><td>${tx.createdAt.toLocaleString()}</td></tr>`;
    }).join('');
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Customer Activity</title><style>body{font-family:Arial,sans-serif;background:#f5f6f8;color:#18212f;margin:0;padding:28px}a{color:#8b6c00}.top{display:flex;justify-content:space-between;align-items:center;gap:16px}.cards{display:flex;gap:14px;flex-wrap:wrap;margin:20px 0}.card{background:#fff;border-radius:10px;padding:18px;min-width:180px;box-shadow:0 1px 4px #0001}.value{font-size:25px;font-weight:bold;margin-top:7px}.service-counts .card{border-top:3px solid #d4af37}.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:950px;background:#fff;margin:12px 0 28px;box-shadow:0 1px 4px #0001}th,td{text-align:left;padding:12px;border-bottom:1px solid #eee;vertical-align:top}th{background:#d4af37;color:#111}small{color:#64748b}select,button{padding:9px;border-radius:6px;border:1px solid #ccc}button{background:#d4af37;font-weight:bold;cursor:pointer}</style></head><body><div class="top"><div><h1>Customer Activity</h1><p>All customer service requests, including instant purchases and services being processed. Rankings count successful services only.</p></div><a href="/admin">← Back to Admin Dashboard</a></div><form method="get"><label>Period <select name="days">${options}</select></label> <button type="submit">Apply</button></form><div class="cards service-counts"><div class="card">Total IPE Requests<div class="value">${totalIpe}</div></div><div class="card">Total Validation<div class="value">${totalValidation}</div></div><div class="card">Total BVN Retrieval<div class="value">${totalBvnRetrieval}</div></div><div class="card">Total NIN Verifications<div class="value">${totalNinVerifications}</div></div><div class="card">Total Async Services<div class="value">${totalAsyncServices}</div></div></div><div class="cards"><div class="card">Customers with successful activity<div class="value">${grouped.length}</div></div><div class="card">Successful purchases<div class="value">${totalPurchases}</div></div><div class="card">Successful usage<div class="value">${money(totalKobo)}</div></div></div><h2>Top customers — reward candidates</h2><div class="table-wrap"><table><thead><tr><th>#</th><th>Customer</th><th>Purchases</th><th>Total usage</th><th>Last purchase</th></tr></thead><tbody>${rankings || '<tr><td colspan="5">No successful purchases in this period.</td></tr>'}</tbody></table></div><h2>Recent customer activities</h2><div class="table-wrap"><table><thead><tr><th>Customer</th><th>What they bought</th><th>Service</th><th>NIN / BVN / Tracking ID</th><th>Status</th><th>Amount</th><th>When</th></tr></thead><tbody>${activity || '<tr><td colspan="7">No service activity in this period.</td></tr>'}</tbody></table></div></body></html>`);
  });
}
