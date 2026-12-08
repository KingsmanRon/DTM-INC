"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

function text(f: FormData, name: string): string | undefined {
  const v = String(f.get(name) ?? "").trim();
  return v ? v : undefined;
}

export function NewReferralForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const res = await fetch("/api/v1/referrals", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: text(f, "source"),
        fields: {
          patient_given_name: text(f, "given"),
          patient_family_name: text(f, "family"),
          patient_date_of_birth: text(f, "dob"),
          patient_identifier: text(f, "identifier"),
          patient_phone: text(f, "phone"),
          patient_email: text(f, "email"),
          referrer_type: text(f, "referrerType"),
          referrer_name: text(f, "referrerName"),
          referrer_practice: text(f, "referrerPractice"),
          referrer_phone: text(f, "referrerPhone"),
          referrer_email: text(f, "referrerEmail"),
          requested_service: text(f, "service"),
          urgency: text(f, "urgency"),
          reason: text(f, "reason"),
          referral_date: text(f, "referralDate"),
        },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string; issues?: { message: string }[] };
    setBusy(false);
    if (!res.ok || !json.id) {
      setError(json.issues?.map((i) => i.message).join(" ") || json.message || "The referral could not be saved.");
      return;
    }
    router.push(`/referrals/${json.id}`);
  }

  return (
    <form className="card space-y-5" onSubmit={submit}>
      <div className="sm:w-64">
        <label className="label" htmlFor="nr-source">Received</label>
        <select id="nr-source" name="source" className="input" defaultValue="reception_phone" required>
          <option value="reception_phone">By phone</option>
          <option value="reception_email">By email</option>
          <option value="reception_in_person">Handed in</option>
        </select>
      </div>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="section-title mb-2">Patient</legend>
        <Field id="nr-given" name="given" label="First names" required max={200} />
        <Field id="nr-family" name="family" label="Surname" required max={200} />
        <Field id="nr-dob" name="dob" label="Date of birth" type="date" />
        <Field id="nr-id" name="identifier" label="ID or passport number" max={100} />
        <Field id="nr-phone" name="phone" label="Cellphone" type="tel" max={40} />
        <Field id="nr-email" name="email" label="Email" type="email" max={254} />
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="section-title mb-2">Referred by</legend>
        <div>
          <label className="label" htmlFor="nr-rtype">Type</label>
          <select id="nr-rtype" name="referrerType" className="input" defaultValue="gp">
            <option value="gp">GP</option>
            <option value="specialist">Specialist</option>
            <option value="self">Self-referral</option>
            <option value="other">Other</option>
          </select>
        </div>
        <Field id="nr-rname" name="referrerName" label="Name" required max={200} />
        <Field id="nr-rpractice" name="referrerPractice" label="Practice" max={200} />
        <Field id="nr-rphone" name="referrerPhone" label="Phone" type="tel" max={40} />
        <Field id="nr-remail" name="referrerEmail" label="Email" type="email" max={254} />
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="section-title mb-2">Referral</legend>
        <Field id="nr-service" name="service" label="Requested service" max={120} />
        <div>
          <label className="label" htmlFor="nr-urgency">Urgency</label>
          <select id="nr-urgency" name="urgency" className="input" defaultValue="routine">
            <option value="routine">Routine</option>
            <option value="soon">Soon</option>
            <option value="urgent">Urgent</option>
          </select>
        </div>
        <Field id="nr-date" name="referralDate" label="Referral date" type="date" />
        <div className="sm:col-span-2">
          <label className="label" htmlFor="nr-reason">Reason for referral</label>
          <textarea id="nr-reason" name="reason" className="input min-h-28" maxLength={4000} />
        </div>
      </fieldset>

      {error ? <p className="rounded-md bg-state-danger/10 px-3 py-2 text-sm text-state-danger" role="alert">{error}</p> : null}
      <button type="submit" className="btn-primary" disabled={busy} aria-busy={busy}>{busy ? "Saving…" : "Save referral"}</button>
    </form>
  );
}

function Field(p: { id: string; name: string; label: string; type?: string; required?: boolean; max?: number }) {
  return (
    <div>
      <label className="label" htmlFor={p.id}>{p.label}</label>
      <input id={p.id} name={p.name} type={p.type ?? "text"} className="input" required={p.required} maxLength={p.max}
        autoComplete="off" min={p.type === "date" ? "1900-01-01" : undefined} />
    </div>
  );
}
