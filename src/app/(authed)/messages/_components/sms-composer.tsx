"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { fillTemplate, smsLength } from "@/lib/notify/sms-text";

type Audience = "appointments_on_date" | "appointments_in_closure" | "active_patients" | "selected_numbers";
type Closure = { id: string; label: string };
type Excluded = Record<string, number>;
type Preview = {
  considered: number;
  recipients: number;
  excluded: Excluded;
  segments: number;
  estimatedCredits: number;
  sample: string;
  sampleTo: string | null;
  overRecipientLimit: boolean;
  overCreditLimit: boolean;
  smsEnabled: boolean;
};

const TEMPLATES: Record<Audience, string> = {
  appointments_on_date:
    "Dr Mtshali's rooms: Hi {first_name}, a reminder of your appointment on {date} at {time}, {rooms}. Ref {reference}. Please bring your ID and medical aid card.",
  appointments_in_closure:
    "Dr Mtshali's rooms: Hi {first_name}, the rooms are closed on {date}, so your {time} appointment (ref {reference}) cannot go ahead. Please call us to book a new time.",
  active_patients: "Dr Mtshali's rooms: Hi {first_name}, ",
  selected_numbers: "Dr Mtshali's rooms: ",
};

const EXCLUSION_LABEL: Record<string, string> = {
  invalid: "not a valid number",
  not_mobile: "landline",
  unsupported_country: "country not supported",
  no_sms_rate: "country not enabled for SMS",
  duplicate: "duplicate number",
  opted_out: "asked not to receive SMS",
  preference_off: "turned this kind of SMS off",
  too_long: "message too long once filled in",
};

const SAMPLE = {
  first_name: "Thandi",
  date: "Monday, 14 December 2026",
  time: "09:30",
  rooms: "Rooms at Nkanyezi Private Hospital",
  reference: "AP-000123",
};

export function SmsComposer({
  defaultDate,
  configured,
  isDoctor,
  closures,
}: {
  defaultDate: string;
  configured: boolean;
  isDoctor: boolean;
  closures: Closure[];
}) {
  const router = useRouter();
  const [audience, setAudience] = useState<Audience>("appointments_on_date");
  const [date, setDate] = useState(defaultDate);
  const [closureId, setClosureId] = useState(closures[0]?.id ?? "");
  const [numbers, setNumbers] = useState("");
  const [message, setMessage] = useState(TEMPLATES.appointments_on_date);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<"preview" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const length = useMemo(() => smsLength(fillTemplate(message, SAMPLE)), [message]);
  const audiences: [Audience, string][] = [
    ["appointments_on_date", "Patients booked on a day"],
    ["appointments_in_closure", "Patients booked during a closure"],
    ["active_patients", "All active patients with a cellphone number"],
    ...(isDoctor ? ([["selected_numbers", "Numbers I paste (up to 50)"]] as [Audience, string][]) : []),
  ];

  function change<T>(setter: (v: T) => void) {
    return (v: T) => {
      setter(v);
      setPreview(null);
      setDone(null);
    };
  }

  async function call(dryRun: boolean) {
    setBusy(dryRun ? "preview" : "create");
    setError(null);
    setDone(null);
    try {
      const res = await fetch("/api/v1/messages/campaigns", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          audience,
          date: audience === "appointments_on_date" ? date : undefined,
          closureId: audience === "appointments_in_closure" ? closureId : undefined,
          numbers: audience === "selected_numbers" ? numbers : undefined,
          message,
          dryRun,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
        message?: string;
        issues?: { message: string }[];
        campaign?: { reference: string };
      };
      if (!res.ok) {
        setError(json.issues?.[0]?.message ?? json.message ?? "Something went wrong. Please try again.");
        return;
      }
      setPreview(json as unknown as Preview);
      if (!dryRun) {
        setDone(
          `Saved as ${json.campaign?.reference}. Nothing is sent until the doctor approves it below.`
        );
        setPreview(null);
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  const excludedEntries = preview ? Object.entries(preview.excluded).filter(([, n]) => n > 0) : [];
  const fillIns =
    audience === "appointments_on_date" || audience === "appointments_in_closure"
      ? "{first_name}, {date}, {time}, {rooms}, {reference}"
      : audience === "active_patients"
        ? "{first_name}"
        : "none";

  return (
    <section className="card space-y-5 max-w-3xl !rounded-2xl" aria-labelledby="composer-title">
      <h2 id="composer-title" className="section-title">New message</h2>
      {!configured ? (
        <p className="text-sm text-state-warning">
          SMS is not set up yet (Zoom Connect credentials missing). You can still prepare and preview a campaign.
        </p>
      ) : null}
      <fieldset className="space-y-2">
        <legend className="label">Send to</legend>
        {audiences.map(([value, label]) => (
          <label key={value} className="choice">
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
      {audience === "appointments_in_closure" ? (
        closures.length === 0 ? (
          <p className="text-sm text-text-secondary">No upcoming closures. Add one under Appointments first.</p>
        ) : (
          <div>
            <label className="label" htmlFor="sms-closure">Closure</label>
            <select id="sms-closure" className="input !w-auto" value={closureId} onChange={(e) => change(setClosureId)(e.target.value)}>
              {closures.map((c) => (
                <option key={c.id} value={c.id}>{c.label}</option>
              ))}
            </select>
          </div>
        )
      ) : null}
      {audience === "selected_numbers" ? (
        <div>
          <label className="label" htmlFor="sms-numbers">Cellphone numbers, one per line (up to 50)</label>
          <textarea id="sms-numbers" className="input font-mono text-sm" rows={5} placeholder={"082 123 4567\n+27 71 555 0101"}
            value={numbers} onChange={(e) => change(setNumbers)(e.target.value)} />
        </div>
      ) : null}
      {audience === "active_patients" ? (
        <p className="text-xs text-state-warning">
          Use this for practice information patients expect (closures, a change of rooms). Promotions need each
          patient&rsquo;s opt-in under POPIA section 69. Patients who turned announcements off are left out.
        </p>
      ) : null}

      <div>
        <label className="label" htmlFor="sms-message">Message</label>
        <textarea id="sms-message" className="input" rows={5} maxLength={918} value={message}
          onChange={(e) => change(setMessage)(e.target.value)} aria-describedby="sms-message-help" />
        <p id="sms-message-help" className="text-xs text-text-secondary mt-1">
          Fill-ins: {fillIns}. About {length.units} characters · {length.parts} SMS part{length.parts === 1 ? "" : "s"} per person
          {length.encoding === "UCS-2" ? " (emoji or special characters make each part shorter)" : ""}. Never include
          diagnoses, results or other medical details.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => call(true)}>
          {busy === "preview" ? "Checking…" : "Preview recipients and cost"}
        </button>
        {preview && preview.recipients > 0 && !preview.overRecipientLimit ? (
          <button type="button" className="btn-primary" disabled={busy !== null} onClick={() => call(false)}>
            {busy === "create" ? "Saving…" : isDoctor ? "Save for approval" : "Send to the doctor for approval"}
          </button>
        ) : null}
      </div>

      {preview ? (
        <div className="rounded-lg border border-border-subtle bg-bg-primary p-3 text-sm space-y-2" role="status">
          <p>
            <strong>{preview.recipients}</strong> of {preview.considered} will receive it · {preview.segments} SMS parts ·
            about <strong>{preview.estimatedCredits}</strong> credits
          </p>
          {excludedEntries.length ? (
            <ul className="text-text-secondary list-disc pl-5">
              {excludedEntries.map(([k, n]) => (
                <li key={k}>{n} left out: {EXCLUSION_LABEL[k] ?? k}</li>
              ))}
            </ul>
          ) : null}
          {preview.overRecipientLimit ? <p className="text-state-danger">Too many recipients for one campaign. Narrow the list.</p> : null}
          {preview.overCreditLimit ? (
            <p className="text-state-warning">This is over the per-campaign or daily credit limit: the doctor cannot approve it without raising the limit in Settings. Approval also checks what is left of the chosen day and month.</p>
          ) : null}
          {!preview.smsEnabled ? <p className="text-state-warning">SMS sending is switched off in settings.</p> : null}
          <p className="text-text-secondary">First message{preview.sampleTo ? ` (to ${preview.sampleTo})` : ""}:</p>
          <p className="whitespace-pre-wrap">{preview.sample}</p>
        </div>
      ) : null}
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
      {done ? <p className="text-sm text-state-success" role="status">{done}</p> : null}
    </section>
  );
}
