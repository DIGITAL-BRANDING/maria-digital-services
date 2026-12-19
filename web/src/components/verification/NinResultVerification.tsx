import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { PinConfirmDialog } from '../PinConfirmDialog';
import { runSlipFlow, type SlipResultData } from '../../lib/slip';
import { SlipResultView, useVerificationPrices, useIdempotencyKey, money, FORM_INPUT_CLASSES, type ServiceTicket } from './shared';

const RESULT_TIERS = ['regular', 'standard', 'premium', 'vnin', 'information'] as const;
type ResultTier = (typeof RESULT_TIERS)[number];
const RESULT_TIER_KEYS: Record<ResultTier, string> = {
  regular: 'NIN_SLIP_REGULAR', standard: 'NIN_SLIP_STANDARD', premium: 'NIN_SLIP_PREMIUM',
  vnin: 'NIN_SLIP_VNIN', information: 'NIN_SLIP_INFORMATION'
};

export function NinResultVerification({ ticket, onClose }: { ticket: ServiceTicket; onClose: () => void }) {
  const { prices, priceRows, error } = useVerificationPrices();
  const [tier, setTier] = useState<ResultTier>('standard');
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<SlipResultData | null>(null);
  const idempotency = useIdempotencyKey();
  const key = RESULT_TIER_KEYS[tier];
  const available = priceRows[key]?.isActive === true;

  async function submit(pin: string) {
    if (!ticket.result_nin || !available) return;
    setShowPin(false);
    setBusy(true);
    setMessage('');
    try {
      await runSlipFlow({
        path: '/verification/nin/by-nin',
        body: { nin: ticket.result_nin, tier, pin },
        fingerprint: `${ticket.result_nin}|${tier}`,
        idempotency, setMessage, setResult,
        watch: () => setMessage('Your request is being confirmed. Check Recent requests on the NIN verification page before submitting again.')
      });
    } finally {
      setBusy(false);
    }
  }

  return <>
    {!result && <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/60 p-4" onClick={busy ? undefined : onClose}>
      <section role="dialog" aria-modal="true" aria-label="Verify NIN" className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" onClick={(event) => event.stopPropagation()}>
        <h2 className="font-display text-xl font-bold text-[#0b2f73]">Verify NIN</h2>
        <p className="mt-2 text-sm text-slate-600">NIN from this completed request</p>
        <p className="mt-1 font-mono font-bold text-[#0b2f73]">{ticket.result_nin}</p>
        <label className="mt-4 block text-sm font-semibold text-[#0b2f73]">Slip type
          <select value={tier} onChange={(event) => setTier(event.target.value as ResultTier)} disabled={busy} className={`mt-1 ${FORM_INPUT_CLASSES}`}>
            {RESULT_TIERS.map((option) => <option key={option} value={option} disabled={!priceRows[RESULT_TIER_KEYS[option]]?.isActive}>
              {option.charAt(0).toUpperCase() + option.slice(1)} Slip · {money(prices[RESULT_TIER_KEYS[option]])}
            </option>)}
          </select>
        </label>
        {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
        {message && <p className="mt-3 rounded-lg bg-blue-50 p-3 text-sm text-[#0b2f73]">{message}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-lg border border-blue-200 px-4 py-2 text-sm text-[#0b2f73]">Close</button>
          <button type="button" onClick={() => setShowPin(true)} disabled={busy || !available} className="rounded-lg bg-[#0b2f73] px-4 py-2 text-sm font-bold text-white disabled:opacity-60">{busy ? <Loader2 size={16} className="animate-spin" /> : 'Confirm verification'}</button>
        </div>
      </section>
    </div>}
    <PinConfirmDialog open={showPin} onClose={() => setShowPin(false)} onVerified={submit} />
    {result && <SlipResultView result={result} message={message || 'Verification successful'} onDone={onClose} />}
  </>;
}
