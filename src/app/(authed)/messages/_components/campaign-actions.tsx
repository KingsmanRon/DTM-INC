"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { campaignStart, canStartNow, CAMPAIGN_LATEST_START, defaultLaterStart, describeLocalStart, laterStartBounds } from "@/lib/notify/campaign-schedule";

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
// change since the page loaded makes the database refuse. A campaign must
// start by 18:00, so after that the doctor schedules it for a later day.
export function CampaignActions({ campaign, isDoctor }: { campaign: Campaign; isDoctor: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [when, setWhen] = useState<"now" | "later">(() => (canStartNow(new Date()) ? "now" : "later"));
  const [later, setLater] = useState(() => defaultLaterStart(new Date()));
  const nowAllowed = canStartNow(new Date());
  const bounds = laterStartBounds(new Date());

  async function act(kind: "approve" | "cancel") {
    let scheduledFor: string | undefined;
    if (kind === "approve") {
      if (when === "later") {
        const start = campaignStart(later, new Date());
        if (!start.ok) return setError(start.message);
        scheduledFor = start.iso;
      } else if (!canStartNow(new Date())) {
        setWhen("later");
        return setError(`It is after ${CAMPAIGN_LATEST_START}, so this campaign can't start today. Choose when to start it.`);
      }
      const credits = `It uses about ${campaign.estimated_credits} credits.`;
      const question = scheduledFor
        ? `Schedule ${campaign.reference} to ${campaign.recipient_count} people for ${describeLocalStart(later)}? ${credits}`
        : `Send ${campaign.reference} to ${campaign.recipient_count} people now? ${credits}`;
      if (!confirm(question)) return;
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
                ...(scheduledFor ? { scheduledFor } : {}),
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
        <>
          <select
            className="input !w-auto !py-1.5"
            aria-label={`When to start sending ${campaign.reference}`}
            value={when}
            disabled={busy !== null}
            onChange={(e) => {
              setWhen(e.target.value === "later" ? "later" : "now");
              setError(null);
            }}
          >
            <option value="now" disabled={!nowAllowed}>
              {nowAllowed ? "Start now" : `Start now (not after ${CAMPAIGN_LATEST_START})`}
            </option>
            <option value="later">Start at a set time</option>
          </select>
          {when === "later" ? (
            <input
              type="datetime-local"
              className="input !w-auto !py-1.5"
              aria-label={`Start sending ${campaign.reference} at`}
              value={later}
              min={bounds.min}
              max={bounds.max}
              disabled={busy !== null}
              onChange={(e) => {
                setLater(e.target.value);
                setError(null);
              }}
            />
          ) : null}
          <button type="button" className="btn-primary !py-1.5" disabled={busy !== null} onClick={() => act("approve")}>
            {busy === "approve" ? "Approving…" : when === "later" ? "Approve and schedule" : "Approve and send"}
          </button>
        </>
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
