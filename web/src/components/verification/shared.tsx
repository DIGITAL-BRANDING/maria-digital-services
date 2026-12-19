import { Download, Layers, Loader2, RefreshCw, CheckCircle2, XCircle, Clock, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';

// ── Shared types ────────────────────────────────────────────────
export type PriceRow = { service: string; unitPrice: number; isActive: boolean; provider?: string };
export type SlipResult = { user_data?: Record<string, unknown>; pdf_base64?: string; pdf_url?: string; document_url?: string; reference: string };
export type AsyncResult = { ticket_id: string; reference: string };
export type TicketStatus = { ticket_id: string; status: 'pending' | 'success' | 'failed'; response: Record<string, unknown> | null };
export type VerificationHistory = {
  id: string;
  reference: string;
  status: string;
  created_at: string;
  has_document: boolean;
  document_url: string | null;
  ticket_id: string | null;
};

export const money = (amount?: number) =>
  amount === undefined ? 'Price loading…' : `₦${amount.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

// ── Shared "NIN by Phone" tier definitions ──────────────────────
// Used by both NinPhoneVerificationPage's "Phone No" method and the
// dedicated PhoneMultiplePage, since they hit the exact same
// POST /verification/nin/by-phone endpoint and NIN_PHONE_SLIP_* prices —
// kept in one place so the two pages can't drift apart.
export const PHONE_TIERS = ['information', 'regular', 'standard', 'premium', 'vnin'] as const;
export type PhoneTier = (typeof PHONE_TIERS)[number];
export const PHONE_TIER_LABELS: Record<PhoneTier, string> = {
  information: 'Personal Information Slip',
  regular: 'Regular Slip',
  standard: 'Standard Slip',
  premium: 'Premium Slip',
  vnin: 'V-NIN Slip',
};
export const PHONE_TIER_ICON: Record<PhoneTier, SlipIconVariant> = { information: 'document', regular: 'regular', standard: 'standard', premium: 'premium', vnin: 'premium' };
export const PHONE_TIER_IMAGE: Record<PhoneTier, string> = {
  information: '/branding/information slip.jpg',
  regular: '/branding/regular slip.jpg',
  standard: '/branding/standard slip.jpg',
  premium: '/branding/premium slip.jpg',
  vnin: '/branding/Vnin slip.jpg',
};
export const PHONE_KEY: Record<PhoneTier, string> = {
  information: 'NIN_PHONE_SLIP_INFORMATION',
  regular: 'NIN_PHONE_SLIP_REGULAR',
  standard: 'NIN_PHONE_SLIP_STANDARD',
  premium: 'NIN_PHONE_SLIP_PREMIUM',
  vnin: 'NIN_PHONE_SLIP_VNIN',
};

/**
 * Two-tone palette used across every split-out verification page:
 *   - "Tiles" (the intro banner + selectable option cards) are filled solid
 *     royal blue with white text, for high contrast against the blue.
 *   - "Forms" (the card holding the actual inputs) are white with royal
 *     blue text, so the blue reads as an accent, not a wash the labels
 *     disappear into.
 * Kept as exported class-string constants (rather than a Tailwind color
 * token) so every page and shared component stays visually consistent
 * without having to remember the exact hex each time.
 */
export const ROYAL_BLUE = '#0b2f73';
// IMPORTANT: TILE_CLASSES deliberately does NOT include a border-color
// utility (border-transparent, etc). Every call site must add exactly one
// of TILE_SELECTED_CLASSES / TILE_UNSELECTED_CLASSES itself. Baking
// `border-transparent` into TILE_CLASSES and then trying to override it by
// appending TILE_SELECTED_CLASSES's `border-gold-400` used to silently fail:
// both are `border-color` utilities of equal specificity, so which one wins
// is decided by their order in Tailwind's *compiled stylesheet*, not by
// their order in the className string - and border-transparent happened to
// win, so a selected slip/service tile never visibly looked selected
// anywhere in the app. Keeping the two states mutually exclusive (one or
// the other, never both) sidesteps that class-order footgun entirely.
export const TILE_CLASSES =
  'rounded-xl border-2 bg-[#0b2f73] p-3 text-center text-white shadow-sm transition hover:-translate-y-0.5 hover:brightness-110 sm:p-4';
export const TILE_SELECTED_CLASSES = 'border-gold-400 ring-2 ring-gold-400/50 shadow-lg';
export const TILE_UNSELECTED_CLASSES = 'border-transparent';
export const FORM_SECTION_CLASSES = 'mt-6 rounded-2xl border border-blue-100 bg-white p-4 shadow-sm sm:p-6';
export const FORM_INPUT_CLASSES =
  'w-full rounded-xl border border-blue-200 bg-white p-3 text-[#0b2f73] outline-none placeholder:text-blue-300 focus:border-[#0b2f73]';
export const FORM_LABEL_CLASSES = 'font-body text-sm font-medium text-[#0b2f73]';
export const FORM_HELP_CLASSES = 'font-body text-xs text-[#0b2f73]/70';

// ── Prices ──────────────────────────────────────────────────────
export function useVerificationPrices() {
  const [prices, setPrices] = useState<Record<string, number>>({});
  const [priceRows, setPriceRows] = useState<Record<string, PriceRow>>({});
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .get<{ data?: PriceRow[] } | PriceRow[]>('/verification/prices')
      .then((result) => {
        const rows = Array.isArray(result) ? result : (result.data ?? []);
        setPrices(Object.fromEntries(rows.map((row) => [row.service, Number(row.unitPrice)])));
        setPriceRows(Object.fromEntries(rows.map((row) => [row.service, row])));
      })
      .catch(() => setError('Unable to load current prices. Please refresh and try again.'));
  }, []);
  return { prices, priceRows, error };
}

// ── Recent request history for one service key ─────────────────
export function useVerificationHistory(serviceKey: string) {
  const [history, setHistory] = useState<VerificationHistory[]>([]);
  const [loading, setLoading] = useState(false);
  const [watching, setWatching] = useState(false);

  const refresh = useCallback(async () => {
    if (!serviceKey) return;
    try {
      const result = await api.get<{ status: boolean; data: VerificationHistory[] }>(`/verification/history?service=${encodeURIComponent(serviceKey)}`);
      setHistory(result.data ?? []);
    } catch {
      /* keep what we already show - a failed refresh must not blank the table */
    }
  }, [serviceKey]);

  useEffect(() => {
    if (!serviceKey) {
      setHistory([]);
      return;
    }
    let active = true;
    setLoading(true);
    api
      .get<{ status: boolean; data: VerificationHistory[] }>(`/verification/history?service=${encodeURIComponent(serviceKey)}`)
      .then((result) => {
        if (active) setHistory(result.data ?? []);
      })
      .catch(() => {
        if (active) setHistory([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [serviceKey]);

  // After a request whose outcome we could not confirm (timed out / still
  // processing), poll "Recent requests" for a couple of minutes so the finished
  // document appears by itself instead of the customer assuming it failed.
  useEffect(() => {
    if (!watching) return;
    void refresh();
    const interval = window.setInterval(() => void refresh(), 8_000);
    const stop = window.setTimeout(() => setWatching(false), 150_000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(stop);
    };
  }, [watching, refresh]);

  return { history, loading, refresh, watch: () => setWatching(true) };
}

/**
 * One Idempotency-Key per attempt: kept after a timeout so a retry replays the
 * original request (no double charge, and the finished slip is returned),
 * cleared as soon as the server gives a definitive answer.
 */
export function useIdempotencyKey() {
  const ref = useRef<{ key: string; fingerprint: string } | null>(null);
  return {
    // `fingerprint` identifies the submitted inputs: if the customer edits them
    // after a timeout it is a NEW request, so it must get a new key (otherwise
    // the server would replay the old one).
    current: (fingerprint = '') => {
      if (!ref.current || ref.current.fingerprint !== fingerprint) ref.current = { key: crypto.randomUUID(), fingerprint };
      return ref.current.key;
    },
    reset: () => {
      ref.current = null;
    }
  };
}

// ── Polling for async (ticketed) services ───────────────────────
export function useTicketPolling(
  path: string,
  asyncResult: AsyncResult | null,
  ticketStatus: TicketStatus | null,
  setTicketStatus: (s: TicketStatus) => void
) {
  const [polling, setPolling] = useState(false);

  async function checkTicket(silent = false) {
    if (!asyncResult) return;
    if (!silent) setPolling(true);
    try {
      const result = await api.get<{ status: boolean; data: TicketStatus }>(`${path}/${asyncResult.ticket_id}`);
      setTicketStatus(result.data);
    } catch {
      // transient failures just mean "still can't tell yet" - the poll loop will retry
    } finally {
      if (!silent) setPolling(false);
    }
  }

  useEffect(() => {
    if (!asyncResult || ticketStatus?.status === 'success' || ticketStatus?.status === 'failed') return;
    void checkTicket(true);
    const id = setInterval(() => void checkTicket(true), 6000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asyncResult, ticketStatus?.status]);

  return { polling, checkTicket };
}

// ── Slip Type card grid (used by NIN, BVN, IPE, Validation pages) ─
export function TierCardGrid<T extends string>({
  options,
  labels,
  value,
  onChange,
  priceFor,
  iconFor,
  imageFor,
  disabledFor,
  disabledLabel = 'Coming Soon',
}: {
  options: readonly T[];
  labels: Record<T, string>;
  value: T;
  onChange: (v: T) => void;
  priceFor: (v: T) => number | undefined;
  /** Optional per-option preview icon (see SlipIcon) — shown above the label, matching the reference design's little slip images. Ignored when imageFor is given. */
  iconFor?: (v: T) => SlipIconVariant;
  /** Optional per-option real sample-slip photo (path under /public, e.g. /branding/premium slip.jpg) — takes priority over iconFor. */
  imageFor?: (v: T) => string;
  /** Optional per-option "not available yet" flag — dims the tile, blocks selection, and shows disabledLabel instead of a price (rather than an endless "Price loading…" for an option with no real price). */
  disabledFor?: (v: T) => boolean;
  disabledLabel?: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-5">
      {options.map((option) => {
        const disabled = disabledFor?.(option) ?? false;
        return (
          <button
            key={option}
            type="button"
            disabled={disabled}
            onClick={() => !disabled && onChange(option)}
            className={`${TILE_CLASSES} ${value === option && !disabled ? TILE_SELECTED_CLASSES : TILE_UNSELECTED_CLASSES} ${disabled ? 'cursor-not-allowed opacity-60 hover:translate-y-0 hover:brightness-100' : ''}`}
          >
            {imageFor ? (
              <div className="mb-2 overflow-hidden rounded-lg bg-white/10">
                <img src={imageFor(option)} alt={labels[option]} className="h-16 w-full object-cover" />
              </div>
            ) : (
              iconFor && (
                <div className="mb-2 flex justify-center rounded-lg bg-white/10 p-1.5">
                  <SlipIcon variant={iconFor(option)} />
                </div>
              )
            )}
            <span className="block text-xs font-semibold text-white sm:text-sm">{labels[option]}</span>
            {disabled ? (
              <span className="mt-1 block text-xs font-bold text-white/70">{disabledLabel}</span>
            ) : (
              <span className="mt-1 block text-xs font-bold text-gold-300">{money(priceFor(option))}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ── Result views ──────────────────────────────────────────────────
// ── Shared "here's your slip" building blocks ───────────────────────
// Used by SlipResultView (synchronous providers) and AsyncResultView, once
// a ticket-based request (BVN Retrieval, IPE Clearance, Personalization,
// NIN Validation, Delinking) resolves to success. Previously only
// SlipResultView had a visible download button; a successful async ticket
// showed the personal-details overview and then just... stopped, with no
// obvious way to get the slip. Centralizing both here means any provider
// field named pdf_base64/pdf_url/slip_url is picked up and rendered the
// same way everywhere, instead of only where someone remembered to wire it.
function extractPdfFields(source: Record<string, unknown> | null | undefined) {
  const findField = (keys: string[]): string | null => {
    const seen = new Set<object>();
    const visit = (value: unknown): string | null => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || seen.has(value)) return null;
      seen.add(value);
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
    return visit(source);
  };
  const directPdf = findField(['pdf_base64', 'certificate_pdf_base64', 'file_base64']);
  // EaseID may return the document as "Pdf Base64" within user_data rather
  // than the usual pdf_base64 field. Accept either spelling without showing
  // the encoded document as a text row.
  const pdfBase64 = directPdf ?? findField(['Pdf Base64', 'PDF Base64']);
  const pdfUrl = findField(['pdf_url', 'slip_url', 'download_url', 'file_url', 'document_url']);
  return { pdfBase64, pdfUrl };
}

export function DetailsOverviewGrid({ entries }: { entries: [string, unknown][] }) {
  if (!entries.length) return null;
  return (
    <div className="mt-4 grid gap-x-6 gap-y-2 rounded-xl bg-blue-50 p-4 sm:grid-cols-2">
      {entries.map(([key, value]) => (
        <div key={key} className="flex justify-between border-b border-blue-100 py-1.5 text-sm">
          <span className="font-body capitalize text-[#0b2f73]/70">{key.replace(/_/g, ' ')}</span>
          <span className="break-all text-right font-body font-semibold text-[#0b2f73]">{String(value)}</span>
        </div>
      ))}
    </div>
  );
}

export function SlipDownloadAction({ pdfBase64, pdfUrl, reference, documentUrl }: { pdfBase64: string | null; pdfUrl: string | null; reference: string; documentUrl?: string | null }) {
  const cleanBase64 = pdfBase64?.replace(/^data:application\/pdf;base64,/i, '') ?? null;
  const href = cleanBase64 ? `data:application/pdf;base64,${cleanBase64}` : pdfUrl?.startsWith('https://') ? pdfUrl : null;
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');

  // Some providers (Hubbu) confirm with a download link instead of the PDF itself.
  // The server fetches it for the owner from the document endpoint - the same one
  // "Recent requests" uses - so the customer never sees "no PDF" for a slip that exists.
  if (!href && documentUrl) {
    const open = async () => {
      setOpening(true);
      setOpenError('');
      const tab = window.open('', '_blank');
      try {
        const blob = await api.document(documentUrl);
        if (tab) tab.location.href = URL.createObjectURL(blob);
        else window.location.href = URL.createObjectURL(blob);
      } catch (error) {
        tab?.close();
        setOpenError(error instanceof Error ? error.message : 'Could not open the slip. Try "Retrieve PDF" under Recent requests.');
      } finally {
        setOpening(false);
      }
    };
    return (
      <>
        <button type="button" onClick={() => void open()} disabled={opening} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-gold-500 py-3 font-display font-semibold text-ink disabled:opacity-60">
          {opening ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />} Download PDF slip
        </button>
        {openError && <p className="mt-2 font-body text-xs text-ember-600">{openError}</p>}
      </>
    );
  }

  if (!href) {
    return (
      <p className="mt-4 rounded-xl border border-gold-500/30 bg-gold-500/10 p-3 font-body text-sm text-[#0b2f73]/80">
        The provider confirmed this request, but did not return a downloadable PDF. Keep the reference above and contact support; do not submit or pay for the request again.
      </p>
    );
  }
  return <a href={href} download={`${reference || 'slip'}.pdf`} target={cleanBase64 ? undefined : '_blank'} rel={cleanBase64 ? undefined : 'noreferrer'} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-gold-500 py-3 font-display font-semibold text-ink"><Download size={16} /> Download PDF slip</a>;
}

function valueFor(data: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// Techhub (and other providers) sometimes nest the *real* personal-details
// object one level deeper - e.g. the top-level user_data payload itself
// contains another `user_data` (or `data`/`details`) key holding the
// actual name/phone/dob/address fields, with only a partial summary (name,
// NIN, gender) at the top level. Left as-is, that nested object (a) hides
// fields like phone/DOB/address from every lookup below, which only ever
// looked at one level, and (b) got rendered as a literal "[object Object]"
// row once it reached DetailsOverviewGrid, which just does String(value).
// Flattening one level - merging any nested plain-object field's own keys
// up, with the nested value winning over a same-named outer key since it's
// typically the more complete payload - fixes both at once.
function flattenIdentityFields(data: Record<string, unknown>): Record<string, unknown> {
  const flat: Record<string, unknown> = { ...data };
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && !/pdf|base64/i.test(key)) {
      delete flat[key];
      Object.assign(flat, value as Record<string, unknown>);
    }
  }
  return flat;
}

export function DigitalSlipPreview({ data }: { data: Record<string, unknown> }) {
  const unwrapped = data.user_data && typeof data.user_data === 'object' && !Array.isArray(data.user_data) ? data.user_data as Record<string, unknown> : data;
  const source = flattenIdentityFields(unwrapped);
  const firstName = valueFor(source, 'first_name', 'firstname', 'firstName');
  const lastName = valueFor(source, 'last_name', 'lastname', 'surname', 'lastName');
  const middleName = valueFor(source, 'middle_name', 'middlename', 'middleName');
  const fullNameField = valueFor(source, 'full_name', 'fullname', 'name');
  const name = fullNameField || [firstName, middleName, lastName].filter(Boolean).join(' ') || 'Verified Identity';
  const nin = valueFor(source, 'nin', 'nin_number', 'NIN');
  const bvn = valueFor(source, 'bvn', 'bvn_number', 'BVN');
  const idLabel = nin ? 'NIN' : bvn ? 'BVN' : 'ID';
  const idValue = nin || bvn;
  const photo = valueFor(source, 'photo', 'photo_base64', 'image', 'image_base64', 'passport', 'passport_photo');
  const photoSrc = photo ? (photo.startsWith('data:') ? photo : `data:image/jpeg;base64,${photo}`) : '';
  const initials = name.split(/\s+/).map((part) => part[0]).slice(0, 2).join('').toUpperCase();
  const dob = valueFor(source, 'date_of_birth', 'dob', 'dateOfBirth', 'birth_date', 'birthdate');
  const phone = valueFor(source, 'phone_number', 'phone', 'phoneNumber', 'mobile', 'msisdn', 'phone_no', 'telephone');
  const address = valueFor(source, 'address', 'residential_address', 'home_address', 'res_address');

  if (!idValue && !firstName && !lastName && !fullNameField) return null;
  return (
    <article className="overflow-hidden rounded-xl border border-[#ff5a1f] bg-[#eef3ff] p-4 sm:p-5">
      <div className="flex justify-center pb-4">{photoSrc ? <img src={photoSrc} alt={name} className="h-24 w-24 rounded-full border-[3px] border-[#ff5a1f] object-cover shadow-md" /> : <div className="flex h-24 w-24 items-center justify-center rounded-full border-[3px] border-[#ff5a1f] bg-blue-100 font-display text-2xl font-bold text-[#0b2f73] shadow-md">{initials}</div>}</div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {[[idLabel, idValue], ['First name', firstName], ['Middle name', middleName], ['Surname', lastName], ['Gender', valueFor(source, 'gender')], ['Date of birth', dob], ...(phone ? [['Phone', phone]] : []), ...(address ? [['Address', address]] : [])].map(([label, value]) => <div key={label} className="rounded-lg border border-slate-200 bg-white px-3 py-2.5"><div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div><div className="mt-0.5 break-words text-sm font-medium text-slate-800">{value || '—'}</div></div>)}
      </div>
    </article>
  );
}

// A raw provider field is safe to show as a plain "label: value" detail row
// only if it's short human-readable text. Anything else - a nested object
// (handled separately by flattenIdentityFields), a pdf/base64 field, a
// named photo/image/signature field, or ANY string that's simply too long
// to be a real field value (the base64-photo-under-an-unrecognized-key
// case that slipped through the named-key checks above) - gets dropped
// here instead of dumped as an unreadable blob row.
function isDisplayableDetailValue(key: string, value: unknown): value is string | number | boolean {
  if (value === null || value === undefined || value === '') return false;
  if (typeof value === 'object') return false;
  if (/pdf|base64|photo|image|signature|passport/i.test(key)) return false;
  if (typeof value === 'string' && value.length > 120) return false;
  return true;
}

export function SlipResultView({ result, message, onDone }: { result: SlipResult; message: string; onDone: () => void }) {
  const { pdfBase64, pdfUrl } = extractPdfFields({ ...result.user_data, pdf_base64: result.pdf_base64, pdf_url: result.pdf_url });

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-sm sm:p-6" onClick={onDone}>
      <section role="dialog" aria-modal="true" aria-label="Verification result" className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <header className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-4"><h2 className="flex items-center gap-2 font-display text-lg font-bold text-slate-800"><CheckCircle2 size={20} className="text-emerald-500" />{message}</h2><button onClick={onDone} aria-label="Close preview" className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100"><X size={21}/></button></header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">{result.user_data && <DigitalSlipPreview data={result.user_data} />}</div>
        <footer className="flex shrink-0 flex-col justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 sm:flex-row"><SlipDownloadAction pdfBase64={pdfBase64} pdfUrl={pdfUrl} reference={result.reference} documentUrl={result.document_url} /><button onClick={onDone} className="rounded-xl border border-slate-200 bg-white px-5 py-3 text-sm font-medium text-slate-700">Close</button></footer>
      </section>
    </div>
  );
}

export function AsyncResultView({
  ticket,
  status,
  polling,
  message,
  onRefresh,
  onDone,
}: {
  ticket: AsyncResult;
  status: TicketStatus | null;
  polling: boolean;
  message: string;
  onRefresh: () => void;
  onDone: () => void;
}) {
  const state = status?.status ?? 'pending';
  // Pull any pdf_base64/pdf_url/slip_url out of the raw provider response
  // before turning the rest into the overview table below - otherwise a
  // provider that includes the slip inline would dump a giant unreadable
  // base64 blob as one of the "detail" rows instead of a proper file.
  const { pdfBase64, pdfUrl } = extractPdfFields(status?.response);
  // Same flatten-then-filter treatment as SlipResultView above, so a
  // nested object in the raw provider response never renders as a bare
  // "[object Object]" row here either.
  const flattenedResponse = status?.response ? flattenIdentityFields(status.response) : {};
  const responseEntries = Object.entries(flattenedResponse).filter(
    ([key, v]) => isDisplayableDetailValue(key, v) && !['pdf_base64', 'pdf_url', 'slip_url'].includes(key)
  );

  return (
    <div className="mt-6">
      {message && <p className="mb-4 rounded-lg bg-blue-50 p-3 font-body text-sm text-[#0b2f73]">{message}</p>}

      <div
        className={`flex items-center gap-3 rounded-xl border px-4 py-4 ${
          state === 'success' ? 'border-success-500/30 bg-success-500/5' : state === 'failed' ? 'border-ember-500/30 bg-ember-500/5' : 'border-blue-100 bg-blue-50'
        }`}
      >
        {state === 'success' ? (
          <CheckCircle2 size={22} className="shrink-0 text-success-500" />
        ) : state === 'failed' ? (
          <XCircle size={22} className="shrink-0 text-ember-500" />
        ) : (
          <Clock size={22} className="shrink-0 text-gold-600" />
        )}
        <div>
          <p className="font-display font-semibold text-[#0b2f73]">{state === 'success' ? 'Approved' : state === 'failed' ? 'Rejected — refunded to your wallet' : 'Pending review'}</p>
          <p className="break-all font-mono text-xs text-[#0b2f73]/70">Ticket: {ticket.ticket_id}</p>
        </div>
      </div>

      <DetailsOverviewGrid entries={responseEntries} />
      {state === 'success' && <SlipDownloadAction pdfBase64={pdfBase64} pdfUrl={pdfUrl} reference={ticket.reference} />}

      {state === 'pending' && (
        <button onClick={onRefresh} disabled={polling} className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-blue-200 py-2.5 font-body text-sm text-[#0b2f73] disabled:opacity-60">
          {polling ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          Check again now
        </button>
      )}
      <p className="mt-2 text-center font-body text-[11px] text-[#0b2f73]/50">We're also checking automatically every few seconds.</p>

      <button onClick={onDone} className="mt-3 w-full rounded-xl border border-blue-200 py-2.5 font-body text-sm text-[#0b2f73]">
        Done
      </button>
    </div>
  );
}

export function VerificationHistoryView({ history, loading }: { history: VerificationHistory[]; loading: boolean }) {
  const openDocument = async (entry: VerificationHistory) => {
    const tab = window.open('', '_blank');
    try {
      const blob = await api.document(`/transactions/${encodeURIComponent(entry.id)}/document`);
      if (tab) tab.location.href = URL.createObjectURL(blob);
    } catch (error) {
      tab?.close();
      window.alert(error instanceof Error ? error.message : 'Could not open document');
    }
  };
  return (
    <section className="mt-8 border-t border-blue-100 pt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display text-base font-bold text-[#0b2f73]">Recent requests</h3>
        <span className="font-body text-xs text-[#0b2f73]/70">Available for 7 days</span>
      </div>
      {loading ? (
        <p className="mt-3 font-body text-sm text-[#0b2f73]/70">Loading recent requests…</p>
      ) : history.length === 0 ? (
        <p className="mt-3 rounded-xl border border-dashed border-blue-200 px-4 py-4 font-body text-sm text-[#0b2f73]/70">No request for this service in the last 7 days.</p>
      ) : (
        <div className="mt-3 divide-y divide-blue-100 overflow-hidden rounded-xl border border-blue-100 bg-blue-50">
          {history.map((entry) => {
            return (
              <div key={entry.reference} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="break-all font-mono text-xs font-semibold text-[#0b2f73]">{entry.reference}</p>
                  <p className="mt-1 font-body text-xs text-[#0b2f73]/70">{new Date(entry.created_at).toLocaleString()}</p>
                </div>
                {entry.has_document ? (
                  <button onClick={() => void openDocument(entry)} className="flex shrink-0 items-center gap-2 rounded-lg bg-gold-500 px-3 py-2 font-body text-xs font-bold text-ink">
                    <Download size={14} /> Retrieve PDF
                  </button>
                ) : (
                  <span className="shrink-0 font-body text-xs font-semibold capitalize text-[#0b2f73]/70">{entry.status}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// ── Page header (tile), matching the SLT reference screenshots ──────
export function PageHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <header className="mt-5 rounded-2xl bg-[#0b2f73] p-4 sm:p-6">
      <p className="font-body text-xs font-semibold text-gold-300 sm:text-sm">Identity services</p>
      <h1 className="mt-1 font-display text-2xl font-bold text-white sm:text-3xl">{title}</h1>
      {subtitle && <p className="mt-2 font-body text-sm text-blue-100">{subtitle}</p>}
    </header>
  );
}

export function StepLabel({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <div className="mt-6 flex items-center gap-2 border-b border-blue-100 pb-2">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gold-500 font-body text-xs font-bold text-ink">{n}</span>
      <h3 className="font-display text-sm font-bold text-[#0b2f73]">{children}</h3>
    </div>
  );
}

export function ConsentCheckbox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="mt-5 flex items-start gap-2 font-body text-xs text-[#0b2f73]/80">
      <input type="checkbox" required checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 rounded border-blue-300 text-[#0b2f73] focus:ring-[#0b2f73]" />
      By checking this box, you agree that the owner of the ID has granted you consent to verify his/her identity.
    </label>
  );
}

// ── Ticket tracking table (Personalization, BVN Retrieval, etc.) ────
// Unlike useVerificationHistory above (SUCCESS-only, 7-day window, backed
// by GET /verification/history), this is backed by GET /verification/tickets
// and includes every status - PENDING requests are the whole point of a
// "Check Status" tracking table like the reference screenshots show.
export type ServiceTicket = {
  transaction_id: string;
  reference: string;
  /** The VerificationServiceKey this ticket belongs to - lets a combined table (several service keys in one list) label each row. */
  service: string;
  ticket_id: string | null;
  status: string;
  message: string;
  amount: number;
  tracking_id: string | null;
  nin: string | null;
  result_nin?: string | null;
  email: string | null;
  has_document: boolean;
  created_at: string;
  updated_at: string;
};

/**
 * `serviceKey` accepts one service, or several joined into a single combined
 * table - e.g. Validation's four detail types (see ValidationPage.tsx), which
 * are shown to the customer as one "recent requests" list rather than four
 * separate ones. The backend (`GET /verification/tickets`) splits the
 * comma-separated list back apart - see listServiceTickets in
 * verification.service.ts.
 */
export function useServiceTickets(serviceKey: string | readonly string[]) {
  const [tickets, setTickets] = useState<ServiceTicket[]>([]);
  const [loading, setLoading] = useState(true);
  const key = Array.isArray(serviceKey) ? serviceKey.join(',') : (serviceKey as string);

  async function refresh(showLoading = false) {
    if (showLoading) setLoading(true);
    try {
      const result = await api.get<{ status: boolean; data: ServiceTicket[] }>(`/verification/tickets?service=${encodeURIComponent(key)}`);
      setTickets(result.data ?? []);
    } catch {
      setTickets([]);
    } finally {
      if (showLoading) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh(true);
    const interval = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return { tickets, loading, refresh };
}

export function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    success: 'bg-success-500/15 text-success-600',
    pending: 'bg-gold-500/15 text-gold-700',
    failed: 'bg-ember-500/15 text-ember-600',
    reversed: 'bg-ember-500/15 text-ember-600'
  };
  const labels: Record<string, string> = { success: 'Completed', pending: 'Processing', failed: 'Rejected', reversed: 'Refunded' };
  return <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${styles[status] ?? 'bg-blue-100 text-[#0b2f73]'}`}>{labels[status] ?? status}</span>;
}

/**
 * "Recent requests" table with a per-row "Check Status" button plus a search
 * box, backed by useServiceTickets() above. Extracted from PersonalizationPage
 * (the original reference implementation) so Validation and IPE Clearance get
 * the exact same tracking behaviour - every status shown (not just SUCCESS,
 * unlike VerificationHistoryView), and a way to re-check a still-pending
 * request - instead of duplicating this table a third and fourth time.
 */
export function TicketTrackingTable({
  tickets,
  loading,
  checkingId,
  onCheck,
  onVerifyNin,
  search,
  onSearchChange,
  serviceLabel,
  searchPlaceholder = 'Search tracking ID, status, amount, or reference...',
  emptyMessage = 'No requests found.',
}: {
  tickets: ServiceTicket[];
  loading: boolean;
  checkingId: string | null;
  onCheck: (ticketId: string | null) => void;
  onVerifyNin?: (ticket: ServiceTicket) => void;
  search: string;
  onSearchChange: (v: string) => void;
  /** How to label the "Service" column - a fixed string, or per-row when the table combines several service keys (e.g. Validation's four detail types). */
  serviceLabel: string | ((ticket: ServiceTicket) => string);
  searchPlaceholder?: string;
  emptyMessage?: string;
}) {
  const openDocument = async (ticket: ServiceTicket) => {
    const tab = window.open('', '_blank');
    try {
      const blob = await api.document(`/transactions/${encodeURIComponent(ticket.transaction_id)}/document`);
      if (tab) tab.location.href = URL.createObjectURL(blob);
    } catch (error) {
      tab?.close();
      window.alert(error instanceof Error ? error.message : 'Could not open document');
    }
  };
  const q = search.trim().toLowerCase();
  const filtered = tickets.filter((t) => {
    if (!q) return true;
    return (
      t.reference.toLowerCase().includes(q) ||
      (t.ticket_id ?? '').toLowerCase().includes(q) ||
      (t.tracking_id ?? '').toLowerCase().includes(q) ||
      t.status.includes(q) ||
      String(t.amount).includes(q)
    );
  });
  const labelFor = (t: ServiceTicket) => (typeof serviceLabel === 'function' ? serviceLabel(t) : serviceLabel);

  return (
    <div className="mt-8 border-t border-blue-100 pt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display text-base font-bold text-[#0b2f73]">Recent requests</h3>
      </div>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <input placeholder={searchPlaceholder} value={search} onChange={(e) => onSearchChange(e.target.value)} className={FORM_INPUT_CLASSES} />
      </div>

      {loading ? (
        <p className="mt-4 font-body text-sm text-[#0b2f73]/70">Loading…</p>
      ) : filtered.length === 0 ? (
        <p className="mt-4 rounded-xl border border-dashed border-blue-200 px-4 py-4 text-center font-body text-sm text-[#0b2f73]/70">{emptyMessage}</p>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-xl border border-blue-100 bg-blue-50">
          <table className="w-full text-left font-body text-xs">
            <thead>
              <tr className="border-b border-blue-100 text-[#0b2f73]/70">
                {['Check Status', 'Service', 'Tracking ID', 'Message', 'Status', ...(onVerifyNin ? ['NIN verification'] : []), 'File', 'Date'].map((h) => (
                  <th key={h} className="whitespace-nowrap px-3 py-2 font-semibold">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((t) => (
                <tr key={t.reference} className="border-b border-blue-100 last:border-0">
                  <td className="whitespace-nowrap px-3 py-2">
                    {t.status === 'pending' ? (
                      <button
                        onClick={() => onCheck(t.ticket_id)}
                        disabled={checkingId === t.ticket_id}
                        className="flex items-center gap-1 rounded-lg bg-[#0b2f73] px-2 py-1.5 font-bold text-white disabled:opacity-60"
                      >
                        {checkingId === t.ticket_id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Check
                      </button>
                    ) : (
                      <span className="text-[#0b2f73]/40">—</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[#0b2f73]">{labelFor(t)}</td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[#0b2f73]">{t.tracking_id ?? t.nin ?? '—'}</td>
                  <td className="px-3 py-2 text-[#0b2f73]/70">{t.message}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <StatusBadge status={t.status} />
                  </td>
                  {onVerifyNin && <td className="whitespace-nowrap px-3 py-2">
                    {t.status === 'success' && t.result_nin ? (
                      <button type="button" onClick={() => onVerifyNin(t)} className="rounded-lg bg-[#0b2f73] px-3 py-1.5 font-bold text-white">Verify NIN</button>
                    ) : <span className="text-[#0b2f73]/40">—</span>}
                  </td>}
                  <td className="whitespace-nowrap px-3 py-2">
                    {t.has_document ? <button onClick={() => void openDocument(t)} className="rounded-lg bg-gold-500 px-2 py-1.5 font-bold text-ink"><Download size={12} className="mr-1 inline" /> Download</button> : <span className="text-[#0b2f73]/40">—</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[#0b2f73]/70">{new Date(t.created_at).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Small preview icons for each slip type, sitting above the label in
 * TierCardGrid — matching the reference design's use of a distinct little
 * card image per tier so the options are recognisable at a glance.
 * Deliberately ORIGINAL, abstract artwork (a generic card silhouette with a
 * photo circle / barcode / QR pattern) rather than any reproduction of the
 * actual NIMC card or logo, which is protected government design - these
 * only need to communicate "this is roughly what you'll receive", not be a
 * faithful likeness.
 */
export type SlipIconVariant = 'none' | 'regular' | 'standard' | 'premium' | 'document';

export function SlipIcon({ variant }: { variant: SlipIconVariant }) {
  if (variant === 'none') {
    return (
      <svg viewBox="0 0 40 40" className="mx-auto h-9 w-9 text-white/50" fill="none">
        <rect x="4" y="7" width="32" height="26" rx="3" stroke="currentColor" strokeWidth="2" strokeDasharray="4 3" />
        <circle cx="15" cy="17" r="3.5" stroke="currentColor" strokeWidth="1.6" />
        <path d="M6 29l7-7 5 5 6-8 10 10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (variant === 'document') {
    return (
      <svg viewBox="0 0 40 40" className="mx-auto h-9 w-9" fill="none">
        <rect x="8" y="4" width="24" height="32" rx="2.5" fill="#f4f1e8" stroke="#c9c2ad" strokeWidth="1.5" />
        <rect x="13" y="11" width="14" height="2" rx="1" fill="#0b2f73" />
        <rect x="13" y="16" width="14" height="1.6" rx="0.8" fill="#9aa5c0" />
        <rect x="13" y="20" width="10" height="1.6" rx="0.8" fill="#9aa5c0" />
        <rect x="13" y="27" width="14" height="4" rx="1" fill="#d8b34a" />
      </svg>
    );
  }
  if (variant === 'regular') {
    return (
      <svg viewBox="0 0 40 40" className="mx-auto h-9 w-9" fill="none">
        <rect x="3" y="9" width="34" height="22" rx="2.5" fill="#fbfaf5" stroke="#c9c2ad" strokeWidth="1.4" />
        <rect x="3" y="9" width="34" height="4" fill="#1f8a45" />
        <circle cx="11" cy="21" r="4.2" fill="#c7d0e4" stroke="#7f8bab" strokeWidth="1" />
        <rect x="18" y="17" width="15" height="1.6" rx="0.8" fill="#0b2f73" />
        <rect x="18" y="21" width="12" height="1.4" rx="0.7" fill="#9aa5c0" />
        <rect x="18" y="24.5" width="13" height="1.4" rx="0.7" fill="#9aa5c0" />
      </svg>
    );
  }
  if (variant === 'standard') {
    return (
      <svg viewBox="0 0 40 40" className="mx-auto h-9 w-9" fill="none">
        <rect x="3" y="9" width="34" height="22" rx="2.5" fill="#e9ebef" stroke="#b7bdc9" strokeWidth="1.4" />
        <circle cx="11" cy="18" r="4.4" fill="#c3c8d1" stroke="#8b93a3" strokeWidth="1" />
        <rect x="4" y="26" width="32" height="4" fill="#232733" />
        {[6, 8.5, 11, 14.5, 17, 19.5, 22, 25.5, 28, 30.5, 33].map((x, i) => (
          <rect key={x} x={x} y="26.5" width={i % 3 === 0 ? 1.4 : 0.9} height="3" fill="#f5f5f7" />
        ))}
      </svg>
    );
  }
  // premium — the green e-NIN slip
  return (
    <svg viewBox="0 0 40 40" className="mx-auto h-9 w-9" fill="none">
      <rect x="3" y="9" width="34" height="22" rx="2.5" fill="#1f5c33" stroke="#123d20" strokeWidth="1.4" />
      <circle cx="11" cy="20" r="4.4" fill="#3d7d55" stroke="#a9d9b9" strokeWidth="1" />
      <rect x="18" y="15.5" width="15" height="1.5" rx="0.75" fill="#d9f2e1" />
      <rect x="18" y="19" width="11" height="1.3" rx="0.65" fill="#9dcbac" />
      <g fill="#e8f7ec">
        <rect x="28" y="22" width="2.2" height="2.2" />
        <rect x="31.2" y="22" width="2.2" height="2.2" />
        <rect x="28" y="25.2" width="2.2" height="2.2" />
        <rect x="31.2" y="25.2" width="1" height="1" />
      </g>
    </svg>
  );
}

// ── Bulk submit (NIN Validation, IPE Clearance) ─────────────────────
// The backend accepts up to BULK_MAX_ITEMS lines per request. Each line is
// its own debit, ticket and refund on the server, so the UI only has to
// collect lines, show the total, and list what happened to each one.
export const BULK_MAX_ITEMS = 50;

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

/** Splits pasted text on newlines, commas, semicolons or spaces, then de-duplicates. */
export function parseBulkLines(text: string, isValid: (line: string) => boolean) {
  const tokens = text.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const unique = [...new Set(tokens)];
  return {
    total: tokens.length,
    duplicates: tokens.length - unique.length,
    valid: unique.filter(isValid),
    invalid: unique.filter((t) => !isValid(t)),
  };
}

export function BulkModeToggle({ mode, onChange }: { mode: 'single' | 'bulk'; onChange: (m: 'single' | 'bulk') => void }) {
  const options = [
    { value: 'single', label: 'Single Submit' },
    { value: 'bulk', label: 'Bulk Submit' },
  ] as const;
  return (
    <div role="tablist" className="mt-5 grid grid-cols-2 gap-1 rounded-xl border border-blue-200 bg-blue-50 p-1">
      {options.map((option) => {
        const active = mode === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option.value)}
            className={`flex items-center justify-center gap-2 rounded-lg py-2.5 font-body text-sm font-semibold transition ${
              active ? 'bg-[#0b2f73] text-white shadow' : 'text-[#0b2f73]/70 hover:bg-white'
            }`}
          >
            {option.value === 'bulk' && <Layers size={15} />}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** Shown in place of the single-request result after a bulk submit. */
export function BulkSubmitResults({ summary, onDone }: { summary: BulkSubmitSummary; onDone: () => void }) {
  const anySubmitted = summary.submitted_count > 0;
  return (
    <div className="mt-6">
      <div
        className={`flex items-center gap-3 rounded-xl border px-4 py-3 ${
          anySubmitted ? 'border-success-500/30 bg-success-500/5' : 'border-ember-500/30 bg-ember-500/5'
        }`}
      >
        {anySubmitted ? <CheckCircle2 size={20} className="shrink-0 text-success-500" /> : <XCircle size={20} className="shrink-0 text-ember-500" />}
        <p className="font-body text-sm font-semibold text-[#0b2f73]">{summary.message}</p>
      </div>

      <div className="mt-3 max-h-80 overflow-auto rounded-xl border border-blue-100 bg-blue-50">
        <table className="w-full text-left font-body text-xs">
          <thead>
            <tr className="border-b border-blue-100 text-[#0b2f73]/70">
              {['Entry', 'Result', 'Ticket'].map((h) => (
                <th key={h} className="whitespace-nowrap px-3 py-2 font-semibold">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {summary.results.map((row, index) => (
              <tr key={`${row.input}-${index}`} className="border-b border-blue-100 last:border-0">
                <td className="whitespace-nowrap px-3 py-2 font-mono text-[#0b2f73]">{row.input}</td>
                <td className="px-3 py-2">
                  <span
                    className={`mr-2 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      row.status === 'submitted' ? 'bg-success-500/15 text-success-600' : row.status === 'failed' ? 'bg-ember-500/15 text-ember-600' : 'bg-blue-100 text-[#0b2f73]/70'
                    }`}
                  >
                    {row.status === 'submitted' ? 'Submitted' : row.status === 'failed' ? 'Failed' : 'Skipped'}
                  </span>
                  <span className="text-[#0b2f73]/70">{row.message}</span>
                </td>
                <td className="whitespace-nowrap px-3 py-2 font-mono text-[#0b2f73]/70">{row.ticket_id ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="mt-2 font-body text-xs text-[#0b2f73]/60">
        Submitted lines appear in Recent requests below, where you can check their status. Failed lines were not charged.
      </p>

      <button onClick={onDone} className="mt-3 w-full rounded-xl border border-blue-200 py-2.5 font-body text-sm text-[#0b2f73]">
        Done
      </button>
    </div>
  );
}

