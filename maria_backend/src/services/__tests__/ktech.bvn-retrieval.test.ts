import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@prisma/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@prisma/client')>();
  const echoEnum = new Proxy({}, { get: (_target, prop) => prop });
  return { ...actual, TransactionStatus: echoEnum, TransactionType: echoEnum };
});
vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env.js')>();
  return {
    ...actual,
    env: { ...actual.env, KTECH_BASE_URL: 'https://ktech.test/api/v1', KTECH_API_KEY: 'test-key', MOCK_KTECH: false }
  };
});

const { ktechBvnService } = await import('../ktech.service.js');

afterEach(() => vi.unstubAllGlobals());

describe('K-Tech BVN retrieval endpoints', () => {
  it('POSTs first_name / last_name / phone_number to /verification/bvn/retrieval and returns the ticket id', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ status: true, data: { reference: 'MDL-1', ticket_id: 'TCK-8821', status: 'pending' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await ktechBvnService.submitBvnRetrieval(
      { first_name: 'Aisha', last_name: 'Bello', phone_number: '08012345678' },
      'idem-1'
    );

    expect(result).toMatchObject({ ok: true, ticketId: 'TCK-8821' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ktech.test/api/v1/verification/bvn/retrieval');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ first_name: 'Aisha', last_name: 'Bello', phone_number: '08012345678' });
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('idem-1');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('test-key');
  });

  it('GETs /verification/bvn/retrieval/:ticketId and maps success', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ status: true, data: { ticket_id: 'TCK-8821', status: 'success', response: { bvn: '12345678901' } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await ktechBvnService.checkBvnRetrieval('TCK-8821');

    expect(result.status).toBe('success');
    expect(result.response).toMatchObject({ bvn: '12345678901' });
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://ktech.test/api/v1/verification/bvn/retrieval/TCK-8821');
  });
});
