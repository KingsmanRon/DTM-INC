"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Campaign = {
  id: string;
  reference: string;
  status: string;
  recipient_count: number;
  segment_total: number;
  estimated_credits?: number;
  snapshot_sha256?: string | null;
};

// Approve binds to the exact snapshot shown (hash, counts, estimate); any
// change since the page loaded makes the database refuse.
export function CampaignActions({ campaign, isDoctor }: { campaign: Campaign; isDoctor: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: "approve" | "cancel") {
    if (
      kind === "approve" &&
      !confirm(
        `Send ${campaign.reference} to ${campaign.recipient_count} people now? It uses about ${campaign.estimated_credits} credits.`
      )
    ) {
      return;
    }
    if (kind === "cancel" && !confirm(`Cancel ${campaign.reference}? Messages not yet sent will not go out.`)) return;
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch(`/api/v1/messages/campaigns/${campaign.id}/${kind}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body:
          kind === "approve"
            ? JSON.stringify({
                snapshotSha256: campaign.snapshot_sha256,
                recipientCount: campaign.recipient_count,
                segmentTotal: campaign.segment_total,
                estimatedCredits: Number(campaign.estimated_credits),
              })
            : "{}",
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) return setError(json.message ?? "That didn't work. Please try again.");
      router.refresh();
    } catch {
      setError("Could not confirm the change. Refresh before trying again.");
    } finally {
      setBusy(null);
    }
  }

  const canApprove = isDoctor && campaign.status === "draft" && !!campaign.snapshot_sha256;
  const canCancel = campaign.status === "draft" || campaign.status === "scheduled" || campaign.status === "sending";
  if (!canApprove && !canCancel) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canApprove ? (
        <button type="button" className="btn-primary !py-1.5" disabled={busy !== null} onClick={() => act("approve")}>
          {busy === "approve" ? "Approving…" : "Approve and send"}
        </button>
      ) : null}
      {canCancel ? (
        <button type="button" className="btn-secondary !py-1.5" disabled={busy !== null} onClick={() => act("cancel")}>
          {busy === "cancel" ? "Cancelling…" : "Cancel"}
        </button>
      ) : null}
      {error ? <span className="text-sm text-state-danger" role="alert">{error}</span> : null}
    </div>
  );
}

export function ReviewActions({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function resolve(resolution: "requeue" | "mark_failed") {
    if (resolution === "requeue" && !window.confirm("This message may already have reached the patient. Send it again anyway?")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/messages/review/${id}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resolution }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) return setError(json.message ?? "That didn't work.");
      router.refresh();
    } catch {
      setError("Could not confirm the change. Refresh before trying again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn-secondary !py-1" disabled={busy} onClick={() => resolve("requeue")}>Send again</button>
      <button type="button" className="btn-secondary !py-1" disabled={busy} onClick={() => resolve("mark_failed")}>Mark as not sent</button>
      {error ? <span className="text-sm text-state-danger" role="alert">{error}</span> : null}
    </div>
  );
}
