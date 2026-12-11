"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { MEDICAL_AID_NOTICE } from "@/lib/notify/medical-aid";
import { PatientSelection, type Patient } from "./patient-selection";
import { fillTemplate, firstNameOf, smsLength, TEMPLATE_FIELDS } from "@/lib/notify/sms-text";

type Audience = "individual" | "selected_patients" | "appointments_on_date" | "appointments_in_closure" | "active_patients" | "registered_between" | "selected_numbers";
type Closure = { id: string; label: string };
type Excluded = Record<string, number>;
type Preview = {
  previewToken?: string;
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

const templates = {
  "Medical aid submission": MEDICAL_AID_NOTICE,
  "Custom message": "",
  "Appointment reminder": "Dr Mtshali's rooms: Hi {first_name}, your appointment is on {date} at {time}. Please bring your ID and medical aid card.",
  "Practice closure": "Dr Mtshali's rooms: The practice will be closed. Please call the rooms if you need to rearrange your visit.",
  "Practice reopening": "Dr Mtshali's rooms: The practice has reopened. Please call the rooms to arrange an appointment.",
  "Appointment rescheduling": "Dr Mtshali's rooms: Please call us to arrange a new time for your appointment.",
  "Contact the practice": "Dr Mtshali's rooms: Please contact the practice during office hours.",
  "General announcement": "Dr Mtshali's rooms: ",
};
type Template = keyof typeof templates;

const EXCLUSION_LABEL: Record<string, string> = {
  no_guardian: "no verified guardian contact",
  unavailable: "patient file unavailable",
  invalid: "not a valid number",
  not_mobile: "landline",
  unsupported_country: "country not supported",
  no_sms_rate: "country not enabled for SMS",
  duplicate: "duplicate number",
  opted_out: "asked not to receive SMS",
  preference_off: "turned this kind of SMS off",
  too_long: "message too long once filled in",
};

// The calendar month before today, as practice-local dates: a sensible first window.
// `tomorrow` is the composer's default appointment date.
function previousMonth(tomorrow: string): [string, string] {
  const [ty, tm, td] = tomorrow.split("-").map(Number) as [number, number, number];
  const today = new Date(Date.UTC(ty, tm - 1, td - 1));
  const y = today.getUTCFullYear(), m = today.getUTCMonth() + 1;
  const first = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const last = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
  return [first, last];
}

export function SmsComposer({
  defaultDate,
  routineAvailable,
  initialPatient,
  isDoctor,
  closures,
}: {
  routineAvailable: boolean;
  initialPatient: Patient | null;
  defaultDate: string;
  isDoctor: boolean;
  closures: Closure[];
}) {
  const router = useRouter();
  const [audience, setAudience] = useState<Audience>(initialPatient ? "individual" : "appointments_on_date");
  const [selected, setSelected] = useState<Patient[]>(initialPatient ? [initialPatient] : []);
  const [requestId, setRequestId] = useState("");
  const [date, setDate] = useState(defaultDate);
  const [closureId, setClosureId] = useState(closures[0]?.id ?? "");
  const [numbers, setNumbers] = useState("");
  const [registeredFrom, setRegisteredFrom] = useState(() => previousMonth(defaultDate)[0]);
  const [registeredTo, setRegisteredTo] = useState(() => previousMonth(defaultDate)[1]);
  const [template, setTemplate] = useState<Template>(initialPatient ? "Medical aid submission" : "Appointment reminder");
  const [message, setMessage] = useState(templates[template]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<"preview" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const routine = audience === "individual" && template === "Medical aid submission";
  const appointment = audience === "appointments_on_date" || audience === "appointments_in_closure";
  const selection = audience === "individual" || audience === "selected_patients";
  const fields: readonly string[] = appointment ? TEMPLATE_FIELDS : audience === "selected_numbers" ? [] : ["first_name"];
  const unsupported = Array.from(message.matchAll(/\{([^{}]+)\}/g), match => match[1]!).filter(key => !fields.includes(key));
  const firstSelected = selection ? selected[0] : undefined;
  const checkedRecipient = preview !== null && preview.recipients > 0;
  const draftText = firstSelected && !unsupported.length
    ? fillTemplate(message, { first_name: firstNameOf(firstSelected.first_names) })
    : message;
  const previewText = checkedRecipient ? preview.sample : draftText;
  const length = /\{[^{}]+\}/.test(previewText) && !checkedRecipient ? null : smsLength(previewText);
  let previewHint = "";
  if (checkedRecipient) {
    previewHint = `First eligible recipient${preview.sampleTo ? ` · ${preview.sampleTo}` : ""}`;
  } else if (preview) {
    previewHint = "No eligible recipients for this draft.";
  } else if (firstSelected) {
    previewHint = audience === "individual" ? "Preview for the selected patient." : "Preview for the first selected patient.";
  } else if (selection) {
    previewHint = "Select a patient to preview their message.";
  } else if (!length) {
    previewHint = "Check recipients to preview the personalised message.";
  }
  const templateBody = (name: Template, timed: boolean) => name === "Appointment reminder" && !timed
    ? "Dr Mtshali's rooms: Please remember your appointment. Bring your ID and medical aid card."
    : templates[name];
  const audiences: [Audience, string][] = [
    ["individual", "Individual patient"],
    ["selected_patients", "Selected registered patients"],
    ["appointments_on_date", "Patients booked on a date"],
    ["appointments_in_closure", "Patients booked during a closure"],
    ["active_patients", "All active patients with a cellphone number"],
    ["registered_between", "Patients registered between two dates"],
    ...(isDoctor ? ([["selected_numbers", "Custom cellphone numbers (up to 50)"]] as [Audience, string][]) : []),
  ];

  function change<T>(setter: (v: T) => void) {
    return (v: T) => {
      setter(v);
      setPreview(null);
      setError(null);
      setDone(null);
    };
  }

  async function call(dryRun: boolean) {
    if ((selection && !selected.length) || unsupported.length || busy || (!dryRun && !preview)) return;
    if (!dryRun && !window.confirm(routine ? "Confirm that the documents have already been sent to the medical aid scheme and queue this SMS for the selected patient?" : `Submit this campaign for doctor approval? The preview includes ${preview?.recipients} recipients. No messages are sent at this step.`)) return;
    setPreview(null);
    setBusy(dryRun ? "preview" : "create");
    setError(null);
    setDone(null);
    try {
      const key = dryRun ? crypto.randomUUID() : requestId;
      if (dryRun) setRequestId(key);
      const res = await fetch(routine ? "/api/v1/messages/medical-aid" : "/api/v1/messages/campaigns", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(routine ? { patientId: selected[0]?.id, dryRun, requestId: key,
          ...(!dryRun && { confirmedSubmission: true, previewToken: preview?.previewToken }) } : {
          audience: selection ? "registered_patients" : audience,
          patientIds: selection ? selected.map(p => p.id) : undefined,
          date: audience === "appointments_on_date" ? date : undefined,
          closureId: audience === "appointments_in_closure" ? closureId : undefined,
          numbers: audience === "selected_numbers" ? numbers : undefined,
          registeredFrom: audience === "registered_between" ? registeredFrom : undefined,
          registeredTo: audience === "registered_between" ? registeredTo : undefined,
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
        setError(json.issues?.[0]?.message ?? json.message ?? "The request could not be completed. Please try again.");
        return;
      }
      setPreview(json as unknown as Preview);
      if (!dryRun) {
        setDone(
          routine ? `Medical aid notice recorded. Status: ${json.status}. See Message history for delivery updates.` : `Saved as ${json.campaign?.reference}. Nothing is sent until the doctor approves it in Campaign approvals.`
        );
        setPreview(null);
        router.refresh();
      }
    } catch {
      setError(dryRun ? "Could not check recipients. Try again." : "Could not confirm submission. Check Campaigns before trying again.");
    } finally {
      setBusy(null);
    }
  }

  const excludedEntries = preview ? Object.entries(preview.excluded).filter(([, n]) => n > 0) : [];
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start">
    <section className="card min-w-0 !p-4 sm:!p-6 space-y-4" aria-labelledby="composer-title">
      <h2 id="composer-title" className="section-title">Compose a message</h2>
      <fieldset disabled={busy !== null} className="space-y-4">
      <legend className="sr-only">Message details</legend>
      <div><label className="label" htmlFor="sms-audience">Recipients</label>
        <select className="input" id="sms-audience" value={audience} onChange={e => {
          const next = e.target.value as Audience;
          const fresh = message === templateBody(template, appointment);
          change(setAudience)(next);
          setSelected([]);
          if (fresh) {
            const nextTemplate = next === "appointments_in_closure" ? "Practice closure" : next === "appointments_on_date" ? "Appointment reminder" : "Custom message";
            setTemplate(nextTemplate);
            setMessage(templateBody(nextTemplate, next === "appointments_on_date" || next === "appointments_in_closure"));
          }
        }}>{audiences.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      </div>
      {selection && <PatientSelection key={audience} multiple={audience === "selected_patients"} selected={selected} setSelected={change(setSelected)} />}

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
      {audience === "registered_between" ? (
        <div className="flex flex-wrap gap-4">
          <div>
            <label className="label" htmlFor="sms-registered-from">Registered from</label>
            <input id="sms-registered-from" type="date" className="input !w-auto" value={registeredFrom}
              onChange={(e) => change(setRegisteredFrom)(e.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor="sms-registered-to">Registered to (inclusive)</label>
            <input id="sms-registered-to" type="date" className="input !w-auto" value={registeredTo}
              onChange={(e) => change(setRegisteredTo)(e.target.value)} />
          </div>
          <p className="text-xs text-text-secondary basis-full">
            Active patients whose file was created in DTM on these dates. Check recipients to see how many before submitting.
          </p>
        </div>
      ) : null}
      {audience === "active_patients" || audience === "registered_between" ? (
        <p className="text-xs text-state-warning">
          Use this for practice information patients expect (closures, a change of rooms). Promotions need each
          patient&rsquo;s opt-in under POPIA section 69. Patients who turned announcements off are left out.
        </p>
      ) : null}

      <div><label className="label" htmlFor="sms-template">Message type</label>
        <select id="sms-template" value={template} className="input" onChange={e => {
          const next = e.target.value as Template;
          if (message.trim() && message !== templateBody(template, appointment) && !window.confirm("Replace your edited message with this template?")) return;
          setTemplate(next); change(setMessage)(templateBody(next, appointment));
        }}>{Object.keys(templates).filter(name => name !== "Medical aid submission" || audience === "individual").map(name => <option key={name}>{name}</option>)}</select></div>
      <div>
        <label className="label" htmlFor="sms-message">Message</label>
        <textarea id="sms-message" className="input" rows={5} maxLength={918} readOnly={routine} value={message}
          onChange={(e) => change(setMessage)(e.target.value)} aria-describedby="sms-message-help" />
        <p id="sms-message-help" className="text-xs text-text-secondary mt-1">
          {routine ? "This notice uses the exact wording authorised by the doctor." : fields.length ? "Available fields: " + fields.map(f => `{${f}}`).join(", ") + "." : "Use plain text for custom numbers."} Leave out clinical details.
        </p>
        {unsupported.length > 0 && <p role="alert" className="text-state-warning text-sm">Remove unsupported fields: {unsupported.join(", ")}.</p>}
      </div>
      </fieldset>
      {routine && !routineAvailable && <p role="status">This notice needs standing doctor approval and an available SMS service.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={busy !== null || (selection && selected.length === 0) || (routine && !routineAvailable) || !message.trim() || unsupported.length > 0 || (audience === "appointments_in_closure" && !closureId) || (audience === "selected_numbers" && !numbers.trim()) || (audience === "appointments_on_date" && !date) || (audience === "registered_between" && (!registeredFrom || !registeredTo || registeredFrom > registeredTo))} onClick={() => call(true)}>
          {busy === "preview" ? "Checking…" : "Check recipients"}
        </button>
        {preview && preview.recipients > 0 && !preview.overRecipientLimit && <button type="button" className="btn-primary" disabled={busy !== null} onClick={() => call(false)}>
          {busy === "create" ? "Submitting…" : routine ? "Confirm submission and queue SMS" : "Submit for doctor approval"}
        </button>}
      </div>
      {error && <p role="alert" className="text-sm text-state-danger">{error}</p>}
      {done && <p role="status" className="text-sm text-state-success">{done}</p>}
    </section>
    <aside className="card min-w-0 space-y-4 !p-4 sm:!p-6" aria-label="SMS preview">
      <h2 className="section-title">SMS preview</h2>
      {previewHint && <p className="text-xs text-text-secondary">{previewHint}</p>}
      <p className="rounded-lg border-l-2 border-accent-teal bg-bg-primary p-4 whitespace-pre-wrap break-words">{previewText || "Your message will appear here."}</p>
      {length && <p className="text-sm text-text-secondary">{length.parts} SMS {length.parts === 1 ? "part" : "parts"} for this message · {length.encoding}</p>}
      {busy === "create" && <p role="status" className="text-sm">{routine ? "Queueing the notice…" : "Submitting for approval…"}</p>}
      {preview ? (
        <div className="rounded-lg border border-border-subtle bg-bg-primary p-3 text-sm space-y-2" role="status">
          <p>
            <strong>{preview.recipients}</strong> of {preview.considered} eligible · {preview.segments} SMS parts
            {isDoctor && <> · about <strong>{preview.estimatedCredits}</strong> credits</>}
          </p>
          {excludedEntries.length ? (
            <ul className="text-text-secondary list-disc pl-5">
              {excludedEntries.map(([k, n]) => (
                <li key={k}>{n} left out: {EXCLUSION_LABEL[k] ?? k}</li>
              ))}
            </ul>
          ) : null}
          {preview.overRecipientLimit ? <p className="text-state-danger">Too many recipients for one campaign. Narrow the list.</p> : null}
          {isDoctor && preview.overCreditLimit ? (
            <p className="text-state-warning">This is over the per-campaign or daily credit limit: the doctor cannot approve it without raising the limit in Settings. Approval also checks what is left of the chosen day and month.</p>
          ) : null}
          {!preview.smsEnabled ? <p className="text-state-warning">SMS sending is switched off in settings.</p> : null}
        </div>
      ) : null}
    </aside>
    </div>
  );
}
