import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Pins the booking migrations to their security shape; the behaviour was
// exercised against Postgres when they were written (docs/booking/README.md).
const read = (file: string) => readFileSync(resolve(process.cwd(), "supabase/migrations", file), "utf8");
const strip = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--.*$/gm, " ");

const actions = read("20261207090000_booking_audit_actions.sql");
const booking = strip(read("20261207090100_practice_booking.sql"));
const auditLog = readFileSync(resolve(process.cwd(), "src/lib/audit/log.ts"), "utf8");

describe("booking audit actions", () => {
  it("adds each value alone and the app knows each one", () => {
    for (const a of ["appointment_booked", "appointment_cancelled", "practice_closure_change", "sms_broadcast_sent"]) {
      expect(actions).toContain(`add value if not exists '${a}'`);
      expect(auditLog).toContain(`"${a}"`);
    }
    expect(strip(actions)).not.toMatch(/create|insert|update|grant/i);
  });
});

describe("practice booking schema", () => {
  it("never lets two booked appointments overlap", () => {
    expect(booking).toMatch(/exclude using gist \(tstzrange\(starts_at, ends_at, '\[\)'\) with &&\) where \(status = 'booked'\)/);
  });

  it("has RLS on every table and no write policies", () => {
    for (const t of ["booking_locations", "appointment_types", "practice_hours", "practice_closures", "appointments", "sms_broadcasts"]) {
      expect(booking).toContain(`alter table public.${t}`);
      expect(booking).toMatch(new RegExp(`alter table public\\.${t}\\s+enable row level security`));
    }
    expect(booking).not.toMatch(/for (insert|update|delete|all) to/);
  });

  it("keeps appointments away from anon and the service role's direct reads", () => {
    expect(booking).toMatch(/grant select on public\.appointments, public\.sms_broadcasts to authenticated;/);
    expect(booking).not.toMatch(/grant[^;]*on public\.appointments[^;]*(anon|service_role)/);
  });

  it("gives the public booking functions to service_role only", () => {
    for (const fn of ["booking_busy_intervals", "book_appointment", "read_appointment_by_token", "cancel_appointment_by_token", "set_appointment_confirmation_status"]) {
      expect(booking).toMatch(new RegExp(`revoke all on function public\\.${fn}\\([^)]*\\)\\s+from public, anon, authenticated;`));
      expect(booking).toMatch(new RegExp(`grant execute on function public\\.${fn}\\([^)]*\\)\\s+to service_role;`));
    }
  });
});
