"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function IssueInvitation() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ url: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const v = (n: string) => String(f.get(n) ?? "").trim() || undefined;
    setBusy(true);
    setError(null);
    setCopied(false);
    const res = await fetch("/api/v1/referrals/invitations", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        referrerName: v("name"),
        referrerPractice: v("practice"),
        referrerType: v("type"),
        referrerEmail: v("email"),
        referrerPhone: v("phone"),
        maxUses: Number(f.get("uses") ?? 1),
        validDays: Number(f.get("days") ?? 14),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { url?: string; expiresAt?: string; message?: string; issues?: { message: string }[] };
    setBusy(false);
    if (!res.ok || !json.url) {
      setError(json.issues?.map((i) => i.message).join(" ") || json.message || "The link could not be issued.");
      return;
    }
    setIssued({ url: json.url, expiresAt: json.expiresAt ?? "" });
    e.currentTarget.reset();
    router.refresh();
  }

  return (
    <section className="card space-y-4" aria-labelledby="issue-title">
      <h2 id="issue-title" className="section-title">Issue a link</h2>
      {issued ? (
        <div className="rounded-md border border-border-subtle p-3 space-y-2" role="status">
          <p className="text-sm">Copy this link now and send it to the practice. It is not shown again.</p>
          <input readOnly className="input font-mono text-xs" value={issued.url} aria-label="Referrer link" onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="btn-secondary text-sm"
            onClick={async () => { await navigator.clipboard.writeText(issued.url); setCopied(true); }}>
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      ) : null}
      <form className="grid gap-4 sm:grid-cols-2" onSubmit={submit}>
        <div>
          <label className="label" htmlFor="iv-name">Referrer name</label>
          <input id="iv-name" name="name" className="input" required minLength={2} maxLength={200} />
        </div>
        <div>
          <label className="label" htmlFor="iv-practice">Practice</label>
          <input id="iv-practice" name="practice" className="input" maxLength={200} />
        </div>
        <div>
          <label className="label" htmlFor="iv-type">Type</label>
          <select id="iv-type" name="type" className="input" defaultValue="gp">
            <option value="gp">GP</option>
            <option value="specialist">Specialist</option>
            <option value="other">Other</option>
          </select>
        </div>
        <div>
          <label className="label" htmlFor="iv-email">Email</label>
          <input id="iv-email" name="email" type="email" className="input" maxLength={254} />
        </div>
        <div>
          <label className="label" htmlFor="iv-uses">Number of referrals</label>
          <input id="iv-uses" name="uses" type="number" className="input" min={1} max={50} defaultValue={1} />
        </div>
        <div>
          <label className="label" htmlFor="iv-days">Valid for (days)</label>
          <input id="iv-days" name="days" type="number" className="input" min={1} max={30} defaultValue={14} />
        </div>
        {error ? <p className="sm:col-span-2 text-sm text-state-danger" role="alert">{error}</p> : null}
        <div className="sm:col-span-2">
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? "Issuing…" : "Issue link"}</button>
        </div>
      </form>
    </section>
  );
}

export function RevokeInvitation({ id }: { id: string }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!confirm) {
    return <button type="button" className="btn-secondary text-xs" onClick={() => setConfirm(true)}>Withdraw</button>;
  }
  return (
    <span className="flex items-center gap-2">
      <button type="button" className="btn-danger text-xs" disabled={busy}
        onClick={async () => {
          setBusy(true);
          await fetch(`/api/v1/referrals/invitations/${id}`, { method: "DELETE", credentials: "same-origin" });
          setBusy(false);
          router.refresh();
        }}>
        {busy ? "Withdrawing…" : "Withdraw link"}
      </button>
      <button type="button" className="text-xs text-text-secondary" onClick={() => setConfirm(false)}>Keep</button>
    </span>
  );
}
