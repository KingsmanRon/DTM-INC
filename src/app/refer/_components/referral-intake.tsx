"use client";

import { useEffect, useState } from "react";
import { REFERRAL_FILE_ACCEPT, uploadReferralFile } from "@/lib/referrals/upload-client";

type Invitation = { referrerName: string; referrerPractice: string | null; expiresAt: string; usesLeft: number };

type View =
  | { state: "loading" }
  | { state: "unusable"; message: string }
  | { state: "form"; invitation: Invitation }
  | { state: "done"; reference: string; referralId: string };

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  return { ok: res.ok, status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const UNUSABLE = "This referral link has expired, been used or been withdrawn. Please ask the rooms for a new one.";
const dateFmt = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium" });

function text(form: FormData, name: string): string {
  return String(form.get(name) ?? "").trim();
}

export function ReferralIntake() {
  const [token, setToken] = useState<string | null>(null);
  const [view, setView] = useState<View>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = window.location.hash.slice(1);
    // Keep the token out of the address bar once read (history, screenshots).
    if (t) window.history.replaceState(null, "", window.location.pathname);
    if (!/^[A-Za-z0-9_-]{43}$/.test(t)) {
      setView({ state: "unusable", message: UNUSABLE });
      return;
    }
    setToken(t);
    post("/api/v1/public/referrals/invitation", { token: t }).then(({ ok, json }) => {
      if (ok) setView({ state: "form", invitation: json as unknown as Invitation });
      else setView({ state: "unusable", message: String(json.message ?? UNUSABLE) });
    }).catch(() => setView({ state: "unusable", message: "The page could not reach the rooms. Please try again." }));
  }, []);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!token) return;
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const fields = {
      patient_given_name: text(f, "given"),
      patient_family_name: text(f, "family"),
      patient_date_of_birth: text(f, "dob") || undefined,
      patient_identifier: text(f, "identifier") || undefined,
      patient_phone: text(f, "phone") || undefined,
      patient_email: text(f, "email") || undefined,
      requested_service: text(f, "service") || undefined,
      urgency: text(f, "urgency") || "routine",
      reason: text(f, "reason") || undefined,
      referral_date: text(f, "referralDate") || undefined,
    };
    const { ok, json } = await post("/api/v1/public/referrals/submit", { token, fields });
    setBusy(false);
    if (!ok) {
      const issues = (json.issues as { message: string }[] | undefined)?.map((i) => i.message).join(" ");
      setError(issues || String(json.message ?? "The referral could not be sent. Please try again."));
      return;
    }
    setView({ state: "done", reference: String(json.reference), referralId: String(json.referralId) });
  }

  if (view.state === "loading") {
    return <div className="card text-sm text-text-secondary" aria-busy="true">Checking your referral link…</div>;
  }
  if (view.state === "unusable") {
    return (
      <div className="card space-y-2">
        <h1 className="text-xl font-semibold">Referral link not available</h1>
        <p className="text-sm text-text-secondary">{view.message}</p>
      </div>
    );
  }
  if (view.state === "done") {
    return <Submitted token={token!} reference={view.reference} referralId={view.referralId} />;
  }

  const inv = view.invitation;
  return (
    <form className="card space-y-5" onSubmit={submit} noValidate={false}>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold">Refer a patient</h1>
        <p className="text-sm text-text-secondary">
          Link issued to {inv.referrerName}
          {inv.referrerPractice ? `, ${inv.referrerPractice}` : ""}. Valid until {dateFmt.format(new Date(inv.expiresAt))}
          {inv.usesLeft > 1 ? ` for ${inv.usesLeft} more referrals` : ""}.
        </p>
      </div>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="section-title mb-2">Patient</legend>
        <div>
          <label className="label" htmlFor="rf-given">First names</label>
          <input id="rf-given" name="given" className="input" required maxLength={200} autoComplete="off" />
        </div>
        <div>
          <label className="label" htmlFor="rf-family">Surname</label>
          <input id="rf-family" name="family" className="input" required maxLength={200} autoComplete="off" />
        </div>
        <div>
          <label className="label" htmlFor="rf-dob">Date of birth</label>
          <input id="rf-dob" name="dob" type="date" className="input" min="1900-01-01" />
        </div>
        <div>
          <label className="label" htmlFor="rf-id">ID or passport number</label>
          <input id="rf-id" name="identifier" className="input" maxLength={100} autoComplete="off" />
        </div>
        <div>
          <label className="label" htmlFor="rf-phone">Patient cellphone</label>
          <input id="rf-phone" name="phone" type="tel" inputMode="tel" className="input" maxLength={40} autoComplete="off" />
          <p className="mt-1 text-xs text-text-secondary">Used by the rooms to book the first appointment.</p>
        </div>
        <div>
          <label className="label" htmlFor="rf-email">Patient email (optional)</label>
          <input id="rf-email" name="email" type="email" className="input" maxLength={254} autoComplete="off" />
        </div>
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="section-title mb-2">Referral</legend>
        <div>
          <label className="label" htmlFor="rf-service">Requested service</label>
          <input id="rf-service" name="service" className="input" maxLength={120} placeholder="e.g. Specialist consultation" />
        </div>
        <div>
          <label className="label" htmlFor="rf-urgency">Urgency</label>
          <select id="rf-urgency" name="urgency" className="input" defaultValue="routine">
            <option value="routine">Routine</option>
            <option value="soon">Soon</option>
            <option value="urgent">Urgent</option>
          </select>
        </div>
        <div>
          <label className="label" htmlFor="rf-date">Referral date</label>
          <input id="rf-date" name="referralDate" type="date" className="input" min="1900-01-01" />
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor="rf-reason">Reason for referral</label>
          <textarea id="rf-reason" name="reason" className="input min-h-32" maxLength={4000} />
        </div>
      </fieldset>

      <p className="text-xs text-text-secondary">
        Urgent clinical matters: please also phone the rooms. You can attach the referral letter on the next step.
      </p>
      {error ? <p className="rounded-md bg-state-danger/10 px-3 py-2 text-sm text-state-danger" role="alert">{error}</p> : null}
      <button type="submit" className="btn-primary" disabled={busy} aria-busy={busy}>
        {busy ? "Sending…" : "Send referral"}
      </button>
    </form>
  );
}

function Submitted({ token, reference, referralId }: { token: string; reference: string; referralId: string }) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function attach(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length) return;
    setBusy(true);
    setError(null);
    const problems: string[] = [];
    for (const file of files) {
      const r = await uploadReferralFile(
        file,
        { start: "/api/v1/public/referrals/documents", finalize: "/api/v1/public/referrals/documents/finalize" },
        { token, referralId }
      );
      if (r.ok) setSent((s) => [...s, file.name]);
      else problems.push(r.message);
    }
    setBusy(false);
    if (problems.length) setError(problems.join(" "));
  }

  return (
    <div className="card space-y-4">
      <div className="space-y-1" role="status">
        <h1 className="text-xl font-semibold">Referral received</h1>
        <p className="text-sm text-text-secondary">
          Reference <span className="font-mono">{reference}</span>. The rooms will contact the patient to book.
        </p>
      </div>
      <div className="space-y-2 border-t border-border-subtle pt-4">
        <label className="label" htmlFor="rf-files">Attach the referral letter or results (optional)</label>
        <p className="text-xs text-text-secondary">PDF or photos, up to 10 MB each. Attach within two hours of sending.</p>
        <input id="rf-files" type="file" multiple accept={REFERRAL_FILE_ACCEPT} onChange={attach} disabled={busy} className="block text-sm" />
        {busy ? <p className="text-sm text-text-secondary" aria-live="polite">Uploading…</p> : null}
        {sent.length ? (
          <ul className="text-sm" aria-live="polite">
            {sent.map((n, i) => <li key={`${n}-${i}`}>✓ {n}</li>)}
          </ul>
        ) : null}
        {error ? <p className="rounded-md bg-state-danger/10 px-3 py-2 text-sm text-state-danger" role="alert">{error}</p> : null}
      </div>
    </div>
  );
}
