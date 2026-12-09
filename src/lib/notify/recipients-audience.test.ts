// Recipient resolution for appointments_in_closure against an in-memory
// Supabase double that applies the same filters PostgREST would (eq, gte,
// lt, in, order, range). Synthetic data only.
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildRecipients, loadAudience } from "@/lib/notify/recipients";
import { localInstant } from "@/lib/booking/slots";

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
  const calls: { table: string; filters: string[] }[] = [];
  function from(table: string) {
    let rows = [...(tables[table] ?? [])];
    const filters: string[] = [];
    let range: [number, number] | null = null;
    const orders: string[] = [];
    let single = false;
    const b = {
      select: () => b,
      eq(col: string, v: unknown) {
        filters.push(`${col}=${String(v)}`);
        rows = rows.filter((r) => r[col] === v);
        return b;
      },
      gte(col: string, v: string) {
        filters.push(`${col}>=${v}`);
        rows = rows.filter((r) => String(r[col]) >= v);
        return b;
      },
      lt(col: string, v: string) {
        filters.push(`${col}<${v}`);
        rows = rows.filter((r) => String(r[col]) < v);
        return b;
      },
      in(col: string, vs: unknown[]) {
        filters.push(`${col} in ${vs.length}`);
        rows = rows.filter((r) => vs.includes(r[col]));
        return b;
      },
      order(col: string) {
        orders.push(col);
        return b;
      },
      range(a: number, z: number) {
        range = [a, z];
        return b;
      },
      maybeSingle() {
        single = true;
        return b;
      },
      then(resolve: (v: { data: unknown; error: null }) => void) {
        calls.push({ table, filters });
        let out = [...rows];
        if (orders.length) {
          out.sort((x, y) => {
            for (const o of orders) {
              const a = String(x[o]);
              const c = String(y[o]);
              if (a !== c) return a < c ? -1 : 1;
            }
            return 0;
          });
        }
        if (range) out = out.slice(range[0], range[1] + 1);
        resolve({ data: single ? (out[0] ?? null) : out, error: null });
      },
    };
    return b;
  }
  return { client: { from } as unknown as SupabaseClient, calls };
}

const iso = (date: string, hh: number, mm = 0) => localInstant(date, hh * 60 + mm).toISOString();

function appt(id: string, startsAt: string, over: Row = {}): Row {
  return {
    id,
    patient_name: `Patient ${id}`,
    patient_phone: `+2782${id.padStart(7, "0").slice(-7)}`,
    patient_id: `p-${id}`,
    starts_at: startsAt,
    reference: `BK-${id}`,
    status: "booked",
    location_id: "loc-a",
    booking_locations: { name: "Nkanyezi rooms" },
    ...over,
  };
}

const closure = { id: "cl-1", starts_on: "2027-01-04", ends_on: "2027-01-05", location_id: "loc-a" };

describe("appointments_in_closure", () => {
  it("selects booked appointments at the closed rooms on the closed days only", async () => {
    const appointments = [
      appt("1", iso("2027-01-04", 0)), // first instant of the closure: in
      appt("2", iso("2027-01-05", 16, 30)), // last day: in
      appt("3", iso("2027-01-03", 23, 59)), // the evening before: out
      appt("4", iso("2027-01-06", 0)), // first instant after: out
      appt("5", iso("2027-01-04", 9), { location_id: "loc-b" }), // other rooms stay open: out
      appt("6", iso("2027-01-04", 10), { status: "cancelled" }), // already cancelled: out
      appt("7", iso("2027-01-05", 8), { patient_id: null }), // walk-in without a file: in
      appt("8", iso("2027-01-04", 11)), // turned appointment SMS off: preference_off
    ];
    const user = fakeDb({ practice_closures: [closure], appointments });
    const admin = fakeDb({ patient_communication_preferences: [{ patient_id: "p-8", sms_appointments: false }] });

    const { rows, params } = await loadAudience(user.client, admin.client, {
      audience: "appointments_in_closure",
      closureId: "cl-1",
    });

    expect(params).toEqual({ closure_id: "cl-1", starts_on: "2027-01-04", ends_on: "2027-01-05" });
    expect(rows.map((r) => r.values.reference).sort()).toEqual(["BK-1", "BK-2", "BK-7", "BK-8"]);
    const query = user.calls.find((c) => c.table === "appointments")!;
    expect(query.filters).toEqual(
      expect.arrayContaining([
        "status=booked",
        `starts_at>=${iso("2027-01-04", 0)}`,
        `starts_at<${iso("2027-01-06", 0)}`,
        "location_id=loc-a",
      ])
    );

    const r = buildRecipients(rows, "Hi {first_name}, the {rooms} are closed on {date}. Ref {reference}.", { ZA: 1 }, new Set());
    expect(r.eligible).toHaveLength(3);
    expect(r.excluded.preference_off).toBe(1);
    const first = r.eligible.find((e) => e.patient_id === "p-1")!;
    expect(first.body).toContain("Nkanyezi rooms");
    expect(first.body).toContain("BK-1");
  });

  it("a practice-wide closure (no location) includes every location", async () => {
    const user = fakeDb({
      practice_closures: [{ ...closure, location_id: null }],
      appointments: [appt("1", iso("2027-01-04", 9)), appt("2", iso("2027-01-04", 9), { location_id: "loc-b" })],
    });
    const admin = fakeDb({ patient_communication_preferences: [] });
    const { rows } = await loadAudience(user.client, admin.client, { audience: "appointments_in_closure", closureId: "cl-1" });
    expect(rows).toHaveLength(2);
    expect(user.calls.find((c) => c.table === "appointments")!.filters.some((f) => f.startsWith("location_id"))).toBe(false);
  });

  it("pages past 1,000 rows: a 1,700-appointment closure loses nobody", async () => {
    const appointments = Array.from({ length: 1700 }, (_, i) =>
      appt(String(i + 1), iso(i < 850 ? "2027-01-04" : "2027-01-05", 8 + (i % 9), i % 60))
    );
    const user = fakeDb({ practice_closures: [closure], appointments });
    const admin = fakeDb({ patient_communication_preferences: [] });
    const { rows } = await loadAudience(user.client, admin.client, { audience: "appointments_in_closure", closureId: "cl-1" });
    expect(rows).toHaveLength(1700);
    expect(new Set(rows.map((r) => r.values.reference)).size).toBe(1700);
    expect(user.calls.filter((c) => c.table === "appointments")).toHaveLength(2);
    expect(admin.calls.filter((c) => c.table === "patient_communication_preferences")).toHaveLength(4);
  });

  it("an unknown closure is refused, not treated as an empty audience", async () => {
    const user = fakeDb({ practice_closures: [], appointments: [appt("1", iso("2027-01-04", 9))] });
    const admin = fakeDb({});
    await expect(
      loadAudience(user.client, admin.client, { audience: "appointments_in_closure", closureId: "missing" })
    ).rejects.toThrow("closure_not_found");
  });
});
