"use client";

import { useEffect, useState } from "react";

type Status = {
  configured: boolean;
  smsEnabled: boolean;
  balance: number | null;
  lowCredit: boolean;
  spend: { spent_today: number; spent_month: number; daily_limit: number; monthly_limit: number } | null;
};

// Loaded after the page so a slow Zoom Connect balance call never delays it.
export function StatusPanel() {
  const [s, setS] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    fetch("/api/v1/messages/status", { credentials: "same-origin", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(setS)
      .catch(() => setFailed(true));
  }, []);
  if (failed) return <p className="text-sm text-text-secondary">Couldn&rsquo;t load the SMS balance.</p>;
  if (!s) return <p className="text-sm text-text-secondary" aria-busy="true">Loading SMS balance…</p>;
  return (
    <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
      <div className="card !p-3">
        <dt className="text-text-secondary text-xs">Sending</dt>
        <dd className={s.smsEnabled && s.configured ? "text-state-success" : "text-state-warning"}>
          {!s.configured ? "Not set up" : s.smsEnabled ? "On" : "Switched off"}
        </dd>
      </div>
      <div className="card !p-3">
        <dt className="text-text-secondary text-xs">Zoom Connect balance</dt>
        <dd className={s.lowCredit ? "text-state-danger font-medium" : ""}>
          {s.balance === null ? "Unknown" : `${s.balance} credits`}
          {s.lowCredit ? " · low, top up" : ""}
        </dd>
      </div>
      <div className="card !p-3">
        <dt className="text-text-secondary text-xs">Used today</dt>
        <dd>{s.spend ? `${Number(s.spend.spent_today)} of ${Number(s.spend.daily_limit)}` : "–"}</dd>
      </div>
      <div className="card !p-3">
        <dt className="text-text-secondary text-xs">Used this month</dt>
        <dd>{s.spend ? `${Number(s.spend.spent_month)} of ${Number(s.spend.monthly_limit)}` : "–"}</dd>
      </div>
    </dl>
  );
}
