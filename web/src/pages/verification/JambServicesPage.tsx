import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Loader2, Send } from 'lucide-react';
import AppShell from '../../components/AppShell';
import { api, ApiError } from '../../lib/api';
import { PinConfirmDialog } from '../../components/PinConfirmDialog';
import { FORM_INPUT_CLASSES, FORM_LABEL_CLASSES, FORM_SECTION_CLASSES, PageHeader, money } from '../../components/verification/shared';

type JambType = 'cbt_practice_software' | 'original_result' | 'admission_letter' | 'exam_slip' | 'result_slip' | 'admission_status' | 'reprint_registration_slip' | 'reprint_change_of_course_slip' | 'reprint_original_result_slip' | 'caps_score_screenshot' | 'retrieve_jamb_email' | 'check_olevel_upload' | 'reprint_indemnity_form' | 'check_transfer_approval';
type JambPrice = { type: JambType; title: string; unitPrice: number; isActive: boolean };
const JAMB_LABELS: Record<JambType, string> = {
  cbt_practice_software: 'JAMB CBT Practice Software', original_result: 'JAMB Original Result',
  admission_letter: 'JAMB Admission Letter', exam_slip: 'JAMB Exam Slip', result_slip: 'JAMB Result Slip',
  admission_status: 'JAMB Admission Status', reprint_registration_slip: 'JAMB Reprint Registration Slip',
  reprint_change_of_course_slip: 'JAMB Reprint Change of Course Slip', reprint_original_result_slip: 'JAMB Reprint Original Result Slip',
  caps_score_screenshot: 'JAMB CAPS Score Screenshot', retrieve_jamb_email: 'Retrieve 2026 JAMB Email',
  check_olevel_upload: "Check O'Level Upload", reprint_indemnity_form: 'JAMB Reprint Indemnity Form',
  check_transfer_approval: 'Check JAMB Transfer Approval'
};
const RANGE_OPTIONS = ['1–10', '11–50', '51–100', '101–500', 'More than 500'];
const EMPTY_PRICES: JambPrice[] = [];

export default function JambServicesPage() {
  const [prices, setPrices] = useState<JambPrice[]>(EMPTY_PRICES);
  const [service, setService] = useState<JambType>('original_result');
  const [registrationNumber, setRegistrationNumber] = useState('');
  const [candidateName, setCandidateName] = useState('');
  const [examYear, setExamYear] = useState(String(new Date().getFullYear()));
  const [email, setEmail] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [staffRange, setStaffRange] = useState('');
  const [traineeRange, setTraineeRange] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [reference, setReference] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPin, setShowPin] = useState(false);
  const selected = useMemo(() => prices.find((row) => row.type === service), [prices, service]);
  const isCbtService = service === 'cbt_practice_software';

  useEffect(() => { api.get<{ data: JambPrice[] }>('/verification/jamb/prices').then((r) => setPrices(r.data ?? [])).catch(() => setPrices([])); }, []);

  function prepare(event: FormEvent) { event.preventDefault(); setShowPin(true); }
  async function submit(pin: string) {
    setShowPin(false); setBusy(true); setError(''); setStatus('');
    try {
      const result = await api.post<{ data: { reference: string } }>('/verification/jamb', {
        service,
        ...(isCbtService ? {
          email: email.trim(), phone_number: phoneNumber.trim(), organization_name: organizationName.trim(),
          approximate_staff: staffRange, approximate_trainees: traineeRange, whatsapp_number: whatsappNumber.trim()
        } : {
          registration_number: registrationNumber.trim(), candidate_full_name: candidateName.trim(), exam_year: Number(examYear)
        }),
        pin
      });
      setReference(result.data.reference); setStatus('Request submitted and is being processed.');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Unable to submit this JAMB request. Please try again.');
    } finally { setBusy(false); }
  }

  async function checkStatus() {
    if (!reference) return;
    try {
      const result = await api.get<{ data: { status: string; response?: Record<string, unknown> } }>(`/verification/jamb/${encodeURIComponent(reference)}`);
      setStatus(result.data.status === 'success' ? 'Request completed successfully.' : result.data.status === 'failed' ? 'Request failed. Your wallet will be refunded if applicable.' : 'Request is still processing.');
    } catch (cause) { setError(cause instanceof ApiError ? cause.message : 'Unable to check request status.'); }
  }

  return <AppShell><main className="mx-auto max-w-6xl px-4 py-6"><PageHeader title="JAMB Services" subtitle="Submit a JAMB request and track its progress." />
    <div className="mt-5 grid gap-5 lg:grid-cols-2"><section className={FORM_SECTION_CLASSES}><h2 className="font-display text-lg font-bold text-[#0b2f73]">Available services</h2><ul className="mt-4 space-y-3">{prices.map((row) => <li key={row.type} className="flex justify-between gap-3 text-sm"><span>{JAMB_LABELS[row.type] ?? row.title}</span><strong>{money(row.unitPrice)}</strong></li>)}</ul><p className="mt-5 text-xs text-slate-600">Choose a JAMB service and enter the details requested for that service.</p></section>
      <form onSubmit={prepare} className={FORM_SECTION_CLASSES}><h2 className="font-display text-lg font-bold text-[#0b2f73]">Start a request</h2>
        <label className={FORM_LABEL_CLASSES}>Service<select required value={service} onChange={(e) => setService(e.target.value as JambType)} className={FORM_INPUT_CLASSES}>{prices.map((row) => <option key={row.type} value={row.type} disabled={!row.isActive}>{JAMB_LABELS[row.type] ?? row.title} — {money(row.unitPrice)}</option>)}</select></label>
        {isCbtService ? <>
          <label className={FORM_LABEL_CLASSES}>Email Address<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={FORM_INPUT_CLASSES} /></label>
          <label className={FORM_LABEL_CLASSES}>Phone Number<input required type="tel" value={phoneNumber} onChange={(e) => setPhoneNumber(e.target.value)} className={FORM_INPUT_CLASSES} /></label>
          <label className={FORM_LABEL_CLASSES}>Organization/School Name<input required value={organizationName} onChange={(e) => setOrganizationName(e.target.value)} className={FORM_INPUT_CLASSES} /></label>
          <label className={FORM_LABEL_CLASSES}>Approximate number of staff<select required value={staffRange} onChange={(e) => setStaffRange(e.target.value)} className={FORM_INPUT_CLASSES}><option value="">Select range</option>{RANGE_OPTIONS.map((range) => <option key={range}>{range}</option>)}</select></label>
          <label className={FORM_LABEL_CLASSES}>Approximate no. of Trainees<select required value={traineeRange} onChange={(e) => setTraineeRange(e.target.value)} className={FORM_INPUT_CLASSES}><option value="">Select range</option>{RANGE_OPTIONS.map((range) => <option key={range}>{range}</option>)}</select></label>
          <label className={FORM_LABEL_CLASSES}>WhatsApp Number<input required type="tel" value={whatsappNumber} onChange={(e) => setWhatsappNumber(e.target.value)} className={FORM_INPUT_CLASSES} /></label>
        </> : <>
          <label className={FORM_LABEL_CLASSES}>JAMB Registration Number<input required minLength={5} maxLength={40} value={registrationNumber} onChange={(e) => setRegistrationNumber(e.target.value)} className={FORM_INPUT_CLASSES} placeholder="e.g. 12345678AB" /></label>
          <label className={FORM_LABEL_CLASSES}>Candidate Full Name<input required minLength={2} maxLength={160} value={candidateName} onChange={(e) => setCandidateName(e.target.value)} className={FORM_INPUT_CLASSES} placeholder="Enter full name as on JAMB record" /></label>
          <label className={FORM_LABEL_CLASSES}>Exam Year<input required type="number" min="1990" max={new Date().getFullYear() + 2} value={examYear} onChange={(e) => setExamYear(e.target.value)} className={FORM_INPUT_CLASSES} /></label>
        </>}
        {error && <p className="text-sm text-red-700">{error}</p>}{status && <div className="rounded-lg bg-white/70 p-3 text-sm"><p>{status}</p>{reference && <><p className="mt-1 font-mono text-xs">Reference: {reference}</p><button type="button" onClick={() => void checkStatus()} className="mt-2 text-sm font-semibold text-[#0b2f73] underline">Check status</button></>}</div>}
        <button disabled={busy || !selected || !selected.isActive || prices.length === 0} className="mt-3 inline-flex items-center gap-2 rounded-lg bg-[#d5aa27] px-4 py-3 font-semibold text-black disabled:opacity-50">{busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}Continue to payment — {selected ? money(selected.unitPrice) : 'Loading…'}</button>
      </form></div><PinConfirmDialog open={showPin} onClose={() => setShowPin(false)} onVerified={submit} /></main></AppShell>;
}
