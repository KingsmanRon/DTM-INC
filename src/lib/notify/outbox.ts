// The SMS outbox worker (docs/hardening/03-adr-communications-outbox.md).
//
// Requests never talk to Zoom Connect. They queue a message (enqueueSms) and
// the worker sends it: every five minutes from the practice scheduler, once a day from Vercel
// as a fallback, and straight after a booking via next/server after().
//
// One tick, within a time budget:
//   1. expired claims become unknown (their worker died mid-send)
//   2. due appointment reminders and today's birthdays are queued
//   3. due messages are claimed (atomically, under the budget) and submitted
//   4. unknown outcomes are looked up by dataField and settled
//   5. submitted messages without a final status are polled
//
// Logs carry ids, counts and error codes only: never numbers or text.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SmsProvider, SubmitHalt } from "@/lib/notify/sms-provider";
import { parseMobile } from "@/lib/notify/phone";
import { fillTemplate, firstNameOf, smsLength } from "@/lib/notify/sms-text";
import { reminderSms } from "@/lib/booking/messages";

export type SmsPurpose =
  | "booking_confirmation"
  | "appointment_reminder"
  | "appointment_cancellation"
  | "appointment_rescheduled"
  | "birthday";

export type EnqueueOutcome =
  | "queued"
  | "duplicate"
  | "unsupported_country"
  | "capped_per_number"
  | "capped_daily"
  | "invalid_number"
  | "too_long"
  | "error";

export async function enqueueSms(
  admin: SupabaseClient,
  m: {
    purpose: SmsPurpose;
    dedupeKey: string;
    phone: string;
    body: string;
    sendAfter?: Date;
    appointmentId?: string | null;
    patientId?: string | null;
  }
): Promise<EnqueueOutcome> {
  const parsed = parseMobile(m.phone);
  if (!parsed.ok) return parsed.problem === "unsupported_country" ? "unsupported_country" : "invalid_number";
  const segments = smsLength(m.body).parts;
  if (segments < 1 || segments > 6) return "too_long";
  const { data, error } = await admin.rpc("enqueue_sms_dispatch", {
    p_purpose: m.purpose,
    p_dedupe_key: m.dedupeKey,
    p_recipient_e164: parsed.value.e164,
    p_country: parsed.value.country,
    p_body: m.body,
    p_segments: segments,
    p_send_after: (m.sendAfter ?? new Date()).toISOString(),
    p_appointment_id: m.appointmentId ?? null,
    p_patient_id: m.patientId ?? null,
  });
  if (error) {
    console.error("[outbox] enqueue failed", { purpose: m.purpose, code: error.code });
    return "error";
  }
  const row = (Array.isArray(data) ? data[0] : data) as { outcome?: EnqueueOutcome } | null;
  return row?.outcome ?? "error";
}

type Settings = {
  sms_enabled: boolean;
  reminders_enabled: boolean;
  birthday_enabled: boolean;
  birthday_send_time: string;
  birthday_template: string;
};

export type TickReport = {
  expired: number;
  remindersQueued: number;
  birthdaysQueued: number;
  claimed: number;
  submitted: number;
  rejected: number;
  unknown: number;
  released: number;
  needs_review: number;
  budgetBlocked: boolean;
  halted: SubmitHalt;
  reconciled: number;
  polled: number;
  errors: string[];
};

export type TickDeps = {
  admin: SupabaseClient;
  provider: SmsProvider;
  practiceName: string;
  deadline: number; // epoch ms
  // "send_only": straight after a request queued a message. Skips the
  // scheduled work (reminders, birthdays, reconcile, poll) so request paths
  // never fan out extra database work.
  mode?: "full" | "send_only";
  now?: () => Date;
};

// Local (Africa/Johannesburg, UTC+2, no DST) date and HH:MM for `d`.
export function practiceClock(d: Date): { date: string; hhmm: string; year: number } {
  const local = new Date(d.getTime() + 2 * 60 * 60_000);
  const iso = local.toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), year: local.getUTCFullYear() };
}

function safeProviderCode(err: unknown): string {
  if (err instanceof Error && /^http_[1-5]\d\d$/.test(err.message)) return err.message;
  return "provider_lookup_failed";
}

function isAuthFailure(err: unknown) {
  return err instanceof Error && ["http_401", "http_403"].includes(err.message);
}

export async function runCommunicationsTick(deps: TickDeps): Promise<TickReport> {
  const { admin, provider } = deps;
  const now = deps.now ?? (() => new Date());
  const timeLeft = () => deps.deadline - Date.now();
  const r: TickReport = {
    expired: 0,
    remindersQueued: 0,
    birthdaysQueued: 0,
    claimed: 0,
    submitted: 0,
    rejected: 0,
    unknown: 0,
    released: 0,
    needs_review: 0,
    budgetBlocked: false,
    halted: null,
    reconciled: 0,
    polled: 0,
    errors: [],
  };
  const fail = (step: string, code: unknown) => {
    r.errors.push(`${step}:${String(code ?? "error")}`);
    console.error("[outbox] step failed", { step, code });
  };

  const { data: settings, error: settingsErr } = await admin
    .from("messaging_settings")
    .select("sms_enabled, reminders_enabled, birthday_enabled, birthday_send_time, birthday_template")
    .eq("id", 1)
    .maybeSingle<Settings>();
  if (settingsErr || !settings) {
    fail("settings", settingsErr?.code);
    return r;
  }

  const full = deps.mode !== "send_only";

  // 1. Workers that died mid-send.
  if (full) {
    const { data, error } = await admin.rpc("expire_sms_claims");
    if (error) fail("expire", error.code);
    else r.expired = Number(data ?? 0);
  }

  // 2a. Reminders.
  if (full && settings.reminders_enabled) {
    const { data, error } = await admin.rpc("due_appointment_reminders", { p_lookahead: "10 minutes" });
    if (error) fail("reminders", error.code);
    for (const a of (data ?? []) as {
      appointment_id: string;
      dedupe_key: string;
      send_after: string;
      starts_at: string;
      first_name: string;
      patient_phone: string;
      patient_id: string | null;
      location_name: string;
      location_phone: string | null;
    }[]) {
      const outcome = await enqueueSms(admin, {
        purpose: "appointment_reminder",
        dedupeKey: a.dedupe_key,
        phone: a.patient_phone,
        body: reminderSms({
          practiceName: deps.practiceName,
          firstName: firstNameOf(a.first_name),
          startsAt: a.starts_at,
          locationName: a.location_name,
          locationPhone: a.location_phone,
        }),
        sendAfter: new Date(a.send_after),
        appointmentId: a.appointment_id,
        patientId: a.patient_id,
      });
      if (outcome === "queued") r.remindersQueued++;
      if (outcome === "error") fail("enqueue_reminder", "db_error");
    }
  }

  // 2b. Birthdays: once a day, from the configured time.
  const clock = practiceClock(now());
  if (full && settings.birthday_enabled && clock.hhmm >= settings.birthday_send_time.slice(0, 5)) {
    const { data, error } = await admin.rpc("due_birthday_patients", { p_date: clock.date });
    if (error) fail("birthdays", error.code);
    for (const p of (data ?? []) as { patient_id: string; first_names: string; phone: string }[]) {
      const outcome = await enqueueSms(admin, {
        purpose: "birthday",
        dedupeKey: `birthday:${p.patient_id}:${clock.year}`,
        phone: p.phone,
        body: fillTemplate(settings.birthday_template, { first_name: firstNameOf(p.first_names) }),
        patientId: p.patient_id,
      });
      if (outcome === "queued") r.birthdaysQueued++;
      if (outcome === "error") fail("enqueue_birthday", "db_error");
    }
  }

  // 3. Send.
  if (!settings.sms_enabled) {
    // Kill switch: nothing is claimed; queued messages wait.
  } else if (!provider.configured) {
    r.halted = "not_configured";
  } else {
    while (timeLeft() > 20_000 && !r.halted) {
      const { data, error } = await admin.rpc("claim_sms_dispatches", {
        p_limit: provider.maxBatch,
        p_lease_seconds: 120,
      });
      if (error) {
        fail("claim", error.code);
        break;
      }
      const rows = (data ?? []) as {
        id: string | null;
        recipient_e164: string;
        body: string;
        claim_token: string;
        budget_blocked: boolean;
      }[];
      if (rows.some((x) => x.budget_blocked)) r.budgetBlocked = true;
      const batch = rows.filter((x) => x.id);
      if (batch.length === 0) break;
      r.claimed += batch.length;
      let result;
      try {
        result = await provider.submit(
          batch.map((x) => ({ dispatchId: x.id as string, recipient: x.recipient_e164, body: x.body }))
        );
      } catch (err) {
        // An adapter bug must not lose the batch: the claims expire and the
        // messages are reconciled by reference, never resent blindly.
        fail("submit", (err as Error).name);
        break;
      }
      for (const o of result.outcomes) r[o.outcome]++;
      r.halted = result.halt;
      const { error: recErr } = await admin.rpc("record_sms_results", {
        p_claim_token: batch[0]!.claim_token,
        p_results: result.outcomes,
      });
      // If recording fails the claims expire and the messages are reconciled
      // by dataField: never sent twice blindly.
      if (recErr) {
        fail("record", recErr.code);
        break;
      }
      if (batch.length < provider.maxBatch || r.budgetBlocked) break;
    }
  }

  // 4. Reconcile unknown outcomes.
  if (full && provider.configured && timeLeft() > 10_000) {
    const { data, error } = await admin.rpc("sms_dispatches_to_reconcile", { p_limit: 50 });
    if (error) fail("reconcile_list", error.code);
    for (const d of (data ?? []) as { id: string; reconcile_checks: number }[]) {
      if (timeLeft() < 8_000) break;
      try {
        const found = await provider.findByReference(d.id);
        const { error: e } = await admin.rpc("settle_sms_lookup", {
          p_id: d.id,
          p_checks: d.reconcile_checks,
          p_credits: found?.credits ?? null,
          p_found: !!found,
          p_provider_message_id: found?.messageId ?? null,
          p_provider_status: found?.status ?? null,
        });
        if (e) fail("reconcile", e.code);
        else r.reconciled++;
      } catch (err) {
        // Zoom Connect could not answer: try again next tick.
        if (isAuthFailure(err)) r.halted = "auth";
        fail("reconcile_lookup", safeProviderCode(err));
      }
    }
  }

  // 5. Poll for final statuses the webhook did not deliver.
  if (full && provider.configured && timeLeft() > 8_000) {
    const { data, error } = await admin.rpc("sms_dispatches_to_poll", { p_limit: 50 });
    if (error) fail("poll_list", error.code);
    for (const d of (data ?? []) as { id: string; provider_message_id: string }[]) {
      if (timeLeft() < 5_000) break;
      try {
        const m = await provider.getMessage(d.provider_message_id);
        if (m && (m.credits !== null || (m.status && m.status !== "PENDING"))) {
          const { error: applyError } = await admin.rpc("apply_sms_status", {
            p_provider_message_id: d.provider_message_id,
            p_provider_status: m.status ?? "PENDING",
            p_credits: m.credits,
            p_source: "poll",
            p_event_key: `poll:${d.id}:${m.status ?? "PENDING"}:${m.credits ?? "unpriced"}`,
          });
          if (applyError) { fail("apply_status", applyError.code); continue; }
        }
        const { error: touchError } = await admin.rpc("touch_sms_dispatch", { p_id: d.id });
        if (touchError) { fail("touch", touchError.code); continue; }
        r.polled++;
      } catch (err) {
        if (isAuthFailure(err)) r.halted = "auth";
        fail("poll_lookup", safeProviderCode(err));
      }
    }
  }

  if (full) {
    const { error } = await admin.rpc("prune_rate_limits");
    if (error) fail("prune", error.code);
  }
  return r;
}
