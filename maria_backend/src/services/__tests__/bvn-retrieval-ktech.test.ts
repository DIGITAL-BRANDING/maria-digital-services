import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * BVN retrieval by phone number through K-Tech, switchable per service by the
 * admin (ServicePricing.provider) exactly like NIN Validation / Personalization.
 */
vi.mock('@prisma/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@prisma/client')>();
  const echoEnum = new Proxy({}, { get: (_target, prop) => prop });
  class PrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, opts: { code: string }) {
      super(message);
      this.code = opts.code;
    }
  }
  return {
    ...actual,
    TransactionStatus: echoEnum,
    TransactionType: echoEnum,
    Prisma: { ...((actual as Record<string, unknown>).Prisma as Record<string, unknown>), PrismaClientKnownRequestError }
  };
});

vi.mock('../../lib/prisma.js', async () => {
  const { createFakePrisma } = await import('../../test-utils/fake-prisma.js');
  const fake = createFakePrisma();
  return { prisma: fake.api };
});

vi.mock('../notification.service.js', () => ({ notifyUser: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../provider-ledger.service.js', () => ({
  recordProviderDebit: vi.fn().mockResolvedValue(undefined),
  recordProviderRefundCredit: vi.fn().mockResolvedValue(undefined)
}));

const ktechSubmit = vi.fn();
const ktechCheck = vi.fn();
const techhubSubmit = vi.fn();
const techhubCheck = vi.fn();
vi.mock('../ktech.service.js', () => ({
  ktechService: {},
  ktechNinService: {},
  ktechBvnService: { submitBvnRetrieval: ktechSubmit, checkBvnRetrieval: ktechCheck }
}));
vi.mock('../techhub.service.js', () => ({
  techhubService: { submitBvnRetrieval: techhubSubmit, checkBvnRetrieval: techhubCheck }
}));
vi.mock('../pricing-settings.service.js', () => ({ activeIdentityVerificationProvider: vi.fn() }));

const { prisma } = await import('../../lib/prisma.js');
const { submitBvnRetrieval, checkBvnRetrievalStatus } = await import('../verification.service.js');

let counter = 0;
async function seedUser() {
  counter += 1;
  const id = `bvnr-user-${counter}`;
  await prisma.user.create({
    data: {
      id,
      walletBalanceKobo: 500000n,
      fullName: `Bvnr User ${counter}`,
      email: `bvnr-${counter}@example.test`,
      phone: `+23483333${String(counter).padStart(4, '0')}`,
      referralCode: `BVNR${counter}`
    }
  });
  return id;
}

const input = { firstName: 'Aisha', lastName: 'Bello', phoneNumber: '08012345678' };
const wire = { first_name: 'Aisha', last_name: 'Bello', phone_number: '08012345678' };

async function setProvider(provider: string) {
  const existing = await prisma.servicePricing.findUnique({ where: { service: 'BVN_RETRIEVAL' } });
  if (existing) {
    await prisma.servicePricing.update({ where: { service: 'BVN_RETRIEVAL' }, data: { provider } });
  } else {
    await prisma.servicePricing.create({
      data: { service: 'BVN_RETRIEVAL', provider, label: 'BVN Retrieval', providerCostKobo: 60000n }
    });
  }
}

describe('BVN retrieval provider switching', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends the request to K-Tech (with our reference as idempotency key) when the admin picks K-Tech', async () => {
    await setProvider('ktech');
    const userId = await seedUser();
    ktechSubmit.mockResolvedValueOnce({ ok: true, ticketId: 'TCK-8821', message: 'ok', raw: {} });

    const result = await submitBvnRetrieval({ userId, ...input });

    expect(result.ticketId).toBe('TCK-8821');
    expect(ktechSubmit).toHaveBeenCalledWith(wire, result.reference);
    expect(techhubSubmit).not.toHaveBeenCalled();
    const row = await prisma.transaction.findFirst({ where: { userId, providerRef: 'TCK-8821' } });
    expect(row?.provider).toBe('ktech');
  });

  it('keeps using Techhub when that is the selected provider', async () => {
    await setProvider('techhub');
    const userId = await seedUser();
    techhubSubmit.mockResolvedValueOnce({ ok: true, ticketId: 'TH-1', message: 'ok', raw: {} });

    await submitBvnRetrieval({ userId, ...input });

    expect(techhubSubmit).toHaveBeenCalledWith(wire);
    expect(ktechSubmit).not.toHaveBeenCalled();
  });

  it('refunds the user when K-Tech refuses the submission', async () => {
    await setProvider('ktech');
    const userId = await seedUser();
    ktechSubmit.mockResolvedValueOnce({ ok: false, message: 'rejected', raw: {} });

    await expect(submitBvnRetrieval({ userId, ...input })).rejects.toThrow();

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.walletBalanceKobo).toBe(500000n);
  });

  it('polls K-Tech (not Techhub) for a ticket that was submitted to K-Tech', async () => {
    await setProvider('ktech');
    const userId = await seedUser();
    ktechSubmit.mockResolvedValueOnce({ ok: true, ticketId: 'TCK-9000', message: 'ok', raw: {} });
    await submitBvnRetrieval({ userId, ...input });

    ktechCheck.mockResolvedValueOnce({ ticketId: 'TCK-9000', status: 'pending', response: {}, raw: {} });
    const status = await checkBvnRetrievalStatus({ userId, ticketId: 'TCK-9000' });

    expect(ktechCheck).toHaveBeenCalledWith('TCK-9000');
    expect(techhubCheck).not.toHaveBeenCalled();
    expect(status.status).toBe('pending');
  });
});
