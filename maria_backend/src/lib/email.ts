import { Resend } from 'resend';
import { env } from '../config/env.js';

let client: Resend | null = null;

function getClient() {
  if (!env.RESEND_API_KEY) return null;
  if (!client) client = new Resend(env.RESEND_API_KEY);
  return client;
}

function splitContactName(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || undefined, lastName: parts.slice(1).join(' ') || undefined };
}

/** Add a newly registered account to the configured Resend Audience. */
export async function addUserToResendAudience(params: { email: string; name: string }) {
  if (!env.RESEND_API_KEY || !env.RESEND_AUDIENCE_ID) {
    console.warn('[email] Audience sync skipped: RESEND_API_KEY or RESEND_AUDIENCE_ID is not configured');
    return { added: false, skipped: true };
  }

  try {
    const resend = getClient();
    if (!resend) return { added: false, skipped: true };
    const { firstName, lastName } = splitContactName(params.name);
    const { error } = await resend.contacts.create({
      audienceId: env.RESEND_AUDIENCE_ID,
      email: params.email.trim().toLowerCase(),
      firstName,
      lastName,
      unsubscribed: false
    });
    if (error) {
      console.error('[email] Resend rejected Audience contact', { email: params.email, error });
      return { added: false, error };
    }
    return { added: true };
  } catch (error) {
    console.error('[email] Failed to add user to Resend Audience', { email: params.email, error });
    return { added: false, error };
  }
}

/** List all contacts in the configured Audience, following Resend cursors. */
export async function listResendAudienceContactEmails() {
  const resend = getClient();
  if (!resend || !env.RESEND_AUDIENCE_ID) {
    throw new Error('RESEND_API_KEY and RESEND_AUDIENCE_ID must be configured');
  }

  const emails = new Set<string>();
  let after: string | undefined;
  do {
    const { data, error } = await resend.contacts.list({ audienceId: env.RESEND_AUDIENCE_ID, limit: 100, after });
    if (error) throw new Error(`Unable to list Resend Audience contacts: ${error.message}`);
    for (const contact of data?.data ?? []) {
      if (contact.email) emails.add(contact.email.toLowerCase());
    }
    const contacts = data?.data ?? [];
    after = data?.has_more && contacts.length ? contacts[contacts.length - 1].id : undefined;
    if (data?.has_more && !after) throw new Error('Resend reported more contacts but returned no pagination cursor');
  } while (after);

  return emails;
}

/**
 * The only email this app sends right now. Deliberately doesn't throw on
 * a Resend failure - the caller (POST /password/forgot) always returns a
 * generic "if that email exists, a code was sent" response regardless, so
 * a delivery failure here just gets logged, never surfaced to the client
 * (which would otherwise leak whether an email address has an account).
 */
export async function sendPasswordResetEmail(email: string, code: string) {
  const resend = getClient();
  if (!resend) {
    console.error('[email] RESEND_API_KEY is not set - cannot send password reset email');
    return { sent: false };
  }

  try {
    const { error } = await resend.emails.send({
      from: env.RESEND_FROM_EMAIL,
      to: email,
      subject: `${code} is your MAJOR DATA-LINK password reset code`,
      text: `Your password reset code is ${code}. It expires in 10 minutes. If you didn't request this, you can ignore this email - your password won't change.`,
      html: `
        <div style="font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
          <p style="font-size: 15px; color: #14110b;">Someone requested a password reset for your MAJOR DATA-LINK account. Enter this code in the app to continue:</p>
          <p style="font-family: ui-monospace, monospace; font-size: 32px; font-weight: 700; letter-spacing: 0.08em; color: #14110b; background: #f2ead9; padding: 16px 20px; border-radius: 12px; text-align: center; margin: 20px 0;">${code}</p>
          <p style="font-size: 13px; color: #4a4438;">This code expires in 10 minutes. If you didn't request a password reset, you can safely ignore this email — your password will not change.</p>
        </div>
      `
    });

    if (error) {
      console.error('[email] Resend rejected the password reset email', error);
      return { sent: false };
    }
    return { sent: true };
  } catch (err) {
    console.error('[email] Failed to send password reset email', err);
    return { sent: false };
  }
}

/**
 * Used by lib/alerts.ts for critical-error notifications - reuses the same
 * Resend client/from-address as the password reset email above, just a
 * different recipient (env.ALERT_EMAIL) and plain-text body since this is
 * an internal ops notification, not something a customer sees.
 */
export async function sendAlertEmail(subject: string, body: string) {
  const resend = getClient();
  if (!resend || !env.ALERT_EMAIL) {
    return { sent: false };
  }

  try {
    const { error } = await resend.emails.send({
      from: env.RESEND_FROM_EMAIL,
      to: env.ALERT_EMAIL,
      subject,
      text: body
    });
    if (error) {
      console.error('[email] Resend rejected the alert email', error);
      return { sent: false };
    }
    return { sent: true };
  } catch (err) {
    console.error('[email] Failed to send alert email', err);
    return { sent: false };
  }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

type PlatformAttachment = { filename: string; content: string; contentType?: string };

async function sendPlatformEmail(params: { to: string; subject: string; text: string; html: string; attachments?: PlatformAttachment[] }) {
  const resend = getClient();
  if (!resend) {
    console.error('[email] RESEND_API_KEY is not set - cannot send platform email');
    return { sent: false };
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const { error } = await resend.emails.send({ from: env.RESEND_FROM_EMAIL, ...params });
      if (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 429 && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
          continue;
        }
        console.error('[email] Resend rejected a platform email', { status, message: error.message });
        return { sent: false };
      }
      return { sent: true };
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number((error as { statusCode: unknown }).statusCode) : undefined;
      if (status === 429 && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      console.error('[email] Failed to send platform email', error);
      return { sent: false };
    }
  }
  return { sent: false };
}

export function sendUserDeliveryEmail(params: {
  to: string;
  name: string;
  title: string;
  message: string;
  reference?: string;
  outcome: 'success' | 'failure';
  attachment: PlatformAttachment;
}) {
  const safe = {
    name: escapeHtml(params.name),
    title: escapeHtml(params.title),
    message: escapeHtml(params.message),
    reference: params.reference ? escapeHtml(params.reference) : '',
    outcome: params.outcome === 'success' ? 'Successful' : 'Unsuccessful'
  };
  const statusLine = safe.outcome + ' result';
  return sendPlatformEmail({
    to: params.to,
    subject: params.title + ' — ' + statusLine,
    text: 'Hello ' + params.name + ',\n\n' + statusLine + ': ' + params.title + '.\n\n' + params.message + (params.reference ? '\n\nReference: ' + params.reference : '') + '\n\nYour confirmation slip or result document is attached. You can also sign in and open My Deliveries.',
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>${safe.outcome} result</h2><p>Hello ${safe.name}, your result for <b>${safe.title}</b> is ready.</p>${safe.reference ? `<p>Reference: <b>${safe.reference}</b></p>` : ''}<div style="white-space:pre-wrap;border:1px solid #dbe4f0;background:#f8fafc;border-radius:12px;padding:16px">${safe.message}</div><p>Your confirmation slip or result document is attached. You can also sign in and open <b>My Deliveries</b>.</p></div>`,
    attachments: [{ filename: params.attachment.filename, content: params.attachment.content, contentType: params.attachment.contentType }]
  });
}

export function sendWelcomeEmail(params: { to: string; name: string }) {
  const name = escapeHtml(params.name);
  const subject = 'Welcome to MARIA Digital Solutions';
  const text = `Welcome, ${params.name}! You can use MARIA Digital Solutions to verify NIN and BVN, request NIN validation, personalization, IPE clearance and modifications, submit CAC and other service requests, buy data and airtime, and fund your wallet. Sign in to your dashboard to get started.`;
  return sendPlatformEmail({
    to: params.to,
    subject,
    text,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h1>Welcome, ${name}!</h1><p>Welcome to MARIA Digital Solutions. Your account is ready.</p><p>From your dashboard you can:</p><ul><li>Verify NIN and BVN, and request NIN validation</li><li>Submit personalization, IPE clearance, and modification requests</li><li>Submit CAC and other service requests</li><li>Buy data and airtime</li><li>Fund your wallet and track requests in your history</li></ul><p>Sign in to your dashboard to get started.</p></div>`
  });
}

export function sendWalletFundedEmail(params: { to: string; name: string; amount: string; balance: string; reference: string }) {
  const safe = { name: escapeHtml(params.name), amount: escapeHtml(params.amount), balance: escapeHtml(params.balance), reference: escapeHtml(params.reference) };
  return sendPlatformEmail({
    to: params.to,
    subject: 'Your MARIA wallet has been funded',
    text: `Hello ${params.name}, ${params.amount} has been credited to your wallet. Your current balance is ${params.balance}. Reference: ${params.reference}.`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>Wallet funded</h2><p>Hello ${safe.name}, <b>${safe.amount}</b> has been credited to your wallet.</p><p>Current balance: <b>${safe.balance}</b><br>Reference: ${safe.reference}</p></div>`
  });
}

export async function sendTicketSubmittedEmails(params: { to: string; name: string; service: string; reference: string; amount: string }) {
  const safe = { name: escapeHtml(params.name), service: escapeHtml(params.service), reference: escapeHtml(params.reference), amount: escapeHtml(params.amount) };
  const userMail = await sendPlatformEmail({
    to: params.to,
    subject: `New ${params.service} request received`,
    text: `Hello ${params.name}, your ${params.service} request has been submitted. Reference: ${params.reference}. Amount: ${params.amount}. We will notify you when processing starts or when there is an update.`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>Request submitted</h2><p>Hello ${safe.name}, your <b>${safe.service}</b> request has been received.</p><p>Reference: <b>${safe.reference}</b><br>Amount: <b>${safe.amount}</b></p><p>We will email you when processing starts and when the request is updated.</p></div>`
  });

  const adminTo = env.ADMIN_NOTIFICATION_EMAIL || env.ALERT_EMAIL;
  let adminMail = { sent: false };
  if (adminTo) {
    adminMail = await sendPlatformEmail({
      to: adminTo,
      subject: `New service request needs attention: ${params.service}`,
      text: `A new service request is waiting for attention. Service: ${params.service}. User: ${params.name} (${params.to}). Reference: ${params.reference}. Amount: ${params.amount}.`,
      html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>New request needs attention</h2><p>Service: <b>${safe.service}</b><br>User: ${safe.name} (${escapeHtml(params.to)})<br>Reference: <b>${safe.reference}</b><br>Amount: ${safe.amount}</p></div>`
    });
  } else {
    console.warn('[email] ADMIN_NOTIFICATION_EMAIL and ALERT_EMAIL are not set; no admin ticket alert was sent');
  }
  return { userSent: userMail.sent, adminSent: adminMail.sent };
}

export async function sendAsyncDispatchAttentionEmail(params: {
  service: string; name: string; email: string; reference: string; reason: string; provider: string; insufficientBalance: boolean;
}) {
  const adminTo = env.ADMIN_NOTIFICATION_EMAIL || env.ALERT_EMAIL;
  if (!adminTo) {
    console.warn('[email] ADMIN_NOTIFICATION_EMAIL and ALERT_EMAIL are not set; async dispatch alert was not sent');
    return { sent: false };
  }
  const safe = {
    service: escapeHtml(params.service), name: escapeHtml(params.name), email: escapeHtml(params.email),
    reference: escapeHtml(params.reference), reason: escapeHtml(params.reason.slice(0, 700)), provider: escapeHtml(params.provider)
  };
  const subject = params.insufficientBalance
    ? `${params.provider} balance is insufficient: ${params.service} needs dispatch`
    : `Async request needs manual provider dispatch: ${params.service}`;
  const text = `An async request was not accepted by ${params.provider} and is waiting in Manual Provider Dispatch. Service: ${params.service}. Customer: ${params.name} (${params.email}). Reference: ${params.reference}. Provider reason: ${params.reason}. ${params.insufficientBalance ? `The provider reported insufficient balance. Fund the ${params.provider} partner wallet before dispatching.` : 'Review the provider reason, then dispatch from the admin dashboard when ready.'}\n\nManual Provider Dispatch: https://mariadigital.com/admin/manual-provider-dispatch`;
  const html = `<div style="font:16px Arial,sans-serif;max-width:640px;margin:auto;color:#172554"><h2>${params.insufficientBalance ? 'Provider balance needs funding' : 'Async request needs manual dispatch'}</h2><p>The provider did not accept this async request. It is waiting in the admin Manual Provider Dispatch queue.</p><p>Service: <b>${safe.service}</b><br>Provider: <b>${safe.provider}</b><br>Customer: ${safe.name} (${safe.email})<br>Reference: <b>${safe.reference}</b></p><p>Provider reason: <b>${safe.reason}</b></p><p>${params.insufficientBalance ? `Fund the ${safe.provider} partner wallet before dispatching this request.` : 'Review the provider reason, then dispatch the request from the admin dashboard.'}</p><p><a href="https://mariadigital.com/admin/manual-provider-dispatch">Open Manual Provider Dispatch</a></p></div>`;
  const result = await sendPlatformEmail({ to: adminTo, subject, text, html });
  return { sent: result.sent };
}

export function sendTicketProcessingEmail(params: { to: string; name: string; service: string; reference: string }) {
  const safe = { name: escapeHtml(params.name), service: escapeHtml(params.service), reference: escapeHtml(params.reference) };
  return sendPlatformEmail({
    to: params.to,
    subject: `Your ${params.service} request is being processed`,
    text: `Hello ${params.name}, your ${params.service} request (${params.reference}) is now being processed. We will email you when there is another update.`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>Your request is being processed</h2><p>Hello ${safe.name}, your <b>${safe.service}</b> request is now being processed.</p><p>Reference: <b>${safe.reference}</b></p><p>We will email you when there is another update.</p></div>`
  });
}

export function sendTicketProviderUpdateEmail(params: { to: string; name: string; service: string; reference: string; message: string; provider: string }) {
  const safe = {
    name: escapeHtml(params.name), service: escapeHtml(params.service), reference: escapeHtml(params.reference),
    message: escapeHtml(params.message.slice(0, 700)), provider: escapeHtml(params.provider)
  };
  return sendPlatformEmail({
    to: params.to,
    subject: `Update on your ${params.service} request`,
    text: `Hello ${params.name}, ${params.provider} sent an update for your ${params.service} request (${params.reference}):\n\n${params.message}\n\nWe will notify you when the request is completed.`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>Request update</h2><p>Hello ${safe.name}, ${safe.provider} sent an update for your <b>${safe.service}</b> request.</p><p>Reference: <b>${safe.reference}</b></p><div style="white-space:pre-wrap;border:1px solid #dbe4f0;background:#f8fafc;border-radius:12px;padding:16px">${safe.message}</div><p>We will notify you when the request is completed.</p></div>`
  });
}

export async function sendTicketCompletedEmails(params: { to: string; name: string; service: string; reference: string; provider: string; deliveryReady: boolean; message?: string }) {
  const safe = { name: escapeHtml(params.name), service: escapeHtml(params.service), reference: escapeHtml(params.reference), message: params.message ? escapeHtml(params.message) : '' };
  const deliveryText = params.deliveryReady ? 'Your result file is ready in My Deliveries.' : 'The request is complete. If a file is part of the result, it will appear in My Deliveries once available.';
  const userMail = await sendPlatformEmail({
    to: params.to,
    subject: `Your ${params.service} request is complete`,
    text: `Hello ${params.name}, your ${params.service} request (${params.reference}) is complete.${params.message ? `\n\n${params.provider} result: ${params.message}` : ''}\n\n${deliveryText}`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>Request completed</h2><p>Hello ${safe.name}, your <b>${safe.service}</b> request is complete.</p><p>Reference: <b>${safe.reference}</b></p>${safe.message ? `<div style="white-space:pre-wrap;border:1px solid #dbe4f0;background:#f8fafc;border-radius:12px;padding:16px"><b>${escapeHtml(params.provider)} result</b><br>${safe.message}</div>` : ''}<p>${escapeHtml(deliveryText)}</p></div>`
  });
  const adminTo = env.ADMIN_NOTIFICATION_EMAIL || env.ALERT_EMAIL;
  const adminMail = adminTo ? await sendPlatformEmail({
    to: adminTo,
    subject: `${params.provider} result received: ${params.service}`,
    text: `${params.provider} sent a completion result for a user request. Service: ${params.service}. User: ${params.name} (${params.to}). Reference: ${params.reference}. File attached to user delivery: ${params.deliveryReady ? 'yes' : 'no'}.${params.message ? `\nProvider result message: ${params.message}` : ''}`,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><h2>${escapeHtml(params.provider)} result received</h2><p>Service: <b>${safe.service}</b><br>User: ${safe.name} (${escapeHtml(params.to)})<br>Reference: <b>${safe.reference}</b><br>User delivery file: <b>${params.deliveryReady ? 'ready' : 'not included'}</b></p>${safe.message ? `<p>Provider result message: ${safe.message}</p>` : ''}</div>`
  }) : { sent: false };
  if (!adminTo) console.warn('[email] ADMIN_NOTIFICATION_EMAIL and ALERT_EMAIL are not set; no async completion alert was sent');
  return { userSent: userMail.sent, adminSent: adminMail.sent };
}

export function sendAdminComposedEmail(params: { to: string; subject: string; message: string; attachment?: { filename: string; content: string } }) {
  const safeMessage = escapeHtml(params.message).replace(/\r?\n/g, '<br>');
  return sendPlatformEmail({
    to: params.to,
    subject: params.subject,
    text: params.message,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><div style="white-space:normal;line-height:1.6">${safeMessage}</div><p style="margin-top:24px;color:#64748b">MARIA Digital Solutions</p></div>`,
    ...(params.attachment ? { attachments: [{ filename: params.attachment.filename, content: params.attachment.content }] } : {})
  });
}

export async function sendAdminComposedEmailBatch(params: { recipients: string[]; subject: string; message: string }) {
  const resend = getClient();
  if (!resend) {
    console.error('[email] RESEND_API_KEY is not set - cannot send admin email batch');
    return { sent: 0, failed: params.recipients.length };
  }
  const safeMessage = escapeHtml(params.message).replace(/\r?\n/g, '<br>');
  const emails = params.recipients.map((to) => ({
    from: env.RESEND_FROM_EMAIL,
    to: [to],
    subject: params.subject,
    text: params.message,
    html: `<div style="font:16px Arial,sans-serif;max-width:600px;margin:auto;color:#172554"><div style="white-space:normal;line-height:1.6">${safeMessage}</div><p style="margin-top:24px;color:#64748b">MARIA Digital Solutions</p></div>`
  }));

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await resend.batch.send(emails, { batchValidation: 'permissive' });
      if (response.error) {
        const status = response.error.statusCode ?? undefined;
        if (status === 429 && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
          continue;
        }
        console.error('[email] Resend rejected an admin email batch', { status, message: response.error.message });
        return { sent: 0, failed: params.recipients.length };
      }
      const sent = response.data.data.length;
      const failed = response.data.errors?.length ?? Math.max(0, params.recipients.length - sent);
      if (failed) console.error('[email] Some messages in an admin batch were rejected', { sent, failed });
      return { sent, failed };
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number((error as { statusCode: unknown }).statusCode) : undefined;
      if (status === 429 && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      console.error('[email] Failed to send admin email batch', { status, error });
      return { sent: 0, failed: params.recipients.length };
    }
  }
  return { sent: 0, failed: params.recipients.length };
}
