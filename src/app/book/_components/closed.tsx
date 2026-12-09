export function BookingClosed({ message }: { message?: string }) {
  return (
    <section className="card mx-auto mt-4 max-w-lg space-y-4" aria-labelledby="booking-title">
      <h1 id="booking-title" className="text-2xl heading-tight font-semibold">Book by phone</h1>
      <p className="text-text-secondary">{message ?? "Online booking is currently unavailable. Call Dr Mtshali’s rooms to arrange your visit."}</p>
      <div className="border-t border-border-subtle pt-4 space-y-2">
        <p className="text-sm">Nkanyezi Private Hospital, Sebokeng</p>
        <a className="btn-primary" href="tel:+27164203160">Call 016 420 3160</a>
      </div>
    </section>
  );
}
