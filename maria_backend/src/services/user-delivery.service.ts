import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { openPII, sealPII } from '../lib/pii.js';

const allowed = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']);

function config() {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Supabase Storage is not configured');
  return { url: env.SUPABASE_URL.replace(/\/$/, ''), key: env.SUPABASE_SERVICE_ROLE_KEY, bucket: env.SUPABASE_STORAGE_BUCKET };
}

export async function createUserDelivery(input: { userId: string; adminId: string; title: string; description?: string; fileName: string; mimeType: string; base64: string; reference?: string; outcome?: 'success' | 'failure' }) {
  if (!allowed.has(input.mimeType)) throw new Error('Unsupported delivery file type');
  const bytes = Buffer.from(input.base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error('File must be between 1 byte and 10MB');
  const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  // Store new manual documents in MySQL, encrypted at rest. This avoids
  // dependence on Supabase and is durable across Railway redeploys. Existing
  // Supabase deliveries remain supported below for backward compatibility.
  const delivery = await prisma.userDelivery.create({ data: { userId: input.userId, createdByAdminId: input.adminId, title: input.title, description: input.description, fileName: safeName, mimeType: input.mimeType, filePath: `database:${crypto.randomUUID()}`, inlineData: sealPII({ base64: bytes.toString('base64'), outcome: input.outcome }), fileSize: bytes.length, reference: input.reference } });
  return delivery;
}

/** Stores a provider-hosted result URL as an encrypted User Delivery link. */
export async function createUserDeliveryLink(input: { userId: string; adminId: string; title: string; description?: string; fileName: string; mimeType: string; url: string; reference: string }) {
  let parsed: URL;
  try { parsed = new URL(input.url); } catch { throw new Error('Invalid delivery URL'); }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost')) {
    throw new Error('Delivery URL must use a public HTTPS host');
  }
  const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180) || 'result.pdf';
  return prisma.userDelivery.create({ data: {
    userId: input.userId,
    createdByAdminId: input.adminId,
    title: input.title,
    description: input.description,
    fileName: safeName,
    mimeType: allowed.has(input.mimeType) ? input.mimeType : 'application/pdf',
    filePath: `external:${crypto.randomUUID()}`,
    inlineData: sealPII({ sourceUrl: parsed.toString() }),
    fileSize: 0,
    reference: input.reference
  } });
}

export async function listUserDeliveries(userId: string) {
  const rows = await prisma.userDelivery.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 });
  return rows.map((row) => {
    const outcome = openPII<{ outcome?: unknown }>(row.inlineData)?.outcome;
    return {
      ...row,
      outcome: outcome === 'failure' ? 'failure' as const : outcome === 'success' ? 'success' as const : null
    };
  });
}

export async function signedDeliveryUrl(userId: string, id: string) {
  const row = await prisma.userDelivery.findFirst({ where: { id, userId } });
  if (!row) return null;
  const inline = openPII<{ base64?: unknown; sourceUrl?: unknown }>(row.inlineData);
  if (typeof inline?.sourceUrl === 'string' && inline.sourceUrl.startsWith('https://')) {
    return { row, url: inline.sourceUrl };
  }
  if (typeof inline?.base64 === 'string' && inline.base64.length > 0) {
    return { row, url: `data:${row.mimeType};base64,${inline.base64}` };
  }
  const c = config();
  const response = await fetch(`${c.url}/storage/v1/object/sign/${c.bucket}/${row.filePath}`, { method: 'POST', headers: { Authorization: `Bearer ${c.key}`, apikey: c.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 300 }) });
  if (!response.ok) throw new Error(`Supabase signing failed (${response.status})`);
  const body = await response.json() as { signedURL?: string };
  return { row, url: body.signedURL ? `${c.url}/storage/v1${body.signedURL}` : null };
}
