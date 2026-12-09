"use client";

// Staff controls on the patient profile for SMS/e-mail preferences (birthday
// SMS is opt-in) and, for a minor, the verified parent or legal guardian who
// may receive the birthday SMS. Nothing here sends a message.
import { useEffect, useState } from "react";
import type { CommunicationPreferences } from "@/lib/validation/communications";
import type { GuardianView, PatientCommunications } from "@/lib/patients/communications";

const PREFERENCE_LABELS: Array<[keyof CommunicationPreferences, string, string]> = [
  ["sms_appointments", "Appointment SMS", "Confirmations, reminders and changes to booked appointments."],
  ["sms_announcements", "Practice announcements by SMS", "Closures and other notices sent to many patients."],
  ["sms_birthday", "Birthday SMS", "Only if the patient (or, for a minor, the guardian) asked for it."],
  ["email_appointments", "Appointment e-mails", "Sent to the e-mail address on file."],
];

const RELATIONSHIP_LABELS: Record<GuardianView["relationship"], string> = {
  parent: "Parent",
  legal_guardian: "Legal guardian",
};
const METHOD_LABELS: Record<GuardianView["verification_method"], string> = {
  identity_document_and_birth_certificate: "Identity document and the child's birth certificate",
  identity_document_and_court_order: "Identity document and a court order",
};

type ApiError = { message?: string; issues?: Array<{ path: PropertyKey[]; message: string }> };

async function send(url: string, method: string, body?: unknown): Promise<{ ok: boolean; body: unknown }> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: res.ok, body: await res.json().catch(() => null) };
}

function errorText(body: unknown, fallback: string): string {
  const b = body as ApiError | null;
  return b?.issues?.[0]?.message ?? b?.message ?? fallback;
}

export function CommunicationsCard({ patientId }: { patientId: string }) {
  const base = `/api/v1/patients/${patientId}/communications`;
  const [data, setData] = useState<PatientCommunications | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    send(base, "GET").then((r) => {
      if (!live) return;
      if (r.ok) setData(r.body as PatientCommunications);
      else setLoadError(errorText(r.body, "Could not load communication settings."));
    });
    return () => { live = false; };
  }, [base]);

  return (
    <section
      aria-labelledby="communications-heading"
      className="card border border-border-subtle/60 bg-white/[0.01] shadow-[0_10px_35px_rgba(0,0,0,0.25)]"
    >
      <h3 id="communications-heading" className="mb-4 text-base font-semibold text-white">Communications</h3>
      {loadError ? <p role="alert" className="text-state-danger text-sm">{loadError}</p> : null}
      {!data && !loadError ? <p className="text-sm text-text-secondary">Loading…</p> : null}
      {data ? (
        <div className="space-y-6 text-sm">
          <PracticeNotice practice={data.practice} />
          <PreferencesForm base={base} initial={data.preferences} />
          {data.is_minor ? (
            <GuardianPanel
              base={`${base}/guardian`}
              initial={data.guardian}
              minorPolicy={data.practice.birthday_minor_policy}
              onChange={(guardian) => setData({ ...data, guardian })}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function PracticeNotice({ practice }: { practice: PatientCommunications["practice"] }) {
  if (practice.sms_enabled && practice.birthday_enabled) return null;
  return (
    <p className="rounded-md border border-border-subtle/60 bg-white/[0.02] px-3 py-2 text-xs text-text-secondary">
      {!practice.sms_enabled
        ? "SMS sending is switched off for the practice. These choices are kept and apply once it is switched on."
        : "Birthday SMS are switched off for the practice. A patient's birthday choice applies only once a doctor switches them on in Messages settings."}
    </p>
  );
}

function PreferencesForm({ base, initial }: { base: string; initial: CommunicationPreferences }) {
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const dirty = (Object.keys(form) as Array<keyof CommunicationPreferences>).some((k) => form[k] !== saved[k]);

  async function save() {
    setBusy(true);
    setStatus(null);
    try {
      const r = await send(base, "PUT", form);
      if (!r.ok) {
        setStatus({ kind: "error", text: errorText(r.body, "Could not save the preferences.") });
        return;
      }
      setSaved(form);
      setStatus({ kind: "ok", text: "Preferences saved." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="space-y-3" disabled={busy}>
      <legend className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-secondary">Patient preferences</legend>
      {PREFERENCE_LABELS.map(([key, label, hint]) => (
        <label key={key} className="flex items-start gap-3">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4"
            checked={form[key]}
            onChange={(e) => { setForm({ ...form, [key]: e.target.checked }); setStatus(null); }}
          />
          <span>
            <span className="block text-white">{label}</span>
            <span className="block text-xs text-text-secondary">{hint}</span>
          </span>
        </label>
      ))}
      <div className="flex items-center gap-3">
        <button type="button" className="btn-primary" onClick={save} disabled={busy || !dirty}>
          {busy ? "Saving…" : "Save preferences"}
        </button>
        {status ? (
          <p role={status.kind === "error" ? "alert" : "status"} className={status.kind === "error" ? "text-state-danger text-xs" : "text-xs text-text-secondary"}>
            {status.text}
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}

function GuardianPanel({
  base,
  initial,
  minorPolicy,
  onChange,
}: {
  base: string;
  initial: GuardianView | null;
  minorPolicy: "guardian" | "skip";
  onChange: (g: GuardianView | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    full_name: "",
    phone: "",
    relationship: "",
    verification_method: "",
    documents_checked: false,
  });
  const complete =
    form.full_name.trim().length >= 2 && form.phone.trim() && form.relationship && form.verification_method && form.documents_checked;

  async function record() {
    setBusy(true);
    setError(null);
    try {
      const r = await send(base, "PUT", form);
      if (!r.ok) {
        setError(errorText(r.body, "Could not record the guardian."));
        return;
      }
      onChange((r.body as { guardian: GuardianView }).guardian);
      setOpen(false);
      setForm({ full_name: "", phone: "", relationship: "", verification_method: "", documents_checked: false });
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    setError(null);
    try {
      const r = await send(base, "DELETE");
      if (!r.ok) {
        setError(errorText(r.body, "Could not revoke the guardian."));
        return;
      }
      onChange(null);
      setConfirmRevoke(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-border-subtle/50 pt-4">
      <h4 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-secondary">Guardian for birthday SMS (minor)</h4>
      <p className="text-xs text-text-secondary">
        The number on a minor&rsquo;s file may belong to the child or someone else, so birthday SMS go only to a parent or
        legal guardian whose identity and relationship staff have checked.
        {minorPolicy === "skip" ? " The practice currently skips birthday SMS for all minors." : ""}
      </p>

      {initial ? (
        <dl className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <Item k="Name" v={initial.full_name} />
          <Item k="Mobile" v={initial.phone_display} />
          <Item k="Relationship" v={RELATIONSHIP_LABELS[initial.relationship]} />
          <Item k="Checked" v={`${METHOD_LABELS[initial.verification_method]}, ${new Date(initial.verified_at).toLocaleDateString("en-ZA")}`} />
        </dl>
      ) : (
        <p className="text-white">No verified guardian recorded. This patient will not receive a birthday SMS.</p>
      )}

      {error ? <p role="alert" className="text-state-danger text-xs">{error}</p> : null}

      {initial && !open ? (
        confirmRevoke ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-secondary">Revoke this guardian? Birthday SMS stop until a new guardian is recorded.</span>
            <button type="button" className="btn-primary" onClick={revoke} disabled={busy}>{busy ? "Revoking…" : "Revoke guardian"}</button>
            <button type="button" className="btn-secondary" onClick={() => setConfirmRevoke(false)} disabled={busy}>Keep</button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>Replace guardian…</button>
            <button type="button" className="btn-secondary" onClick={() => setConfirmRevoke(true)}>Revoke guardian…</button>
          </div>
        )
      ) : null}

      {!initial && !open ? (
        <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>Record verified guardian…</button>
      ) : null}

      {open ? (
        <fieldset className="space-y-3" disabled={busy}>
          <legend className="sr-only">Record verified guardian</legend>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-text-secondary">Guardian&rsquo;s full name</span>
              <input className="input" autoComplete="off" value={form.full_name} maxLength={120}
                onChange={(e) => setForm({ ...form, full_name: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-text-secondary">Guardian&rsquo;s mobile number</span>
              <input className="input" inputMode="tel" autoComplete="off" placeholder="082 123 4567" value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-text-secondary">Relationship to the patient</span>
              <select className="input" value={form.relationship} onChange={(e) => setForm({ ...form, relationship: e.target.value })}>
                <option value="">Select…</option>
                {Object.entries(RELATIONSHIP_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-text-secondary">Documents checked</span>
              <select className="input" value={form.verification_method} onChange={(e) => setForm({ ...form, verification_method: e.target.value })}>
                <option value="">Select…</option>
                {Object.entries(METHOD_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          </div>
          <label className="flex items-start gap-3">
            <input type="checkbox" className="mt-1 h-4 w-4" checked={form.documents_checked}
              onChange={(e) => setForm({ ...form, documents_checked: e.target.checked })} />
            <span className="text-xs text-text-secondary">
              I saw the original documents and they show this person is the patient&rsquo;s parent or legal guardian. Do not
              upload or keep copies; only the type of check is recorded, with your name, in the audit log.
            </span>
          </label>
          <div className="flex gap-2">
            <button type="button" className="btn-primary" onClick={record} disabled={busy || !complete}>
              {busy ? "Saving…" : "Record guardian"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => { setOpen(false); setError(null); }}>Cancel</button>
          </div>
        </fieldset>
      ) : null}
    </div>
  );
}

function Item({ k, v }: { k: string; v: string }) {
  return (
    <div className="rounded-md border border-border-subtle/50 bg-white/[0.015] px-3 py-2">
      <dt className="mb-1 text-xs uppercase tracking-wide text-text-secondary">{k}</dt>
      <dd className="text-sm text-white">{v}</dd>
    </div>
  );
}
