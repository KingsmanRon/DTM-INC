"use client";

import { useEffect, useState } from "react";

export type Patient = { id: string; first_names: string; surname: string; file_number: string };

export function PatientSelection({ multiple, selected, setSelected }: { multiple: boolean; selected: Patient[]; setSelected: (rows: Patient[]) => void }) {
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<Patient[]>([]);
  const [status, setStatus] = useState("");
  useEffect(() => {
    const query = term.trim();
    if (query.length < 3) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/v1/patients/search?" + new URLSearchParams({ q: query, pageSize: "8" }), {
          signal: controller.signal, credentials: "same-origin", cache: "no-store",
        });
        if (!res.ok) throw new Error();
        const { data, hasMore } = await res.json() as { data: Patient[]; hasMore: boolean };
        if (controller.signal.aborted) return;
        setMatches(data.map(({ id, first_names, surname, file_number }) => ({ id, first_names, surname, file_number })));
        setStatus(data.length ? (hasMore ? "Showing the first 8 matches. Refine your search to see others." : "") : "No matching patients.");
      } catch { if (!controller.signal.aborted) setStatus("Patient search is unavailable. Try again."); }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [term]);

  function search(value: string) {
    setTerm(value); setMatches([]); setStatus(value.trim().length >= 3 ? "Searching…" : "");
  }
  return <div className="space-y-2">
    <label htmlFor="sms-patient" className="label">Patient name or file number</label>
    <input id="sms-patient" className="input" type="search" value={term} onChange={e => search(e.target.value)} autoComplete="off" placeholder="Enter at least 3 characters" />
    <p role="status" className="text-sm text-text-secondary">{status}</p>
    {matches.length > 0 && <ul className="divide-y divide-border-subtle border border-border-subtle rounded">{matches.map(p =>
      <li key={p.id}><button type="button" className="w-full p-2 text-left hover:bg-bg-primary" disabled={(multiple && selected.length >= 50) || selected.some(s => s.id === p.id)}
        onClick={() => { setSelected(multiple ? [...selected, p] : [p]); search(""); }}>
        {p.first_names} {p.surname} · {p.file_number}</button></li>)}</ul>}
    <p className="text-sm">{selected.length} selected{multiple ? " · Up to 50 patients" : ""}</p>
    <ul>{selected.map(p => <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {p.first_names} {p.surname} · {p.file_number}<button className="btn-secondary" type="button" aria-label={`Remove ${p.file_number}`}
        onClick={() => setSelected(selected.filter(s => s.id !== p.id))}>Remove</button></li>)}</ul>
  </div>;
}
