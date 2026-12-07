# Practice appointment booking and patient SMS

In-person appointments at the doctor's rooms, booked by patients online;
confirmations by SMS (Zoom Connect) and email (Resend); bulk SMS for reception.
Design notes: [calcom-study.md](./calcom-study.md).

## What it does

| Who | Where | What |
|---|---|---|
| Patient | `/book` | Choose rooms (only shown when more than one is open) and appointment type |
| Patient | `/book/<rooms>/<type>` | Month calendar → free times → name, cellphone, optional email, "been here before?", consent → booked. SMS (and email) confirmation with a cancel link and an add-to-calendar file |
| Patient | `/book/manage/<token>` | See the appointment (first name only), cancel it, or pick another time |
| Doctor, staff | `/appointments` | Day list with type, rooms, cellphone, new/existing, SMS status and a link to a matching patient file; cancel (optionally SMS the patient); block days (theatre, leave, holidays) |
| Doctor, staff | `/messages` | Bulk SMS to: patients booked on a day (reminders), all active patients, or pasted numbers. Fill-ins `{first_name} {date} {time} {rooms} {reference}`, part counter, preview before send, sent log |

Rules (in `src/lib/booking/slots.ts`, re-checked by `book_appointment()`):
slots step by the appointment length from each consulting window's start;
at least 2 hours' notice; up to 60 days ahead; no slot on a blocked day; no two
booked appointments overlap, across all rooms (database exclusion constraint);
at most two upcoming bookings per cellphone number.

## Go-live steps

1. **Apply the migrations**, in order (Supabase SQL editor or `supabase db push`):
   - `supabase/migrations/20261207090000_booking_audit_actions.sql`
   - `supabase/migrations/20261207090100_practice_booking.sql`
2. **Set the consulting hours.** The seed gives the Sebokeng rooms weekdays
   08:00–13:00 and 14:00–16:00. Replace with the doctor's real sessions, e.g.:
   ```sql
   delete from practice_hours where location_id = (select id from booking_locations where slug = 'sebokeng');
   insert into practice_hours (location_id, iso_weekday, opens_at, closes_at)
   select id, 1, '09:00', '12:00' from booking_locations where slug = 'sebokeng';  -- Monday morning
   ```
   The Fountain rooms start **inactive**. Add their hours, then
   `update booking_locations set active = true where slug = 'fountain';`
3. **Check the appointment types** in `appointment_types` (names, lengths,
   descriptions); set `active = false` on any the practice doesn't offer online.
4. **Zoom Connect** (zoomconnect.com → Developer Settings → REST API): set
   `ZOOMCONNECT_EMAIL` and `ZOOMCONNECT_TOKEN` in Vercel (Sensitive). Without
   them bookings still work and reception sees "SMS not set up".
5. **Resend**: verify the sending domain in Resend, then set `RESEND_API_KEY`,
   `BOOKING_EMAIL_FROM` and optionally `BOOKING_EMAIL_REPLY_TO`.
6. Make sure `NEXT_PUBLIC_SITE_URL` (or `NEXT_PUBLIC_APP_URL`) is the public
   address: it is used in the SMS/email cancel links.
7. Set `BOOKING_ENABLED=true` and redeploy. Book a test appointment on your own
   cellphone, cancel it from the SMS link, then cancel one from `/appointments`.

## Privacy and security (POPIA)

- Patients give the minimum: name, cellphone, optional email, new/existing.
  The form asks them not to include medical details. No ID number is collected.
- The public pages use the service role only through `security definer`
  functions granted to `service_role`; the service role cannot read the
  `appointments` table directly, and the free-times endpoint returns start
  times only.
- The cancel link carries a random 256-bit token; only its SHA-256 is stored.
  The manage page shows the first name only.
- Appointments, blocked days and the SMS log are readable by doctor and staff
  only (RLS); admin cannot see them. Nobody can write the tables directly.
- Every booking, cancellation, blocked-day change and bulk send is in the
  hash-chained audit log, with references and counts, not patient details.
- Bulk SMS: use it for information patients expect (reminders, closures). Direct
  marketing needs opt-in consent (POPIA s.69); the composer says so.
- The public booking endpoints have a per-instance throttle and a honeypot
  field; the database caps upcoming bookings per number.

## Files

| Area | Files |
|---|---|
| Database | `supabase/migrations/20261207090000_booking_audit_actions.sql`, `20261207090100_practice_booking.sql` |
| Free-time engine | `src/lib/booking/slots.ts` (+ tests) |
| Booking server code | `src/lib/booking/data.ts`, `messages.ts`, `phone.ts`, `rate-limit.ts`, `src/lib/validation/booking.ts` |
| Messaging | `src/lib/notify/zoomconnect.ts`, `resend.ts`, `sms-text.ts`, `recipients.ts`, `config.ts` |
| Public API | `src/app/api/v1/public/booking/{availability,appointments,manage/[token]/cancel}` |
| Staff API | `src/app/api/v1/appointments/{[id]/cancel,closures}`, `src/app/api/v1/messages/sms` |
| Pages | `src/app/book/**`, `src/app/(authed)/appointments`, `src/app/(authed)/messages` |
