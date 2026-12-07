import Link from "next/link";
import { bookingEnabled } from "@/lib/notify/config";
import { getBookableLocations, getBookableTypes, getPracticeName } from "@/lib/booking/data";
import { BookingClosed } from "./_components/closed";

export const dynamic = "force-dynamic";

// Step 1 of booking: choose the rooms (only when more than one is open) and
// the kind of appointment. Every appointment is in person.
export default async function BookPage({ searchParams }: { searchParams: Promise<{ location?: string }> }) {
  if (!bookingEnabled()) return <BookingClosed />;

  let locations, types, practiceName;
  try {
    [locations, types, practiceName] = await Promise.all([getBookableLocations(), getBookableTypes(), getPracticeName()]);
  } catch {
    return <BookingClosed message="Online booking is unavailable right now. Please call the rooms." />;
  }
  if (locations.length === 0 || types.length === 0) return <BookingClosed />;

  const { location: wanted } = await searchParams;
  const location = locations.length === 1 ? locations[0] : locations.find((l) => l.slug === wanted) ?? null;

  return (
    <div className="space-y-6">
      <section>
        <p className="text-text-secondary text-sm">{practiceName}</p>
        <h1 className="text-2xl font-semibold">Book an appointment</h1>
        <p className="text-text-secondary text-sm mt-1 max-w-2xl">
          Choose what you need, then pick a free time. All appointments are in person at the doctor&rsquo;s rooms.
          You&rsquo;ll get an SMS to confirm.
        </p>
      </section>

      {locations.length > 1 ? (
        <section className="space-y-2">
          <h2 className="section-title">1. Where</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {locations.map((l) => (
              <Link
                key={l.id}
                href={`/book?location=${l.slug}`}
                className={`card !p-4 block hover:border-accent-teal ${location?.id === l.id ? "border-accent-teal" : ""}`}
              >
                <div className="font-medium">{l.name}</div>
                <div className="text-sm text-text-secondary">{l.address}</div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      {location ? (
        <section className="space-y-2">
          <h2 className="section-title">{locations.length > 1 ? "2. What" : "What do you need?"}</h2>
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden">
            {types.map((t) => (
              <li key={t.id}>
                <Link
                  href={`/book/${location.slug}/${t.slug}`}
                  className="flex flex-col gap-1 px-4 py-4 hover:bg-bg-primary transition-colors sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="font-medium">{t.name}</div>
                    {t.description ? <div className="text-sm text-text-secondary">{t.description}</div> : null}
                  </div>
                  <div className="flex gap-2 text-xs text-text-secondary sm:shrink-0">
                    <span className="px-2 py-0.5 rounded border border-border-subtle">{t.duration_minutes} min</span>
                    <span className="px-2 py-0.5 rounded border border-border-subtle">In person</span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
          <p className="text-xs text-text-secondary">{location.name} · {location.address}</p>
        </section>
      ) : null}
    </div>
  );
}
