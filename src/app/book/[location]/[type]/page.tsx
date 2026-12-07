import Link from "next/link";
import { notFound } from "next/navigation";
import { bookingEnabled } from "@/lib/notify/config";
import { getLocation, getPracticeName, getType } from "@/lib/booking/data";
import { localDateOf } from "@/lib/booking/slots";
import { BookingClosed } from "../../_components/closed";
import { BookingFlow } from "./_components/booking-flow";

export const dynamic = "force-dynamic";

// Step 2 of booking: one appointment type at one rooms. The left panel says
// what is being booked; the flow on the right picks a day, a time, then takes
// the patient's details.
export default async function BookTypePage({
  params,
}: {
  params: Promise<{ location: string; type: string }>;
}) {
  if (!bookingEnabled()) return <BookingClosed />;
  const { location: locationSlug, type: typeSlug } = await params;

  let location, type, practiceName;
  try {
    [location, type, practiceName] = await Promise.all([getLocation(locationSlug), getType(typeSlug), getPracticeName()]);
  } catch {
    return <BookingClosed message="Online booking is unavailable right now. Please call the rooms." />;
  }
  if (!location || !type) notFound();

  return (
    <div className="space-y-4">
      <Link href={`/book?location=${location.slug}`} className="text-sm text-text-secondary hover:text-accent-teal">
        &larr; All appointment types
      </Link>
      <div className="bg-surface-elevated border border-border-subtle rounded-xl overflow-hidden grid lg:grid-cols-[260px_1fr]">
        <aside className="p-5 border-b lg:border-b-0 lg:border-r border-border-subtle space-y-3">
          <p className="text-sm text-text-secondary">{practiceName}</p>
          <h1 className="text-xl font-semibold">{type.name}</h1>
          {type.description ? <p className="text-sm text-text-secondary">{type.description}</p> : null}
          <ul className="text-sm space-y-2">
            <li>&#9201; {type.duration_minutes} minutes</li>
            <li>&#127973; In person</li>
            <li>
              &#128205; {location.name}
              <span className="block text-text-secondary">{location.address}</span>
            </li>
            <li className="text-text-secondary">&#127760; South Africa time (SAST)</li>
          </ul>
        </aside>
        <BookingFlow
          location={{ slug: location.slug, name: location.name, address: location.address, phone: location.phone }}
          type={{ slug: type.slug, name: type.name, durationMinutes: type.duration_minutes }}
          today={localDateOf(new Date())}
        />
      </div>
    </div>
  );
}
