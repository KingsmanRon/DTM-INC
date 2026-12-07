"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { fillTemplate, smsLength } from "@/lib/notify/sms-text";

type Audience = "appointments_on_date" | "active_patients" | "custom_numbers";
type Preview = {
  recipients: number;
  invalid: number;
  duplicates: number;
  parts: number;
  sample: string;
  configured: boolean;
  tooMany: boolean;
};

const TEMPLATES: Record<Audience, string> = {
  appointments_on_date:
    "Dr Mtshali's rooms: Hi {first_name}, a reminder of your appointment on {date} at {time}, {rooms}. Ref {reference}. Please bring your ID and medical aid card.",
  active_patients: "Dr Mtshali's rooms: Hi {first_name}, ",
  custom_numbers: "Dr Mtshali's rooms: ",
};

const SAMPLE = {
  first_name: "Thandi",
  date: "Monday, 14 December 2026",
  time: "09:30",
  rooms: "Rooms at Nkanyezi Private Hospital",
  reference: "AP-000123",
};

export function SmsComposer({ defaultDate, configured }: { defaultDate: string; configured: boolean }) {
  const router = useRouter();
  const [audience, setAudience] = useState<Audience>("appointments_on_date");
  const [date, setDate] = useState(defaultDate);
  const [numbers, setNumbers] = useState("");
  const [message, setMessage] = useState(TEMPLATES.appointments_on_date);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<"preview" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const length = useMemo(() => smsLength(fillTemplate(message, SAMPLE)), [message]);

  function change<T>(setter: (v: T) => void) {
    return (v: T) => {
      setter(v);
      setPreview(null);
      setDone(null);
    };
  }

  async function call(dryRun: boolean) {
    setBusy(dryRun ? "preview" : "send");
    setError(null);
    setDone(null);
    try {
      const res = await fetch("/api/v1/messages/sms", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          audience,
          date: audience === "appointments_on_date" ? date : undefined,
          numbers: audience === "custom_numbers" ? numbers : undefined,
          message,
          dryRun,
          expectedRecipients: dryRun ? undefined : preview?.recipients,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
        message?: string;
        issues?: { message: string }[];
      };
      if (!res.ok) {
        setError(json.issues?.[0]?.message ?? json.message ?? "Something went wrong. Please try again.");
        if (json.error === "audience_changed") setPreview(null);
        return;
      }
      if (dryRun) setPreview(json as unknown as Preview);
      else {
        setDone(`Sent: ${json.accepted} accepted by Zoom Connect${json.failed ? `, ${json.failed} failed` : ""}.`);
        setPreview(null);
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card space-y-4 max-w-3xl">
      {!configured ? (
        <p className="text-sm text-state-warning">
          SMS is not set up yet. Add ZOOMCONNECT_EMAIL and ZOOMCONNECT_TOKEN to the server environment. You can still preview.
        </p>
      ) : null}
      <fieldset className="space-y-2">
        <legend className="label">Send to</legend>
        {(
          [
            ["appointments_on_date", "Patients booked on a day (reminders)"],
            ["active_patients", "All active patients with a cellphone number"],
            ["custom_numbers", "Numbers I paste"],
          ] as [Audience, string][]
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="audience"
              checked={audience === value}
              onChange={() => {
                change(setAudience)(value);
                setMessage(TEMPLATES[value]);
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>

      {audience === "appointments_on_date" ? (
        <div>
          <label className="label" htmlFor="sms-date">Appointments on</label>
          <input id="sms-date" type="date" className="input !w-auto" value={date} onChange={(e) => change(setDate)(e.target.value)} />
        </div>
      ) : null}
      {audience === "custom_numbers" ? (
        <div>
          <label className="label" htmlFor="sms-numbers">Cellphone numbers, one per line</label>
          <textarea id="sms-numbers" className="input font-mono text-sm" rows={5} placeholder={"082 123 4567\n+27 71 555 0101"}
            value={numbers} onChange={(e) => change(setNumbers)(e.target.value)} />
        </div>
      ) : null}
      {audience === "active_patients" ? (
        <p className="text-xs text-state-warning">
          Use this for practice information patients expect (closures, a change of rooms). Promotions need each
          patient&rsquo;s opt-in under POPIA section 69.
        </p>
      ) : null}

      <div>
        <label className="label" htmlFor="sms-message">Message</label>
        <textarea id="sms-message" className="input" rows={5} maxLength={918} value={message}
          onChange={(e) => change(setMessage)(e.target.value)} />
        <p className="text-xs text-text-secondary mt-1">
          Fill-ins: {"{first_name}"}
          {audience === "appointments_on_date" ? ", {date}, {time}, {rooms}, {reference}" : ""}. About {length.units} characters ·{" "}
          {length.parts} SMS part{length.parts === 1 ? "" : "s"} per person
          {length.encoding === "UCS-2" ? " (emoji or special characters make each part shorter)" : ""}.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => call(true)}>
          {busy === "preview" ? "Checking…" : "Preview recipients"}
        </button>
        {preview && preview.recipients > 0 && !preview.tooMany ? (
          <button type="button" className="btn-primary" disabled={busy !== null || !preview.configured}
            onClick={() => {
              if (confirm(`Send this SMS to ${preview.recipients} people (${preview.parts} SMS parts in total)?`)) void call(false);
            }}>
            {busy === "send" ? "Sending…" : `Send to ${preview.recipients}`}
          </button>
        ) : null}
      </div>

      {preview ? (
        <div className="rounded-lg border border-border-subtle bg-bg-primary p-3 text-sm space-y-1">
          <p>
            <strong>{preview.recipients}</strong> recipient{preview.recipients === 1 ? "" : "s"} · {preview.parts} SMS parts in total
            {preview.invalid ? ` · ${preview.invalid} skipped (not a cellphone number)` : ""}
            {preview.duplicates ? ` · ${preview.duplicates} duplicates removed` : ""}
          </p>
          {preview.tooMany ? <p className="text-state-danger">Too many recipients for one send. Narrow the list.</p> : null}
          <p className="text-text-secondary">First message:</p>
          <p className="whitespace-pre-wrap">{preview.sample}</p>
        </div>
      ) : null}
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
      {done ? <p className="text-sm text-state-success">{done}</p> : null}
    </section>
  );
}
