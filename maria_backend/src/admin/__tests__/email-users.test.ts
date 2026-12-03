import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../lib/email.js', () => ({ sendAdminComposedEmail: vi.fn(), sendAdminComposedEmailBatch: vi.fn() }));
vi.mock('../audit.js', () => ({ logAdminAction: vi.fn() }));

const { uploadedFile } = await import('../email-users.js');

/**
 * The email form's attachment is optional. With no file chosen the browser still
 * submits the field, so the parser returns an empty file entry - that must read as
 * "no attachment" instead of an invalid upload.
 */
describe('email attachment is optional', () => {
  it('treats the empty file entry the browser sends when nothing was chosen as no attachment (Formidable 1.x shape)', () => {
    expect(uploadedFile({ files: { attachment: { name: '', size: 0, type: 'application/octet-stream', path: '/tmp/upload_x' } } })).toBeUndefined();
  });

  it('treats the empty entry as no attachment in the newer Formidable shape too', () => {
    expect(uploadedFile({ files: { attachment: { originalFilename: '', size: 0, mimetype: 'application/octet-stream', filepath: '/tmp/x' } } })).toBeUndefined();
  });

  it('handles an array entry and a missing field', () => {
    expect(uploadedFile({ files: { attachment: [{ name: '', size: 0 }] } })).toBeUndefined();
    expect(uploadedFile({ files: {} })).toBeUndefined();
    expect(uploadedFile({})).toBeUndefined();
  });

  it('still returns a real file so it goes through the PDF/PNG/JPG validation', () => {
    const file = { name: 'notice.pdf', size: 1200, type: 'application/pdf', path: '/tmp/notice' };
    expect(uploadedFile({ files: { attachment: file } })).toBe(file);
  });

  it('still returns a named file even if it is empty, so a truly empty upload is rejected rather than silently dropped', () => {
    const file = { name: 'empty.pdf', size: 0, type: 'application/pdf', path: '/tmp/empty' };
    expect(uploadedFile({ files: { attachment: file } })).toBe(file);
  });
});
