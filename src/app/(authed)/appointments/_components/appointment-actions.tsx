"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

async function send(url: string, method: "POST" | "DELETE", body?: unknown) {
  let res: Response;
  try {
    res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  } catch { return { ok: false as const, message: "Connection lost. Refresh and check the schedule before trying again." }; }
  if (res.ok) return { ok: true as const, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  const json = (await res.json().catch(() => ({}))) as { message?: string; issues?: { message: string }[] };
  return { ok: false as const, message: json.issues?.[0]?.message ?? json.message ?? "Something went wrong. Please try again." };
}

export function AppointmentRowActions({ id, reference, smsReady }: { id: string; reference: string; smsReady: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(smsReady);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button aria-label={`Cancel appointment ${reference}`} type="button" className="btn-secondary text-sm sm:shrink-0" onClick={() => setOpen(true)}>
        Cancel
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-2 w-full sm:w-72 max-w-full">
      <input className="input text-sm" aria-label="Cancellation reason (optional)" placeholder="Reason (optional), e.g. Doctor in theatre" maxLength={300}
        value={reason} onChange={(e) => setReason(e.target.value)} />
      <label className="flex items-center gap-2 text-xs text-text-secondary">
        <input type="checkbox" className="check" checked={notify} disabled={!smsReady} onChange={(e) => setNotify(e.target.checked)} />
        {smsReady ? "SMS the patient to rebook" : "SMS unavailable. Phone the patient."}
      </label>
      <div className="flex gap-2">
        <button type="button" className="btn-danger text-sm" disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const r = await send(`/api/v1/appointments/${id}/cancel`, "POST", { reason, notifyPatient: notify });
            setBusy(false);
            if (!r.ok) return setError(r.message);
            router.refresh();
          }}>
          {busy ? "Cancelling…" : `Cancel ${reference}`}
        </button>
        <button type="button" className="btn-secondary text-sm" disabled={busy} onClick={() => setOpen(false)}>Keep</button>
      </div>
      {error ? <p className="text-xs text-state-danger" role="alert">{error}</p> : null}
    </div>
  );
}

// Move to another time. The picker is practice time (UTC+2); the database
// checks hours, closures and clashes and refuses with a clear message.
export function RescheduleAction({ id, reference, smsReady }: { id: string; reference: string; smsReady: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState("");
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(smsReady);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button type="button" className="btn-secondary text-sm sm:shrink-0" onClick={() => setOpen(true)}>
        Reschedule
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-2 w-full sm:w-72 max-w-full">
      <label className="label !mb-0" htmlFor={`mv-${id}`}>New date and time</label>
      <input id={`mv-${id}`} type="datetime-local" step={900} className="input text-sm" value={when}
        onChange={(e) => setWhen(e.target.value)} />
      <input className="input text-sm" aria-label="Rescheduling reason (optional)" placeholder="Reason (optional)" maxLength={300} value={reason}
        onChange={(e) => setReason(e.target.value)} />
      <label className="flex items-center gap-2 text-xs text-text-secondary">
        <input type="checkbox" className="check" checked={notify} disabled={!smsReady} onChange={(e) => setNotify(e.target.checked)} />
        {smsReady ? "SMS the patient the new time" : "SMS unavailable. Phone the patient."}
      </label>
      <div className="flex gap-2">
        <button type="button" className="btn-primary text-sm" disabled={busy || !when}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const r = await send(`/api/v1/appointments/${id}/reschedule`, "POST", {
              startsAt: `${when}:00+02:00`,
              reason: reason || undefined,
              notifyPatient: notify,
            });
            setBusy(false);
            if (!r.ok) return setError(r.message);
            setOpen(false);
            router.refresh();
          }}>
          {busy ? "Moving…" : `Move ${reference}`}
        </button>
        <button type="button" className="btn-secondary text-sm" disabled={busy} onClick={() => setOpen(false)}>Back</button>
      </div>
      {error ? <p className="text-xs text-state-danger" role="alert">{error}</p> : null}
    </div>
  );
}

export function RemoveClosureButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="text-xs text-text-secondary hover:text-accent-teal" disabled={busy}
      onClick={async () => {
        if (!window.confirm("Reopen these days for booking?")) return;
        setBusy(true);
        const r = await send(`/api/v1/appointments/closures/${id}`, "DELETE");
        setBusy(false);
        if (r.ok) router.refresh();
        else alert(r.message);
      }}>
      {busy ? "Reopening…" : "Reopen"}
    </button>
  );
}

export function ClosureForm({ today, locations }: { today: string; locations: { id: string; name: string }[] }) {
  const router = useRouter();
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState(today);
  const [locationId, setLocationId] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 items-end"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const r = await send("/api/v1/appointments/closures", "POST", {
          startsOn,
          endsOn: endsOn < startsOn ? startsOn : endsOn,
          locationId: locationId || null,
          reason,
        });
        setBusy(false);
        if (!r.ok) return setError(r.message);
        setReason("");
        router.refresh();
      }}
    >
      <div>
        <label className="label" htmlFor="cl-from">From</label>
        <input id="cl-from" type="date" className="input" min={today} value={startsOn} onChange={(e) => { setStartsOn(e.target.value); if (endsOn < e.target.value) setEndsOn(e.target.value); }} required />
      </div>
      <div>
        <label className="label" htmlFor="cl-to">To</label>
        <input id="cl-to" type="date" className="input" min={startsOn} value={endsOn} onChange={(e) => setEndsOn(e.target.value)} required />
      </div>
      <div>
        <label className="label" htmlFor="cl-loc">Rooms</label>
        <select id="cl-loc" className="input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          <option value="">All rooms</option>
          {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </div>
      <div>
        <label className="label" htmlFor="cl-reason">Reason</label>
        <input id="cl-reason" className="input" placeholder="Theatre day" maxLength={200} value={reason}
          onChange={(e) => setReason(e.target.value)} required />
      </div>
      <button className="btn-primary" disabled={busy}>{busy ? "Blocking…" : "Block days"}</button>
      {error ? <p className="text-sm text-state-danger sm:col-span-full" role="alert">{error}</p> : null}
    </form>
  );
}
