"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export function CancelButton({ token, rebookHref }: { token: string; rebookHref: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/public/booking/manage/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setError(json.message ?? "We couldn't cancel right now. Please call the rooms.");
        return;
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" onClick={() => setConfirming(true)}>Cancel appointment</button>
        <Link className="btn-secondary" href={rebookHref}>See other times</Link>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-sm">Cancel this appointment? The time will be given to someone else.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary !bg-state-danger" disabled={busy} onClick={cancel}>
          {busy ? "Cancelling…" : "Yes, cancel it"}
        </button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => setConfirming(false)}>Keep it</button>
      </div>
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </div>
  );
}
