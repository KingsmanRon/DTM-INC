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
import { Icon } from "../../../_components/icons";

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
  smsQueued: boolean;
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

const STEPS = [
  { key: "pick", label: "Time" },
  { key: "details", label: "Your details" },
  { key: "done", label: "Booked" },
] as const;

// Wayfinding: where the patient is in the three steps.
function StepIndicator({ step }: { step: "pick" | "details" | "done" }) {
  const current = STEPS.findIndex((s) => s.key === step);
  return (
    <ol className="flex items-center gap-2 text-xs text-text-secondary" aria-label="Booking steps">
      {STEPS.map((s, i) => {
        const state = i < current ? "done" : i === current ? "current" : "todo";
        return (
          <li key={s.key} className="flex items-center gap-2" aria-current={state === "current" ? "step" : undefined}>
            <span
              className={[
                "flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-medium transition-colors",
                state === "current"
                  ? "bg-accent-dtm-green text-white"
                  : state === "done"
                    ? "bg-accent-dtm-green/20 text-state-success"
                    : "border border-border-subtle",
              ].join(" ")}
            >
              {state === "done" ? <Icon name="check" className="h-3 w-3" /> : i + 1}
            </span>
            <span className={state === "current" ? "text-text-primary font-medium" : ""}>{s.label}</span>
            {i < STEPS.length - 1 ? <span aria-hidden="true" className="h-px w-5 bg-border-subtle" /> : null}
          </li>
        );
      })}
    </ol>
  );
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
      <section key="done" className="enter p-6 space-y-5" aria-live="polite">
        <StepIndicator step="done" />
        <div className="flex items-center gap-3">
          <span className="h-11 w-11 shrink-0 rounded-full bg-state-success/15 text-state-success flex items-center justify-center">
            <Icon name="check" className="h-6 w-6" />
          </span>
          <div>
            <h2 className="text-2xl font-semibold heading-tight">Your appointment is booked</h2>
            <p className="text-sm text-text-secondary">
              {booked.smsQueued ? "Your confirmation SMS is queued. Please save these details." : "Please save these details."}
              {booked.emailSent ? " A confirmation email was sent." : ""}
            </p>
          </div>
        </div>
        <dl className="grid grid-cols-[90px_1fr] gap-y-3 text-sm rounded-xl border border-border-subtle bg-bg-primary p-4">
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
          <dd className="font-mono text-accent-teal">{booked.reference}</dd>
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
      <form key="details" onSubmit={submit} className="enter p-6 space-y-5 max-w-lg">
        <StepIndicator step="details" />
        <div className="flex items-start justify-between gap-3 rounded-xl border border-border-subtle bg-bg-primary px-4 py-3 text-sm">
          <div>
          <div className="font-medium">{formatDate(slot)}</div>
          <div className="text-text-secondary">
            {formatTime(slot)} &middot; {type.durationMinutes} min &middot; {location.name}
          </div>
          </div>
          <button type="button" className="press shrink-0 text-sm text-accent-teal hover:underline" onClick={() => setStep("pick")}>
            Change
          </button>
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
          <p className="text-xs text-text-secondary mt-1">Use a number where the rooms can reach you.</p>
        </div>
        <div>
          <label className="label" htmlFor="bk-email">Email (optional)</label>
          <input id="bk-email" className="input" type="email" autoComplete="email" maxLength={254}
            value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <fieldset>
          <legend className="label">Have you been to Dr Mtshali before? *</legend>
          <div className="grid grid-cols-2 gap-2">
            <label className="choice">
              <input type="radio" name="existing" checked={existing === "yes"} onChange={() => setExisting("yes")} /> Yes
            </label>
            <label className="choice">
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
        <label className="flex items-start gap-3 text-sm cursor-pointer">
          <input type="checkbox" className="check mt-0.5" checked={consent} onChange={(e) => setConsent(e.target.checked)} required />
          <span>
            I agree that the practice may use these details to confirm and manage this appointment by SMS, email or phone.
            See the <Link href="/privacy" className="text-accent-teal" target="_blank">privacy notice</Link>.
          </span>
        </label>
        <p className="text-xs text-text-secondary">
          Please don&rsquo;t include medical details here. The doctor will discuss them with you at the appointment.
        </p>
        {error ? (
          <p className="text-sm text-state-danger rounded-lg border border-state-danger/40 bg-state-danger/10 px-3 py-2" role="alert">
            {error}
          </p>
        ) : null}
        <button className="btn-primary w-full !py-3 !rounded-lg text-base" disabled={submitting} aria-busy={submitting}>
          {submitting ? (
            <span className="inline-flex items-center gap-2">
              <span aria-hidden="true" className="h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin motion-reduce:animate-none" />
              Booking…
            </span>
          ) : (
            "Confirm booking"
          )}
        </button>
      </form>
    );
  }

  return (
    <section key="pick" className="enter grid md:grid-cols-[1fr_220px]">
      <div className="p-5 sm:p-6">
        <div className="mb-5">
          <StepIndicator step="pick" />
        </div>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold heading-tight">{monthTitle.format(new Date(`${month}T00:00:00Z`))}</h2>
          <div className="flex gap-1">
            <button type="button" className="btn-secondary !h-9 !w-9 !p-0 !rounded-full" disabled={!canGoBack}
              aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}><Icon name="chevronLeft" /></button>
            <button type="button" className="btn-secondary !h-9 !w-9 !p-0 !rounded-full" disabled={!canGoForward}
              aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))}><Icon name="chevronRight" /></button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-1 text-center text-xs text-text-secondary mb-1">
          {WEEKDAYS.map((d) => <div key={d}>{d}</div>)}
        </div>
        <div className={`grid grid-cols-7 gap-1 transition-opacity ${loading ? "opacity-50" : ""}`} aria-busy={loading}>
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
                  "press aspect-square rounded-full text-sm flex flex-col items-center justify-center",
                  selected
                    ? "bg-accent-dtm-green text-white font-semibold shadow-[0_6px_16px_-6px_rgba(46,125,50,0.8)]"
                    : free
                      ? "bg-accent-dtm-green/10 text-text-primary hover:bg-accent-dtm-green/25 font-medium"
                      : "text-text-secondary/40 cursor-not-allowed",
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
      <div className="p-5 sm:p-6 border-t md:border-t-0 md:border-l border-border-subtle">
        {date ? (
          <>
            <h3 className="text-sm font-medium mb-3 md:mt-9">{formatDate(`${date}T10:00:00Z`)}</h3>
            {slots.length === 0 ? (
              <p className="text-sm text-text-secondary">No free times on this day.</p>
            ) : (
              <ul className={`grid grid-cols-3 gap-2 md:grid-cols-1 md:max-h-[380px] md:overflow-y-auto md:pr-1 md:pb-6 ${slots.length > 8 ? "scroll-fade" : ""}`}>
                {slots.map((s) => (
                  <li key={s}>
                    <button
                      type="button"
                      className="w-full btn-secondary !rounded-lg !py-2.5 font-medium hover:!border-accent-dtm-green hover:bg-accent-dtm-green/10"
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
          <p className="text-sm text-text-secondary md:mt-9">Choose a day to see free times.</p>
        )}
      </div>
    </section>
  );
}
