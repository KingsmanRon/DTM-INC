"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { NEXT_STATUSES, STATUS_LABEL, type ReferralStatus } from "@/lib/referrals/schema";
import { REFERRAL_FILE_ACCEPT, uploadReferralFile } from "@/lib/referrals/upload-client";

export type Candidate = {
  patient_id: string;
  file_number: string;
  first_names: string;
  surname: string;
  date_of_birth: string | null;
  reasons: string[];
};

export type ReferralDocument = {
  id: string;
  original_filename: string;
  mime_type: string;
  file_size: number;
  status: "quarantined" | "released" | "rejected";
  uploaded_via: "reception" | "referrer_intake";
  uploaded_at: string;
};

type Props = {
  id: string;
  reference: string;
  status: ReferralStatus;
  linkStatus: string;
  defaultPhone: string | null;
  candidates: Candidate[];
  suggestedId: string | null;
  documents: ReferralDocument[];
  locations: { slug: string; name: string }[];
  types: { slug: string; name: string; minutes: number }[];
  smsReady: boolean;
};

const REASON_LABEL: Record<string, string> = {
  identifier: "same ID number",
  name_and_date_of_birth: "same surname and date of birth",
  phone: "same cellphone",
};

async function send(url: string, method: string, body?: unknown): Promise<{ ok: boolean; message: string; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const issues = (json.issues as { message: string }[] | undefined)?.map((i) => i.message).join(" ");
  return { ok: res.ok, json, message: issues || String(json.message ?? "Something went wrong. Please try again.") };
}

export function ReferralWorkflow(p: Props) {
  return (
    <div className="space-y-4">
      <StatusPanel id={p.id} status={p.status} />
      {p.status !== "declined" && p.linkStatus !== "linked" ? (
        <LinkPanel id={p.id} reference={p.reference} linkStatus={p.linkStatus} candidates={p.candidates} suggestedId={p.suggestedId} />
      ) : null}
      {p.status === "accepted" ? (
        <BookPanel id={p.id} defaultPhone={p.defaultPhone} locations={p.locations} types={p.types} smsReady={p.smsReady} />
      ) : null}
      <DocumentsPanel id={p.id} documents={p.documents} canUpload={p.status !== "declined"} />
    </div>
  );
}

function StatusPanel({ id, status }: { id: string; status: ReferralStatus }) {
  const router = useRouter();
  const options = NEXT_STATUSES[status];
  const [to, setTo] = useState<ReferralStatus | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!options.length) return null;

  const needsNote = to === "declined" || to === "awaiting_information";
  const noteLabel =
    to === "declined" ? "Reason for declining" : to === "awaiting_information" ? "What information is needed" : "Note (optional)";

  return (
    <section className="card space-y-3" aria-labelledby="status-title">
      <h2 id="status-title" className="section-title">Review</h2>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Move the referral to">
        {options.map((s) => (
          <button key={s} type="button" aria-pressed={to === s}
            className={to === s ? "btn-primary text-sm" : "btn-secondary text-sm"}
            onClick={() => { setTo(s); setError(null); }}>
            {s === "declined" ? "Decline" : s === "accepted" ? "Accept" : STATUS_LABEL[s]}
          </button>
        ))}
      </div>
      {to ? (
        <div className="space-y-2">
          <label className="label" htmlFor="tr-note">{noteLabel}</label>
          <textarea id="tr-note" className="input min-h-20" maxLength={1000} value={note} required={needsNote}
            onChange={(e) => setNote(e.target.value)} />
          <button type="button" className={to === "declined" ? "btn-danger text-sm" : "btn-primary text-sm"}
            disabled={busy || (needsNote && note.trim().length < 3)}
            onClick={async () => {
              setBusy(true);
              setError(null);
              const r = await send(`/api/v1/referrals/${id}/transition`, "POST", { to, note: note.trim() || undefined });
              setBusy(false);
              if (!r.ok) return setError(r.message);
              setTo(null);
              setNote("");
              router.refresh();
            }}>
            {busy ? "Saving…" : `Confirm: ${STATUS_LABEL[to]}`}
          </button>
        </div>
      ) : null}
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </section>
  );
}

type SearchResult = { id: string; file_number: string; first_names: string; surname: string };

function LinkPanel({ id, reference, linkStatus, candidates, suggestedId }: {
  id: string; reference: string; linkStatus: string; candidates: Candidate[]; suggestedId: string | null;
}) {
  const router = useRouter();
  const [choice, setChoice] = useState<{ id: string; label: string } | null>(null);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const term = q.trim();
    abortRef.current?.abort();
    if (term.length < 3) { setResults([]); return; }
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: term, page: "1", pageSize: "8" });
        const res = await fetch(`/api/v1/patients/search?${params.toString()}`, { credentials: "same-origin", signal: controller.signal });
        const json = (await res.json()) as { data?: SearchResult[] };
        setResults(json.data ?? []);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) setResults([]);
      }
    }, 400);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [q]);

  async function act(body: unknown) {
    setBusy(true);
    setError(null);
    const r = await send(`/api/v1/referrals/${id}/link`, "POST", body);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setChoice(null);
    router.refresh();
  }

  return (
    <section className="card space-y-4" aria-labelledby="link-title">
      <div>
        <h2 id="link-title" className="section-title">Patient file</h2>
        <p className="text-sm text-text-secondary">
          Confirm the patient&rsquo;s existing file, or mark {reference} as waiting for onboarding. A new patient is
          onboarded in person{" "}
          <Link href="/patients/new" prefetch={false} className="text-accent-teal hover:underline">(new patient)</Link>, then linked here.
          Nothing is linked automatically.
        </p>
      </div>

      {candidates.length ? (
        <fieldset className="space-y-2">
          <legend className="label">Possible matches</legend>
          {candidates.map((c) => (
            <label key={c.patient_id} className="flex items-start gap-3 rounded border border-border-subtle p-3 text-sm cursor-pointer">
              <input type="radio" name="candidate" className="mt-1" checked={choice?.id === c.patient_id}
                onChange={() => setChoice({ id: c.patient_id, label: `${c.file_number} · ${c.surname}, ${c.first_names}` })} />
              <span>
                <span className="font-medium">{c.file_number} · {c.surname}, {c.first_names}</span>
                {c.date_of_birth ? <span className="text-text-secondary"> · born {c.date_of_birth}</span> : null}
                <span className="block text-xs text-text-secondary">
                  Matches on {c.reasons.map((r) => REASON_LABEL[r] ?? r).join(", ")}
                  {c.patient_id === suggestedId ? " · suggested on receipt" : ""}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="text-sm text-text-secondary">No existing file matches the ID number, surname and date of birth, or cellphone.</p>
      )}

      <div className="space-y-2">
        <label className="label" htmlFor="ln-search">Find another file</label>
        <input id="ln-search" className="input" placeholder="Name, file number or ID number" value={q} onChange={(e) => setQ(e.target.value)} />
        {results.length ? (
          <ul className="rounded border border-border-subtle divide-y divide-border-subtle text-sm">
            {results.map((r) => (
              <li key={r.id}>
                <button type="button" className="w-full text-left px-3 py-2 hover:bg-bg-primary"
                  onClick={() => setChoice({ id: r.id, label: `${r.file_number} · ${r.surname}, ${r.first_names}` })}>
                  {r.file_number} · {r.surname}, {r.first_names}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2 border-t border-border-subtle pt-4">
        <button type="button" className="btn-primary text-sm" disabled={!choice || busy}
          onClick={() => choice && act({ patientId: choice.id })}>
          {choice ? `Link to ${choice.label}` : "Choose a file to link"}
        </button>
        {linkStatus === "unlinked" ? (
          <button type="button" className="btn-secondary text-sm" disabled={busy} onClick={() => act({ awaitingOnboarding: true })}>
            New patient: awaiting onboarding
          </button>
        ) : null}
      </div>
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </section>
  );
}

function BookPanel({ id, defaultPhone, locations, types, smsReady }: {
  id: string; defaultPhone: string | null; locations: { slug: string; name: string }[];
  types: { slug: string; name: string; minutes: number }[]; smsReady: boolean;
}) {
  const router = useRouter();
  const [location, setLocation] = useState(locations[0]?.slug ?? "");
  const [type, setType] = useState(types[0]?.slug ?? "");
  const [when, setWhen] = useState("");
  const [phone, setPhone] = useState(defaultPhone ?? "");
  const [sms, setSms] = useState(smsReady);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  return (
    <section className="card space-y-4" aria-labelledby="book-title">
      <h2 id="book-title" className="section-title">Book the first appointment</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="bk-loc">Rooms</label>
          <select id="bk-loc" className="input" value={location} onChange={(e) => setLocation(e.target.value)}>
            {locations.map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="bk-type">Appointment</label>
          <select id="bk-type" className="input" value={type} onChange={(e) => setType(e.target.value)}>
            {types.map((t) => <option key={t.slug} value={t.slug}>{t.name} ({t.minutes} min)</option>)}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="bk-when">Date and time</label>
          <input id="bk-when" type="datetime-local" step={900} className="input" value={when} onChange={(e) => setWhen(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="bk-phone">Patient cellphone</label>
          <input id="bk-phone" type="tel" className="input" value={phone} maxLength={40} onChange={(e) => setPhone(e.target.value)} />
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm text-text-secondary">
        <input type="checkbox" className="check" checked={sms} disabled={!smsReady} onChange={(e) => setSms(e.target.checked)} />
        {smsReady ? "SMS the patient the date, rooms and a link to cancel or move" : "SMS not set up: phone the patient"}
      </label>
      <button type="button" className="btn-primary text-sm" disabled={busy || !when || !location || !type}
        onClick={async () => {
          setBusy(true);
          setError(null);
          const r = await send(`/api/v1/referrals/${id}/book`, "POST", {
            location, type, startsAt: `${when}:00+02:00`, phone: phone.trim() || undefined, sendSms: sms,
          });
          setBusy(false);
          if (!r.ok) return setError(r.message);
          setDone(`Booked ${String(r.json.reference)}.`);
          router.refresh();
        }}>
        {busy ? "Booking…" : "Book appointment"}
      </button>
      {done ? <p className="text-sm" role="status">{done}</p> : null}
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </section>
  );
}

function DocumentsPanel({ id, documents, canUpload }: { id: string; documents: ReferralDocument[]; canUpload: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function open(docId: string) {
    setError(null);
    const r = await send(`/api/v1/referrals/${id}/documents/${docId}`, "GET");
    if (!r.ok) return setError(r.message);
    window.open(String(r.json.url), "_blank", "noopener,noreferrer");
  }

  async function review(docId: string, decision: "release" | "reject") {
    setBusy(docId);
    setError(null);
    const r = await send(`/api/v1/referrals/${id}/documents/${docId}`, "POST", { decision });
    setBusy(null);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }

  async function attach(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length) return;
    setBusy("upload");
    setError(null);
    const problems: string[] = [];
    for (const f of files) {
      const r = await uploadReferralFile(f, { start: `/api/v1/referrals/${id}/documents`, finalize: `/api/v1/referrals/${id}/documents/finalize` });
      if (!r.ok) problems.push(r.message);
    }
    setBusy(null);
    if (problems.length) setError(problems.join(" "));
    router.refresh();
  }

  return (
    <section className="card space-y-3" aria-labelledby="docs-title">
      <h2 id="docs-title" className="section-title">Documents</h2>
      {documents.length === 0 ? <p className="text-sm text-text-secondary">No documents yet.</p> : (
        <ul className="divide-y divide-border-subtle text-sm">
          {documents.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 break-words">
                {d.original_filename}{" "}
                <span className="text-xs text-text-secondary">
                  {Math.max(1, Math.round(d.file_size / 1024))} KB · {d.uploaded_via === "referrer_intake" ? "from the referrer" : "added by reception"}
                </span>
                {d.status === "quarantined" ? (
                  <span className="ml-2 rounded bg-state-warning/20 px-2 py-0.5 text-xs text-state-warning">Not yet checked</span>
                ) : null}
              </span>
              <span className="flex gap-2">
                <button type="button" className="btn-secondary text-xs" onClick={() => open(d.id)}>
                  {d.status === "quarantined" ? "Download to check" : "Open"}
                </button>
                {d.status === "quarantined" ? (
                  <>
                    <button type="button" className="btn-primary text-xs" disabled={busy === d.id} onClick={() => review(d.id, "release")}>Release</button>
                    <button type="button" className="btn-danger text-xs" disabled={busy === d.id} onClick={() => review(d.id, "reject")}>Reject</button>
                  </>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canUpload ? (
        <div className="border-t border-border-subtle pt-3">
          <label className="label" htmlFor="doc-upload">Add a letter or result</label>
          <input id="doc-upload" type="file" multiple accept={REFERRAL_FILE_ACCEPT} onChange={attach} disabled={busy === "upload"} className="block text-sm" />
          <p className="mt-1 text-xs text-text-secondary">PDF or photos, up to 10 MB. Stored privately; opened through a 5-minute link.</p>
          {busy === "upload" ? <p className="text-sm text-text-secondary" aria-live="polite">Uploading…</p> : null}
        </div>
      ) : null}
      {error ? <p className="text-sm text-state-danger" role="alert">{error}</p> : null}
    </section>
  );
}
