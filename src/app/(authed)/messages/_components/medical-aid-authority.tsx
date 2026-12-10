"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { MEDICAL_AID_NOTICE } from "@/lib/notify/medical-aid";

export function MedicalAidAuthority({ initial }: { initial: number }) {
  const [cap, setCap] = useState(String(initial));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const router = useRouter();
  return <form className="card space-y-3" onSubmit={async e => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setResult("");
    try {
      const res = await fetch("/api/v1/messages/medical-aid/authority", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ dailyCap: Number(cap) }) });
      setResult(res.ok ? (Number(cap) ? "Standing approval saved." : "Standing approval withdrawn.") : "Could not update approval. Please try again.");
      if (res.ok) router.refresh();
    } catch { setResult("Could not confirm the change. Refresh to check the current approval."); }
    finally { setBusy(false); }
  }}>
    <h3 className="section-title">Medical aid submission notice</h3>
    <blockquote className="text-sm">{MEDICAL_AID_NOTICE}</blockquote>
    <p className="text-sm">Authorise reception to send this exact wording after confirming a submission. Set the daily practice limit to zero to withdraw approval.</p>
    <label className="label" htmlFor="notice-cap">Notices per day</label>
    <input id="notice-cap" className="input !w-24" type="number" min="0" max="100" step="1" required value={cap} onChange={e => setCap(e.target.value)} />
    <button className="btn-primary" disabled={busy}>{busy ? "Saving…" : "Save standing approval"}</button>
    <p role="status">{result}</p>
  </form>;
}
