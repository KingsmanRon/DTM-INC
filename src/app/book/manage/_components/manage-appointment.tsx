"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { BOOKING_RULES, addDays, formatDate, formatTime } from "@/lib/booking/slots";

type Appointment = {
  reference: string;
  status: "booked" | "cancelled";
  starts_at: string;
  ends_at: string;
  first_name: string;
  type_slug: string;
  type_name: string;
  location_slug: string;
  location_name: string;
  location_address: string;
  location_phone: string | null;
};

type Load =
  | { state: "loading" }
  | { state: "missing" }
  | { state: "error"; message: string }
  | { state: "ready"; appointment: Appointment; canChange: boolean };

async function post<T>(url: string, body: unknown): Promise<{ ok: boolean; json: T & { message?: string } }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  const json = (await res.json().catch(() => ({}))) as T & { message?: string };
  return { ok: res.ok, json };
}

function todayLocal(): string {
  return new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
}

export function ManageAppointment() {
  const [token, setToken] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [mode, setMode] = useState<"view" | "cancel" | "move">("view");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (t: string) => {
    const { ok, json } = await post<{ appointment: Appointment; canChange: boolean }>(
      "/api/v1/public/booking/manage/lookup",
      { token: t }
    );
    if (ok) setLoad({ state: "ready", appointment: json.appointment, canChange: json.canChange });
    else if (json.message && !/find/i.test(json.message)) setLoad({ state: "error", message: json.message });
    else setLoad({ state: "missing" });
  }, []);

  useEffect(() => {
    const t = window.location.hash.slice(1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(t)) {
      setLoad({ state: "missing" });
      return;
    }
    setToken(t);
    void refresh(t);
  }, [refresh]);

  if (load.state === "loading") {
    return <div className="card max-w-xl text-sm text-text-secondary" aria-busy="true">Loading your appointment…</div>;
  }
  if (load.state !== "ready" || !token) {
    return (
      <div className="card max-w-xl space-y-2">
        <h1 className="text-xl font-semibold">Appointment not found</h1>
        <p className="text-sm text-text-secondary">
          {load.state === "error" ? load.message : "Open the full link from your SMS or email, or call the rooms."}
        </p>
      </div>
    );
  }

  const a = load.appointment;
  const past = new Date(a.starts_at).getTime() <= Date.now();
  const rebook = `/book/${a.location_slug}/${a.type_slug}`;

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      const { ok, json } = await post("/api/v1/public/booking/manage/cancel", { token });
      if (!ok) return setError(json.message ?? "We couldn't cancel right now. Please call the rooms.");
      setMode("view");
      setNotice("Your appointment is cancelled.");
      await refresh(token!);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card max-w-xl space-y-4">
      <div>
        <p className="text-sm text-text-secondary">{a.first_name ? `Hello ${a.first_name}` : "Your appointment"}</p>
        <h1 className="text-xl font-semibold">
          {a.status === "cancelled" ? "This appointment is cancelled" : past ? "This appointment has passed" : "Your appointment"}
        </h1>
      </div>
      {notice ? (
        <p className="rounded-md bg-state-success/10 px-3 py-2 text-sm" role="status">{notice}</p>
      ) : null}
      <dl className="grid grid-cols-[90px_1fr] gap-y-2 text-sm">
        <dt className="text-text-secondary">What</dt>
        <dd>{a.type_name} (in person)</dd>
        <dt className="text-text-secondary">When</dt>
        <dd className={a.status === "cancelled" ? "line-through text-text-secondary" : ""}>
          {formatDate(a.starts_at)}, {formatTime(a.starts_at)} &ndash; {formatTime(a.ends_at)}
        </dd>
        <dt className="text-text-secondary">Where</dt>
        <dd>
          {a.location_name}
          <span className="block text-text-secondary">{a.location_address}</span>
        </dd>
        <dt className="text-text-secondary">Reference</dt>
        <dd className="font-mono">{a.reference}</dd>
      </dl>

      {load.canChange && mode === "view" ? (
        <div className="flex flex-wrap gap-2 border-t border-border-subtle pt-4">
          <button type="button" className="btn-primary" onClick={() => { setNotice(null); setMode("move"); }}>
            Change the time
          </button>
          <button type="button" className="btn-secondary" onClick={() => { setNotice(null); setMode("cancel"); }}>
            Cancel appointment
          </button>
        </div>
      ) : null}

      {load.canChange && mode === "cancel" ? (
        <div className="space-y-2 border-t border-border-subtle pt-4">
          <p className="text-sm">Cancel this appointment? The time will be given to someone else.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary !bg-state-danger" disabled={busy} onClick={cancel}>
              {busy ? "Cancelling…" : "Yes, cancel it"}
            </button>
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => setMode("view")}>Keep it</button>
          </div>
          {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
        </div>
      ) : null}

      {load.canChange && mode === "move" ? (
        <MovePicker
          token={token}
          appointment={a}
          onDone={async (message) => {
            setMode("view");
            setNotice(message);
            await refresh(token);
          }}
          onClose={() => setMode("view")}
        />
      ) : null}

      {!load.canChange ? <Link className="btn-primary" href={rebook}>Book a new appointment</Link> : null}
      {a.location_phone ? (
        <p className="text-xs text-text-secondary">Questions? Call the rooms on {a.location_phone}.</p>
      ) : null}
    </div>
  );
}

function MovePicker({
  token,
  appointment,
  onDone,
  onClose,
}: {
  token: string;
  appointment: Appointment;
  onDone: (message: string) => Promise<void>;
  onClose: () => void;
}) {
  const today = todayLocal();
  const max = addDays(today, BOOKING_RULES.horizonDays);
  const [day, setDay] = useState(today);
  const [slots, setSlots] = useState<string[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setSlots(null);
    setChosen(null);
    const q = new URLSearchParams({ location: appointment.location_slug, type: appointment.type_slug, from: day, to: day });
    fetch(`/api/v1/public/booking/availability?${q}`, { cache: "no-store" })
      .then((r) => r.json().catch(() => ({})))
      .then((j: { days?: Record<string, string[]> }) => {
        if (live) setSlots((j.days?.[day] ?? []).filter((s) => s !== appointment.starts_at));
      })
      .catch(() => live && setSlots([]));
    return () => {
      live = false;
    };
  }, [day, appointment.location_slug, appointment.type_slug, appointment.starts_at]);

  async function move() {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const { ok, json } = await post<{ startsAt: string }>("/api/v1/public/booking/manage/reschedule", {
        token,
        startsAt: chosen,
      });
      if (!ok) return setError(json.message ?? "We couldn't move the appointment. Please call the rooms.");
      await onDone(`Moved to ${formatDate(json.startsAt)}, ${formatTime(json.startsAt)}. We'll confirm by SMS.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-border-subtle pt-4">
      <label className="block text-sm font-medium" htmlFor="move-day">Choose a new day</label>
      <input
        id="move-day"
        type="date"
        className="input w-auto"
        min={today}
        max={max}
        value={day}
        onChange={(e) => e.target.value && setDay(e.target.value)}
      />
      {slots === null ? (
        <p className="text-sm text-text-secondary" aria-busy="true">Checking free times…</p>
      ) : slots.length === 0 ? (
        <p className="text-sm text-text-secondary">No free times on this day. Try another day.</p>
      ) : (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Free times">
          {slots.map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={chosen === s}
              className={chosen === s ? "btn-primary" : "btn-secondary"}
              onClick={() => setChosen(s)}
            >
              {formatTime(s)}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary" disabled={!chosen || busy} onClick={move}>
          {busy ? "Moving…" : "Move my appointment"}
        </button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>Back</button>
      </div>
      <p className="text-xs text-text-secondary">You can move an appointment online twice, up to two hours before it starts.</p>
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </div>
  );
}
