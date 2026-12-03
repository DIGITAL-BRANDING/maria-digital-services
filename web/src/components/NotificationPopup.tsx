import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Bell, X } from 'lucide-react';
import { api } from '../lib/api';

type NotificationItem = {
  id: string;
  title: string;
  body: string;
  type?: string;
  is_read?: boolean;
  show_as_popup?: boolean;
  created_at?: string;
};

const DASHBOARD_PATH = '/dashboard';

/**
 * The admin "Show as popup" announcement. Rules:
 *  - Only notifications the admin flagged as a popup are ever shown here. Every other
 *    notification lives in the bell / notifications list and never opens a modal.
 *  - Only the NEWEST popup is shown. Sending a new popup replaces the previous one;
 *    the older one stays in the user's notification list but stops popping up.
 *  - It appears only on the dashboard: after login, after a refresh while on the
 *    dashboard, and whenever the user clicks back to the dashboard. It does not
 *    interrupt the user on any other page.
 *  - Closing it hides it until the user next arrives at the dashboard, so it is
 *    not stored as "dismissed" anywhere and returns on the next refresh/login.
 */
export default function NotificationPopup() {
  const { pathname } = useLocation();
  const onDashboard = pathname.replace(/\/+$/, '') === DASHBOARD_PATH;
  const [notice, setNotice] = useState<NotificationItem | null>(null);

  useEffect(() => {
    // Each arrival at the dashboard starts fresh; leaving it hides any open popup.
    setNotice(null);
    if (!onDashboard) return;
    let active = true;
    (async () => {
      try {
        // Newest first (the API sorts by creation time), so [0] is the latest popup.
        const response = await api.get<{ data?: NotificationItem[] }>('/notifications?popup=true&limit=1');
        if (!active) return;
        const latest = (response.data ?? []).find((item) => item.show_as_popup !== false);
        if (latest) setNotice(latest);
      } catch {
        // Notifications are optional; never block access to the services.
      }
    })();
    return () => { active = false; };
  }, [onDashboard]);

  const close = async () => {
    if (!notice) return;
    const id = notice.id;
    setNotice(null);
    try { await api.post('/notifications/read', { ids: [id] }); } catch { /* best effort */ }
  };

  if (!notice) return null;
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-[2px]" role="dialog" aria-modal="true" aria-labelledby="notification-title">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-brand-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between bg-brand-700 px-5 py-4 text-white">
          <div className="flex items-center gap-3"><span className="rounded-full bg-white/15 p-2"><Bell size={20} /></span><h2 id="notification-title" className="text-base font-bold">{notice.title}</h2></div>
          <button onClick={close} aria-label="Close notification" className="rounded-lg p-1.5 text-white/80 hover:bg-white/15 hover:text-white"><X size={19} /></button>
        </div>
        <div className="px-5 py-6"><p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{notice.body}</p></div>
        <div className="flex justify-end border-t border-slate-100 bg-slate-50 px-5 py-4"><button onClick={close} className="rounded-xl bg-brand-700 px-6 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-brand-800 focus:outline-none focus:ring-2 focus:ring-brand-200">OK / Continue</button></div>
      </div>
    </div>
  );
}
