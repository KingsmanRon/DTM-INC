"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  BOOKING_RULES,
  addDays,
  formatDate,
  formatTime,
  isoWeekday,
} from "@/lib/booking/slots";

type Props = {
  location: { slug: string; name: string; address: string; phone: string | null };
  type: { slug: string; name: string; durationMinutes: number };
  today: string; // practice-local YYYY-MM-DD
};

type Booked = {
  reference: string;
  startsAt: string;
  endsAt: string;
  typeName: string;
  locationName: string;
  locationAddress: string;
  locationPhone: string | null;
  manageUrl: string;
  smsSent: boolean;
  emailSent: boolean;
};

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const monthTitle = new Intl.DateTimeFormat("en-ZA", { month: "long", year: "numeric", timeZone: "UTC" });

function monthStart(date: string) {
  return `${date.slice(0, 7)}-01`;
}
function monthEnd(start: string) {
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7));
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function shiftMonth(start: string, delta: number) {
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7));
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 10);
}

function icsFor(b: Booked): string {
  const stamp = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/([,;])/g, "\\$1").replace(/\n/g, "\\n");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DTM Inc//Appointments//EN",
    "BEGIN:VEVENT",
    `UID:${b.reference}@dtm-appointments`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(b.startsAt)}`,
    `DTEND:${stamp(b.endsAt)}`,
    `SUMMARY:${esc(`${b.typeName} (Ref ${b.reference})`)}`,
    `LOCATION:${esc(`${b.locationName}, ${b.locationAddress}`)}`,
    `DESCRIPTION:${esc(`Bring your ID and medical aid card. Cancel or change: ${b.manageUrl}`)}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

export function BookingFlow({ location, type, today }: Props) {
  const lastBookable = addDays(today, BOOKING_RULES.horizonDays);
  const [month, setMonth] = useState(monthStart(today));
  const [days, setDays] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  const [step, setStep] = useState<"pick" | "details" | "done">("pick");

  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [existing, setExisting] = useState<"" | "yes" | "no">("");
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);

  const load = useCallback(
    async (start: string, pickFirst: boolean) => {
      const from = start < today ? today : start;
      const to = monthEnd(start) > lastBookable ? lastBookable : monthEnd(start);
      setLoading(true);
      setLoadError(null);
      if (from > to) {
        setDays({});
        setLoading(false);
        return;
      }
      try {
        const qs = new URLSearchParams({ location: location.slug, type: type.slug, from, to });
        const res = await fetch(`/api/v1/public/booking/availability?${qs.toString()}`, { cache: "no-store" });
        const json = (await res.json()) as { days?: Record<string, string[]>; message?: string };
        if (!res.ok || !json.days) throw new Error(json.message ?? "Could not load free times.");
        setDays(json.days);
        if (pickFirst) {
          const first = Object.keys(json.days).sort().find((d) => (json.days![d] ?? []).length > 0) ?? null;
          setDate(first);
        }
      } catch (err) {
        setLoadError((err as Error).message || "Could not load free times. Please try again.");
        setDays({});
      } finally {
        setLoading(false);
      }
    },
    [location.slug, type.slug, today, lastBookable]
  );

  useEffect(() => {
    void load(month, true);
  }, [month, load]);

  const grid = useMemo(() => {
    const first = month;
    const lead = isoWeekday(first) - 1;
    const total = Number(monthEnd(first).slice(8, 10));
    const cells: (string | null)[] = Array.from({ length: lead }, () => null);
    for (let d = 1; d <= total; d++) cells.push(`${first.slice(0, 8)}${String(d).padStart(2, "0")}`);
    while (cells.length % 7 !== 0) cells.push(null);
    return cells;
  }, [month]);

  const slots = date ? days[date] ?? [] : [];
  const canGoBack = month > monthStart(today);
  const canGoForward = shiftMonth(month, 1) <= lastBookable;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!slot) return;
    setError(null);
    if (!existing) {
      setError("Please tell us if you have been to the doctor before.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/public/booking/appointments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          location: location.slug,
          type: type.slug,
          startsAt: slot,
          name,
          phone,
          email,
          existingPatient: existing === "yes",
          consent,
          website,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as Booked & {
        message?: string;
        error?: string;
        issues?: { message: string }[];
      };
      if (!res.ok) {
        setError(json.issues?.[0]?.message ?? json.message ?? "Something went wrong. Please try again.");
        if (json.error === "slot_unavailable") {
          setStep("pick");
          setSlot(null);
          void load(month, false);
        }
        return;
      }
      setBooked(json);
      setStep("done");
    } catch {
      setError("We couldn't reach the server. Check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (step === "done" && booked) {
    const ics = `data:text/calendar;charset=utf-8,${encodeURIComponent(icsFor(booked))}`;
    return (
      <section className="p-6 space-y-4" aria-live="polite">
        <div className="flex items-center gap-3">
          <span className="h-10 w-10 rounded-full bg-state-success/20 text-state-success flex items-center justify-center text-xl">
            &#10003;
          </span>
          <div>
            <h2 className="text-xl font-semibold">Your appointment is booked</h2>
            <p className="text-sm text-text-secondary">
              {booked.smsSent ? "We sent the details to your cellphone." : "Please save these details."}
              {booked.emailSent ? " A copy is in your email." : ""}
            </p>
          </div>
        </div>
        <dl className="grid grid-cols-[90px_1fr] gap-y-2 text-sm border-t border-border-subtle pt-4">
          <dt className="text-text-secondary">What</dt>
          <dd>{booked.typeName} (in person)</dd>
          <dt className="text-text-secondary">When</dt>
          <dd>
            {formatDate(booked.startsAt)}
            <br />
            {formatTime(booked.startsAt)} &ndash; {formatTime(booked.endsAt)}
          </dd>
          <dt className="text-text-secondary">Where</dt>
          <dd>
            {booked.locationName}
            <span className="block text-text-secondary">{booked.locationAddress}</span>
          </dd>
          <dt className="text-text-secondary">Reference</dt>
          <dd className="font-mono">{booked.reference}</dd>
        </dl>
        <p className="text-sm text-text-secondary">
          Please arrive 10 minutes early and bring your ID, medical aid card, and any referral letter, scans or test results.
        </p>
        <div className="flex flex-wrap gap-2">
          <a className="btn-secondary" href={ics} download={`appointment-${booked.reference}.ics`}>
            Add to calendar
          </a>
          <Link className="btn-secondary" href={booked.manageUrl.replace(/^https?:\/\/[^/]+/, "")}>
            Cancel or change
          </Link>
        </div>
      </section>
    );
  }

  if (step === "details" && slot) {
    return (
      <form onSubmit={submit} className="p-6 space-y-4 max-w-lg">
        <button type="button" className="text-sm text-text-secondary hover:text-accent-teal" onClick={() => setStep("pick")}>
          &larr; Change time
        </button>
        <div className="rounded-lg border border-border-subtle bg-bg-primary px-4 py-3 text-sm">
          <div className="font-medium">{formatDate(slot)}</div>
          <div className="text-text-secondary">
            {formatTime(slot)} &middot; {type.durationMinutes} min &middot; {location.name}
          </div>
        </div>
        <div>
          <label className="label" htmlFor="bk-name">Full name *</label>
          <input id="bk-name" className="input" autoComplete="name" required minLength={2} maxLength={120}
            value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="bk-phone">Cellphone number *</label>
          <input id="bk-phone" className="input" type="tel" inputMode="tel" autoComplete="tel" required
            placeholder="082 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} />
          <p className="text-xs text-text-secondary mt-1">We SMS your confirmation to this number.</p>
        </div>
        <div>
          <label className="label" htmlFor="bk-email">Email (optional)</label>
          <input id="bk-email" className="input" type="email" autoComplete="email" maxLength={254}
            value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <fieldset>
          <legend className="label">Have you been to Dr Mtshali before? *</legend>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input type="radio" name="existing" checked={existing === "yes"} onChange={() => setExisting("yes")} /> Yes
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="existing" checked={existing === "no"} onChange={() => setExisting("no")} /> No, first visit
            </label>
          </div>
        </fieldset>
        {/* Honeypot: hidden from people and screen readers. */}
        <div aria-hidden="true" className="absolute -left-[10000px] h-px w-px overflow-hidden">
          <label>
            Website
            <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
          </label>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={consent} onChange={(e) => setConsent(e.target.checked)} required />
          <span>
            I agree that the practice may use these details to confirm and manage this appointment by SMS, email or phone.
            See the <Link href="/privacy" className="text-accent-teal" target="_blank">privacy notice</Link>.
          </span>
        </label>
        <p className="text-xs text-text-secondary">
          Please don&rsquo;t include medical details here. The doctor will discuss them with you at the appointment.
        </p>
        {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
        <button className="btn-primary w-full sm:w-auto" disabled={submitting}>
          {submitting ? "Booking…" : "Confirm booking"}
        </button>
      </form>
    );
  }

  return (
    <section className="grid md:grid-cols-[1fr_220px]">
      <div className="p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-semibold">{monthTitle.format(new Date(`${month}T00:00:00Z`))}</h2>
          <div className="flex gap-1">
            <button type="button" className="btn-secondary !px-3 !py-1" disabled={!canGoBack}
              aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>&lsaquo;</button>
            <button type="button" className="btn-secondary !px-3 !py-1" disabled={!canGoForward}
              aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))}>&rsaquo;</button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-1 text-center text-xs text-text-secondary mb-1">
          {WEEKDAYS.map((d) => <div key={d}>{d}</div>)}
        </div>
        <div className="grid grid-cols-7 gap-1" aria-busy={loading}>
          {grid.map((d, i) => {
            if (!d) return <div key={`e${i}`} />;
            const free = (days[d] ?? []).length > 0;
            const selected = d === date;
            return (
              <button
                key={d}
                type="button"
                disabled={!free}
                onClick={() => setDate(d)}
                aria-pressed={selected}
                aria-label={`${d}${free ? `, ${(days[d] ?? []).length} free times` : ", no free times"}`}
                className={[
                  "aspect-square rounded-md text-sm flex flex-col items-center justify-center",
                  selected
                    ? "bg-accent-dtm-green text-white"
                    : free
                      ? "bg-bg-primary border border-border-subtle hover:border-accent-teal font-medium"
                      : "text-text-secondary/50 cursor-not-allowed",
                ].join(" ")}
              >
                {Number(d.slice(8))}
                {d === today ? <span className="h-1 w-1 rounded-full bg-current mt-0.5" /> : null}
              </button>
            );
          })}
        </div>
        {loading ? <p className="text-xs text-text-secondary mt-3">Loading free times…</p> : null}
        {loadError ? <p className="text-sm text-state-danger mt-3" role="alert">{loadError}</p> : null}
        {!loading && !loadError && Object.values(days).every((s) => s.length === 0) ? (
          <p className="text-sm text-text-secondary mt-3">
            No free times this month.{" "}
            {canGoForward ? "Try the next month, or call the rooms." : "Please call the rooms."}
          </p>
        ) : null}
        {error ? <p className="text-sm text-state-danger mt-3" role="alert">{error}</p> : null}
      </div>
      <div className="p-5 border-t md:border-t-0 md:border-l border-border-subtle">
        {date ? (
          <>
            <h3 className="text-sm font-medium mb-3">{formatDate(`${date}T10:00:00Z`)}</h3>
            {slots.length === 0 ? (
              <p className="text-sm text-text-secondary">No free times on this day.</p>
            ) : (
              <ul className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
                {slots.map((s) => (
                  <li key={s}>
                    <button
                      type="button"
                      className="w-full btn-secondary"
                      onClick={() => {
                        setSlot(s);
                        setError(null);
                        setStep("details");
                      }}
                    >
                      {formatTime(s)}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="text-sm text-text-secondary">Choose a day to see free times.</p>
        )}
      </div>
    </section>
  );
}
