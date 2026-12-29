import type { Request, Router } from 'express';
import type { AdminSessionUser } from './auth.js';
import { Prisma, TransactionStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { KTECH_ACCOUNT_SERVICES, ktechProviderAccountStatus, type KtechProviderAccount } from '../services/provider-accounts.service.js';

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
};

function requireFinanceOrSuper(req: Request) {
  const admin = req.session?.adminUser;
  return admin && admin.role !== 'SUPPORT' ? admin : null;
}

function accountWhere(account: KtechProviderAccount, status?: TransactionStatus): Prisma.TransactionWhereInput {
  const definition = KTECH_ACCOUNT_SERVICES[account];
  const clauses: Prisma.TransactionWhereInput[] = [
    { metadata: { path: ['provider_account'], equals: account } },
    {
      AND: [
        { provider: { in: ['ktech', 'ktech_dispatching'] } },
        { OR: definition.services.map((service) => ({ metadata: { path: ['service'], equals: service } })) }
      ]
    }
  ];
  return {
    AND: [
      { OR: clauses },
      ...(status ? [{ status } as Prisma.TransactionWhereInput] : [])
    ]
  };
}

async function loadProviders(): Promise<ProviderSummary[]> {
  const configured = ktechProviderAccountStatus();
  return Promise.all(configured.map(async (provider) => {
    const statuses = [TransactionStatus.PENDING, TransactionStatus.SUCCESS, TransactionStatus.FAILED, TransactionStatus.REVERSED] as const;
    const [total, pending, success, failed] = await Promise.all([
      prisma.transaction.count({ where: accountWhere(provider.id) }),
      prisma.transaction.count({ where: accountWhere(provider.id, statuses[0]) }),
      prisma.transaction.count({ where: accountWhere(provider.id, statuses[1]) }),
      prisma.transaction.count({ where: { AND: [accountWhere(provider.id), { status: { in: [statuses[2], statuses[3]] } }] } })
    ]);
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
      failed
    };
  }));
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

function renderPage(providers: ProviderSummary[]) {
  const cards = providers.map((provider) => `
    <article class="provider-card">
      <div class="card-heading"><div><div class="eyebrow">K-TECH PARTNER ACCOUNT</div><h2>${escapeHtml(provider.label)}</h2><p>${escapeHtml(provider.description)}</p></div>
        <span class="health ${provider.configured ? 'ready' : 'missing'}">${provider.configured ? 'ENV KEYS READY' : 'ENV KEYS INCOMPLETE'}</span>
      </div>
      <div class="metrics">
        <div class="metric"><span>Total records</span><b>${provider.total.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Pending</span><b>${provider.pending.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Successful</span><b>${provider.success.toLocaleString('en-NG')}</b></div>
        <div class="metric"><span>Failed / reversed</span><b>${provider.failed.toLocaleString('en-NG')}</b></div>
      </div>
      <div class="keys"><strong>Environment keys</strong><span>${provider.configuredKeys.length} of ${provider.configuredKeys.length + provider.missingKeys.length} configured</span>
        <div class="key-list">${[...provider.configuredKeys.map((key) => `<code class="key-ok">${escapeHtml(key)} · configured</code>`), ...provider.missingKeys.map((key) => `<code class="key-missing">${escapeHtml(key)} · missing</code>`)].join('')}</div>
      </div>
    </article>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Providers | MARIA Digital</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f3f6fb;color:#102b58;font:15px Arial,sans-serif}main{max-width:1180px;margin:0 auto;padding:30px 22px 50px}.top{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:24px}.top h1{font-size:30px;margin:0}.top p{color:#5e7190;margin:7px 0 0}.top a{color:#0b2f73;font-weight:700;text-decoration:none}.provider-card{background:#fff;border:1px solid #d8e3f3;border-radius:16px;padding:24px;margin:18px 0;box-shadow:0 5px 18px #12315c0c}.card-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px}.eyebrow{font-size:11px;letter-spacing:.11em;color:#b38306;font-weight:800}.card-heading h2{margin:7px 0;font-size:23px}.card-heading p{margin:0;color:#667891}.health{padding:8px 12px;border-radius:99px;font-size:11px;font-weight:800;white-space:nowrap}.ready{background:#dcfce7;color:#166534}.missing{background:#fff0d8;color:#92400e}.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:22px 0}.metric{background:#f5f8fd;border:1px solid #e3ebf6;border-radius:11px;padding:15px}.metric span{display:block;color:#60718b;font-size:12px}.metric b{display:block;color:#0b2f73;font-size:25px;margin-top:6px}.keys{border-top:1px solid #e7edf6;padding:17px 0}.keys>strong{margin-right:12px}.keys>span{color:#667891;font-size:13px}.key-list{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.key-list code{padding:7px 9px;border-radius:8px;font-size:12px}.key-ok{background:#e9f8ef;color:#166534}.key-missing{background:#fff0d8;color:#92400e}details{border-top:1px solid #e7edf6;padding-top:15px}summary{cursor:pointer;font-weight:700;display:flex;justify-content:space-between}summary span{font-weight:400;color:#687993;font-size:13px}.services{margin-top:10px}.services>div{display:flex;justify-content:space-between;padding:9px 4px;border-bottom:1px solid #edf1f7}.services code{color:#435a79}.services b{color:#0b2f73}.empty{color:#718096;font-size:13px}@media(max-width:700px){.top{align-items:flex-start;flex-direction:column}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.card-heading{flex-direction:column}.provider-card{padding:18px}}
    </style></head><body><main><header class="top"><div><h1>Providers</h1><p>K-Tech partner accounts, configured environment keys, and request record counts.</p></div><a href="/admin">← Admin dashboard</a></header>${cards}</main></body></html>`;
}

export function registerProvidersRoutes(router: Router) {
  router.get('/providers', async (req, res) => {
    if (!requireFinanceOrSuper(req)) return res.redirect('/admin/login');
    const providers = await loadProviders();
    res.type('html').send(renderPage(providers));
  });
}
