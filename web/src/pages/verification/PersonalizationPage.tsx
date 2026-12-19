import { useMemo, useState, type FormEvent } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import AppShell from '../../components/AppShell';
import { api, ApiError, INTERRUPTED_MESSAGE, SLIP_REQUEST_TIMEOUT_MS, wasInterrupted } from '../../lib/api';
import { PinConfirmDialog } from '../../components/PinConfirmDialog';
import { NinResultVerification } from '../../components/verification/NinResultVerification';
import {
  PageHeader,
  StatusBadge,
  money,
  useVerificationPrices,
  useServiceTickets,
  FORM_SECTION_CLASSES,
  FORM_INPUT_CLASSES,
  FORM_LABEL_CLASSES,
  BulkModeToggle,
  BulkSubmitResults,
  BULK_MAX_ITEMS,
  parseBulkLines,
  useIdempotencyKey,
  type BulkSubmitSummary,
  type ServiceTicket,
} from '../../components/verification/shared';

const SERVICE_KEY = 'NIN_PERSONALIZATION';

export default function PersonalizationPage() {
  const { prices } = useVerificationPrices();
  const { tickets, loading: loadingTickets, refresh } = useServiceTickets(SERVICE_KEY);

  const [chosen, setChosen] = useState(false);
  const [trackingId, setTrackingId] = useState('');
  const [consent, setConsent] = useState(false);
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [verifyTicket, setVerifyTicket] = useState<ServiceTicket | null>(null);
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState<'single' | 'bulk'>('single');
  const [bulkText, setBulkText] = useState('');
  const [bulkSummary, setBulkSummary] = useState<BulkSubmitSummary | null>(null);
  const idempotency = useIdempotencyKey();
  const bulkParse = useMemo(() => parseBulkLines(bulkText, (line) => line.length > 0 && line.length <= 50), [bulkText]);
  const bulkReady = bulkParse.valid.length > 0 && bulkParse.invalid.length === 0 && bulkParse.valid.length <= BULK_MAX_ITEMS;
  const bulkTotal = prices[SERVICE_KEY] === undefined ? undefined : prices[SERVICE_KEY] * bulkParse.valid.length;

  function prepare(event: FormEvent) {
    event.preventDefault();
    if (mode === 'bulk' && !bulkReady) return;
    setShowPin(true);
  }

  function switchMode(next: 'single' | 'bulk') {
    setMode(next);
    setMessage('');
  }

  async function submitBulk(pin: string) {
    setShowPin(false);
    setBusy(true);
    setMessage('');
    try {
      const result = await api.post<{ status: boolean; message: string; data: BulkSubmitSummary }>(
        '/verification/personalization/bulk',
        { tracking_ids: bulkParse.valid, pin },
        true,
        SLIP_REQUEST_TIMEOUT_MS,
        idempotency.current(bulkParse.valid.join(','))
      );
      if (!result.status) throw new Error(result.message);
      idempotency.reset();
      setBulkSummary(result.data);
      void refresh();
    } catch (error) {
      if (wasInterrupted(error)) {
        setMessage(INTERRUPTED_MESSAGE);
      } else {
        idempotency.reset();
        setMessage(error instanceof Error ? error.message : 'Request failed.');
      }
    } finally {
      setBusy(false);
    }
  }

  function submit(pin: string) {
    return mode === 'bulk' ? submitBulk(pin) : submitSingle(pin);
  }

  async function submitSingle(pin: string) {
    setShowPin(false);
    setBusy(true);
    setMessage('');
    try {
      const result = await api.post<{ status: boolean; message?: string; data?: { reference: string } }>('/verification/personalization', {
        tracking_id: trackingId,
        pin
      });
      if (!result.status) throw new Error(result.message);
      setMessage(`Request submitted — reference ${result.data?.reference}. Track its progress below.`);
      setChosen(false);
      setTrackingId('');
      setConsent(false);
      void refresh();
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : error instanceof Error ? error.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus(ticketId: string | null) {
    if (!ticketId) return;
    setCheckingId(ticketId);
    try {
      await api.get(`/verification/personalization/${ticketId}`);
    } catch {
      // status check failures are transient - the row just won't have updated this time
    } finally {
      setCheckingId(null);
      void refresh();
    }
  }

  const filtered = tickets.filter((t) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return t.reference.toLowerCase().includes(q) || (t.ticket_id ?? '').toLowerCase().includes(q) || t.status.includes(q) || String(t.amount).includes(q);
  });

  return (
    <AppShell>
      <div className="mx-auto max-w-4xl">
        <PageHeader title="NIN Personalization" subtitle="Get your already-enrolled NIN personalized at NIMC, tracked from submission to completion." />

        <section className={FORM_SECTION_CLASSES}>
          {bulkSummary ? (
            <BulkSubmitResults
              summary={bulkSummary}
              onDone={() => {
                setBulkSummary(null);
                setBulkText('');
                setMessage('');
              }}
            />
          ) : (
          <form onSubmit={prepare}>
            <BulkModeToggle mode={mode} onChange={switchMode} />
            <label className={FORM_LABEL_CLASSES}>
              Choose Service
              <select
                required
                value={chosen ? SERVICE_KEY : ''}
                onChange={(e) => setChosen(e.target.value === SERVICE_KEY)}
                className={`mt-1 ${FORM_INPUT_CLASSES}`}
              >
                <option value="">-- Select Service --</option>
                <option value={SERVICE_KEY}>Personalization (Max. of 3 hrs) ({money(prices[SERVICE_KEY])})</option>
              </select>
            </label>

            {chosen && mode === 'single' && (
              <label className={`mt-4 block ${FORM_LABEL_CLASSES}`}>
                Tracking ID
                <input
                  required
                  maxLength={50}
                  placeholder="Your NIMC tracking ID"
                  className={`mt-1 ${FORM_INPUT_CLASSES}`}
                  value={trackingId}
                  onChange={(e) => setTrackingId(e.target.value)}
                />
              </label>
            )}

            {chosen && mode === 'bulk' && (
              <div className="mt-4">
                <label className={FORM_LABEL_CLASSES}>
                  Tracking IDs (one per line)
                  <textarea
                    required
                    rows={7}
                    placeholder={'Enter one Tracking ID per line\nTRACK001\nTRACK002\nTRACK003'}
                    className={`mt-1 min-h-[150px] resize-y font-mono ${FORM_INPUT_CLASSES}`}
                    value={bulkText}
                    onChange={(e) => setBulkText(e.target.value)}
                  />
                </label>
                <div className="mt-2 flex flex-wrap justify-between gap-2 font-body text-xs text-[#0b2f73]/70">
                  <span>
                    IDs entered: <b className={bulkParse.valid.length > BULK_MAX_ITEMS ? 'text-ember-600' : 'text-[#0b2f73]'}>{bulkParse.valid.length}</b> / {BULK_MAX_ITEMS} max
                    {bulkParse.duplicates > 0 && <span> · {bulkParse.duplicates} duplicate{bulkParse.duplicates > 1 ? 's' : ''} ignored</span>}
                  </span>
                  <span>Each ID is charged separately</span>
                </div>
                {bulkParse.invalid.length > 0 && <p className="mt-2 rounded-lg bg-ember-500/10 p-3 font-body text-xs text-ember-600">Each Tracking ID must be between 1 and 50 characters. Fix: {bulkParse.invalid.slice(0, 5).join(', ')}{bulkParse.invalid.length > 5 && ` and ${bulkParse.invalid.length - 5} more`}</p>}
                {bulkParse.valid.length > BULK_MAX_ITEMS && <p className="mt-2 rounded-lg bg-ember-500/10 p-3 font-body text-xs text-ember-600">Submit up to {BULK_MAX_ITEMS} Tracking IDs per batch.</p>}
              </div>
            )}

            <p className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 font-body text-sm leading-relaxed text-amber-950">
              <b>Important:</b> NIN Personalization requests are non-refundable once submitted. Please confirm that your Tracking ID is correct and that any required IPE Clearance has been completed before continuing.
            </p>

            <label className="mt-5 flex items-start gap-2 font-body text-xs text-[#0b2f73]/80">
              <input type="checkbox" required checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 rounded border-blue-300 text-[#0b2f73] focus:ring-[#0b2f73]" />
              I confirm that I have the legal right to request this NIN personalization service.
            </label>

            <button disabled={busy || !consent || !chosen || (mode === 'bulk' && !bulkReady)} className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[#0b2f73] px-6 py-3 font-display font-semibold text-white disabled:opacity-60">
              {busy ? <Loader2 size={16} className="animate-spin" /> : 'Submit Request'}
            </button>
            {mode === 'bulk' && chosen && <p className="mt-3 rounded-full bg-blue-50 px-4 py-2 text-center font-body text-sm font-bold text-[#0b2f73]">Total: {money(bulkTotal)} ({bulkParse.valid.length} × {money(prices[SERVICE_KEY])})</p>}
            {message && <p className="mt-3 rounded-lg bg-blue-50 p-3 font-body text-sm text-[#0b2f73]">{message}</p>}
          </form>
          )}

          <div className="mt-8 border-t border-blue-100 pt-5">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                placeholder="Search tracking ID, status, amount, or reference..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className={FORM_INPUT_CLASSES}
              />
              <button type="button" onClick={() => void refresh()} className="flex items-center justify-center gap-2 rounded-xl bg-[#0b2f73] px-5 py-3 font-body text-sm font-bold text-white sm:w-auto">
                <RefreshCw size={14} /> Search
              </button>
            </div>

            {loadingTickets ? (
              <p className="mt-4 font-body text-sm text-[#0b2f73]/70">Loading…</p>
            ) : filtered.length === 0 ? (
              <p className="mt-4 rounded-xl border border-dashed border-blue-200 px-4 py-4 text-center font-body text-sm text-[#0b2f73]/70">No NIN personalization requests found.</p>
            ) : (
              <div className="mt-4 overflow-x-auto rounded-xl border border-blue-100 bg-blue-50">
                <table className="w-full text-left font-body text-xs">
                  <thead>
                    <tr className="border-b border-blue-100 text-[#0b2f73]/70">
                      {['Check Status', 'Service', 'Tracking ID', 'Message', 'Status', 'NIN verification', 'Date'].map((h) => (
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
                              onClick={() => void checkStatus(t.ticket_id)}
                              disabled={checkingId === t.ticket_id}
                              className="flex items-center gap-1 rounded-lg bg-[#0b2f73] px-2 py-1.5 font-bold text-white disabled:opacity-60"
                            >
                              {checkingId === t.ticket_id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Check
                            </button>
                          ) : (
                            <span className="text-[#0b2f73]/40">—</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-[#0b2f73]">NIN Personalization</td>
                        <td className="whitespace-nowrap px-3 py-2 font-mono text-[#0b2f73]">{t.tracking_id ?? '—'}</td>
                        <td className="px-3 py-2 text-[#0b2f73]/70">{t.message}</td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <StatusBadge status={t.status} />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {t.status === 'success' && t.result_nin ? (
                            <button type="button" onClick={() => setVerifyTicket(t)} className="rounded-lg bg-[#0b2f73] px-3 py-1.5 font-bold text-white">Verify NIN</button>
                          ) : <span className="text-[#0b2f73]/40">—</span>}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-[#0b2f73]/70">{new Date(t.created_at).toLocaleDateString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>

      <PinConfirmDialog open={showPin} onClose={() => setShowPin(false)} onVerified={submit} />
      {verifyTicket && <NinResultVerification key={verifyTicket.transaction_id} ticket={verifyTicket} onClose={() => setVerifyTicket(null)} />}
    </AppShell>
  );
}
