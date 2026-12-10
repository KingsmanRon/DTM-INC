"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export type SettingsValues = {
  sms_enabled: boolean;
  daily_credit_limit: number;
  monthly_credit_limit: number;
  max_campaign_credits: number;
  low_credit_threshold: number;
  reminders_enabled: boolean;
  reminder_offsets_minutes: number[];
  confirmations_enabled: boolean;
  birthday_enabled: boolean;
  birthday_send_time: string;
  birthday_template: string;
};

// Doctor only. Every automation starts switched off.
export function SettingsForm({ initial, automations }: { initial: SettingsValues; automations: boolean }) {
  const router = useRouter();
  const [v, setV] = useState<SettingsValues>({ ...initial, birthday_send_time: initial.birthday_send_time.slice(0, 5) });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const set = <K extends keyof SettingsValues>(k: K, val: SettingsValues[K]) => {
    setV((x) => ({ ...x, [k]: val }));
    setMsg(null);
  };
  // Kept as typed so the field can be cleared and retyped; checked on save.
  const initialHours = String(Math.round((initial.reminder_offsets_minutes[0] ?? 1440) / 60));
  const [hours, setHours] = useState(initialHours);

  async function save() {
    const reminderHours = Number(hours);
    if (automations && !(Number.isInteger(reminderHours) && reminderHours >= 1 && reminderHours <= 168)) {
      return setMsg({ ok: false, text: "Enter the reminder time as whole hours from 1 to 168." });
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/v1/messages/settings", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(automations ? {
          reminders_enabled: v.reminders_enabled,
          ...(hours !== initialHours && {
            reminder_offsets_minutes: [...new Set([reminderHours * 60, ...initial.reminder_offsets_minutes.slice(1)])],
          }),
          confirmations_enabled: v.confirmations_enabled, birthday_enabled: v.birthday_enabled,
          birthday_send_time: v.birthday_send_time, birthday_template: v.birthday_template,
        } : {
          sms_enabled: v.sms_enabled,
          daily_credit_limit: Number(v.daily_credit_limit),
          monthly_credit_limit: Number(v.monthly_credit_limit),
          max_campaign_credits: Number(v.max_campaign_credits),
          low_credit_threshold: Number(v.low_credit_threshold),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string; issues?: { message: string }[] };
      if (!res.ok) return setMsg({ ok: false, text: json.issues?.[0]?.message ?? json.message ?? "Could not save." });
      setMsg({ ok: true, text: "Saved." });
      router.refresh();
    } catch {
      setMsg({ ok: false, text: "Could not confirm the change. Refresh and check your settings." });
    } finally {
      setBusy(false);
    }
  }

  const num = (k: "daily_credit_limit" | "monthly_credit_limit" | "max_campaign_credits" | "low_credit_threshold", label: string) => (
    <div>
      <label className="label" htmlFor={`set-${k}`}>{label}</label>
      <input id={`set-${k}`} type="number" min={0} className="input" value={v[k]} onChange={(e) => set(k, Number(e.target.value))} />
    </div>
  );

  return (
    <section className="card space-y-5 max-w-3xl !rounded-2xl" aria-label={automations ? "Automated communication preferences" : "Sending and spending limits"}>
      {!automations ? <>
      <label className="choice">
        <input type="checkbox" checked={v.sms_enabled} onChange={(e) => set("sms_enabled", e.target.checked)} />
        Enable SMS sending
      </label>
      <div className="grid sm:grid-cols-2 gap-3">
        {num("daily_credit_limit", "Daily credit limit")}
        {num("monthly_credit_limit", "Monthly credit limit")}
        {num("max_campaign_credits", "Most credits one campaign may use")}
        {num("low_credit_threshold", "Warn when the balance is below")}
      </div>
      </> : <>
      <fieldset className="space-y-2">
        <legend className="label">Appointments</legend>
        <label className="choice">
          <input type="checkbox" checked={v.confirmations_enabled} onChange={(e) => set("confirmations_enabled", e.target.checked)} />
          Confirm online bookings by SMS
        </label>
        <label className="choice">
          <input type="checkbox" checked={v.reminders_enabled} onChange={(e) => set("reminders_enabled", e.target.checked)} />
          Send an appointment reminder
        </label>
        <label className="label" htmlFor="reminder-hours">Hours before the appointment</label>
          <input id="reminder-hours"
            type="number"
            min={1}
            max={168}
            className="input !w-20 mx-2"
            aria-label="Hours before the appointment"
            step={1}
            value={hours}
            onChange={(e) => {
              setHours(e.target.value);
              setMsg(null);
            }}
          />

      </fieldset>
      <fieldset className="space-y-2">
        <legend className="label">Birthdays</legend>
        <label className="choice">
          <input type="checkbox" checked={v.birthday_enabled} onChange={(e) => set("birthday_enabled", e.target.checked)} />
          Send birthday wishes (only to patients with a confirmed date of birth who allow it)
        </label>
        <div className="flex flex-wrap gap-3 items-end">
          <div>
            <label className="label" htmlFor="set-bday-time">From</label>
            <input id="set-bday-time" type="time" className="input !w-auto" value={v.birthday_send_time}
              onChange={(e) => set("birthday_send_time", e.target.value)} />
          </div>
        </div>
        <label className="label" htmlFor="set-bday-text">Message</label>
        <textarea id="set-bday-text" className="input" rows={3} maxLength={459} value={v.birthday_template}
          onChange={(e) => set("birthday_template", e.target.value)} />
      </fieldset>
      </>}
      <div className="flex items-center gap-3">
        <button type="button" className="btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save settings"}</button>
        {msg ? <span role="status" className={`text-sm ${msg.ok ? "text-state-success" : "text-state-danger"}`}>{msg.text}</span> : null}
      </div>
    </section>
  );
}
