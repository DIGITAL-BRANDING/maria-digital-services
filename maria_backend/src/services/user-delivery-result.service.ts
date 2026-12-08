import PDFDocument from 'pdfkit';
import { prisma } from '../lib/prisma.js';
import { createUserDelivery } from './user-delivery.service.js';
import { notifyUser } from './notification.service.js';
import { sendUserDeliveryEmail } from '../lib/email.js';

export type DeliveryOutcome = 'success' | 'failure';

type DeliveryFile = { fileName: string; mimeType: string; base64: string };

export async function renderUserDeliverySlip(input: { title: string; message: string; reference?: string; outcome: DeliveryOutcome }) {
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const completed = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const good = input.outcome === 'success';
  const color = good ? '#16a34a' : '#dc2626';
  const pale = good ? '#f0fdf4' : '#fef2f2';
  const heading = good ? 'Request Completed' : 'Request Unsuccessful';
  doc.roundedRect(48, 48, doc.page.width - 96, 180, 18).fill(pale);
  doc.circle(doc.page.width / 2, 112, 29).lineWidth(3).stroke(color);
  if (good) {
    doc.moveTo(doc.page.width / 2 - 13, 112).lineTo(doc.page.width / 2 - 3, 122).lineTo(doc.page.width / 2 + 15, 101).lineWidth(4).stroke(color);
  } else {
    doc.moveTo(doc.page.width / 2 - 11, 101).lineTo(doc.page.width / 2 + 11, 123).moveTo(doc.page.width / 2 + 11, 101).lineTo(doc.page.width / 2 - 11, 123).lineWidth(4).stroke(color);
  }
  doc.fillColor('#172554').fontSize(23).font('Helvetica-Bold').text(heading, 70, 158, { align: 'center', width: doc.page.width - 140 });
  doc.fillColor('#475569').fontSize(11).font('Helvetica').text('MARIA DIGITAL SOLUTIONS · RESULT NOTICE', 70, 199, { align: 'center', width: doc.page.width - 140, characterSpacing: 1.2 });
  doc.moveDown(4);
  doc.fillColor('#0f172a').fontSize(15).font('Helvetica-Bold').text(input.title, 48, 266);
  if (input.reference?.trim()) {
    doc.moveDown(0.8);
    doc.fillColor('#64748b').fontSize(10).font('Helvetica-Bold').text('REFERENCE');
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica').text(input.reference.trim());
  }
  doc.moveDown(1.5);
  doc.fillColor('#64748b').fontSize(10).font('Helvetica-Bold').text('MESSAGE');
  doc.moveDown(0.6);
  doc.fillColor('#1e293b').fontSize(12).font('Helvetica').text(input.message.trim() || 'Your request result is available.', { width: doc.page.width - 96, lineGap: 5 });
  doc.end();
  return completed;
}

/** Creates a My Deliveries entry, dashboard popup, and email for a result sent by an admin. */
export async function deliverUserResult(input: {
  userId: string;
  adminId: string;
  title: string;
  message?: string;
  reference?: string;
  outcome?: DeliveryOutcome;
  file?: DeliveryFile;
  afterDeliveryCreated?: () => Promise<void>;
}) {
  const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { fullName: true, email: true } });
  if (!user) throw new Error('User was not found');
  const outcome = input.outcome ?? 'success';
  const message = input.message?.trim() || 'Your request result is available.';
  const generated = input.file ? null : await renderUserDeliverySlip({ title: input.title, message, reference: input.reference, outcome });
  const file: DeliveryFile = input.file ?? {
    fileName: 'result-confirmation.pdf',
    mimeType: 'application/pdf',
    base64: generated!.toString('base64')
  };
  const attachmentBase64 = file.base64.replace(/^data:[^;]+;base64,/i, '');
  const delivery = await createUserDelivery({
    userId: input.userId,
    adminId: input.adminId,
    title: input.title,
    description: message,
    reference: input.reference,
    fileName: file.fileName,
    mimeType: file.mimeType,
    base64: attachmentBase64,
    outcome
  });
  await input.afterDeliveryCreated?.();
  const label = outcome === 'success' ? 'successful' : 'unsuccessful';
  await notifyUser({
    userId: input.userId,
    type: 'SYSTEM',
    title: input.title,
    body: 'Your ' + label + ' result is ready. Open My Deliveries to view it.',
    data: { delivery_id: delivery.id, ...(input.reference ? { reference: input.reference } : {}) },
    showAsPopup: true
  });
  const email = await sendUserDeliveryEmail({
    to: user.email,
    name: user.fullName,
    title: input.title,
    message,
    reference: input.reference,
    outcome,
    attachment: { filename: file.fileName, content: attachmentBase64, contentType: file.mimeType }
  });
  return { delivery, emailSent: email.sent };
}
