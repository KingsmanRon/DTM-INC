export function BookingClosed({ message }: { message?: string }) {
  return (
    <div className="card max-w-xl space-y-2">
      <h1 className="text-xl font-semibold">Online booking is not available</h1>
      <p className="text-text-secondary text-sm">
        {message ?? "Please call the rooms to make an appointment."}
      </p>
      <p className="text-sm">
        Nkanyezi Private Hospital, Sebokeng: <a className="text-accent-teal" href="tel:+27164203160">016 420 3160</a>
      </p>
    </div>
  );
}
