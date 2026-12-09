# How cal.com's public booking works, and what we kept

Studied 7 December 2026, public pages only: nothing was booked, no account was
created and no form was submitted on cal.com.

**Method.** REA (`github.com/morluto/rea`, v7.0.0) was cloned into `tools/rea`
(git-ignored) and built. Its browser capture (`rea capture-browser-scenario`)
was blocked by this session's command policy before it reached cal.com, so the
pages were read with a read-only scraper instead: the public profile/booking
page `cal.com/rick` (which redirects to its one event, `cal.com/rick/get-rick-rolled`)
and the signup page `app.cal.com/signup`. The flow after "pick a time" (form,
confirmation, manage link) is described from cal.com's documented, publicly
known behaviour, not from a capture.

## Screen by screen

### 1. Profile page — `cal.com/<username>`
- Avatar, name, short bio, then a list of **event types** (one card each:
  title, duration, location icon).
- A profile with one event type skips the list and opens it directly (that is
  what `cal.com/rick` does).

### 2. Event page — `cal.com/<username>/<event-slug>`
Three columns on desktop, stacked on a phone:

| Left: what | Middle: when | Right: which time |
|---|---|---|
| Host avatar and name | Month grid, **Sunday first**, "Today" marker | Heading "Available times for Tuesday, December 8, 2026" |
| Event title, description | Days with free time are bold and clickable; the rest are greyed | Vertical list of start times (`3:40am`, `3:50am`, ...) |
| Duration chip (`10m`) | Previous/next month arrows | 12h/24h toggle |
| Location ("Link meeting", "In person", phone) | | |
| Visitor's time zone (detected, `America/New York`), changeable | | |

- A view switcher offers **month**, **week** and **column** views.
- On load, the first day with free time is preselected and its times shown.
- Slot spacing follows the event's duration (here 10 minutes → 10-minute steps)
  unless the host sets a different interval.
- Times are shown in the visitor's time zone; the host's availability is stored
  in the host's zone.

### 3. Booking form (after a time is clicked)
- Summary of the chosen time stays visible; a **Back** link returns to the calendar.
- Fields: name, email (required), optional notes, "add guests"; hosts can add
  custom questions (phone, radio, checkbox...).
- Terms/privacy line, then **Confirm**.

### 4. Confirmation — `cal.com/booking/<uid>`
- "This meeting is scheduled" with a check mark.
- What / When / Who / Where table, "add to calendar" (Google, Outlook, ICS).
- **Reschedule** and **Cancel** links, also sent by email. The `<uid>` in the
  URL is an unguessable booking id: the only credential the guest needs.

### 5. Signup — `app.cal.com/signup`
- Headline "Claim cal.com/you" ("Free for individuals").
- Buttons: Continue with Google, Continue with Microsoft, Continue with Email,
  Continue with SAML; terms + privacy + DPA line under them.
- Email path asks for username (the public URL), email and password; then an
  onboarding wizard (name, time zone, connect calendar, set availability).

### How free times are worked out (cal.com model)
`free = availability windows (per weekday, host zone)
       − date overrides / out-of-office
       − existing bookings (and connected-calendar busy times)
       − minimum notice, buffers, booking-window limit`,
then sliced into slots of the event length.

## What we built for the practice, and why it differs

| cal.com | DTM practice booking | Why |
|---|---|---|
| Many hosts, one URL each | One doctor; **rooms** (Sebokeng, Fountain) replace the username | Single-doctor practice; the place matters more than the person |
| Video / phone / in-person per event | **In person only** | Practice appointments, no calls or online consults |
| Event types | Appointment types: new consultation (30), follow-up (15), post-op review (15), pre-op assessment (30) | Seeded; edit in `appointment_types` |
| Visitor's time zone | Always **SAST** (Africa/Johannesburg, no DST) | Patients come to the rooms |
| Sunday-first calendar | **Monday-first** | South African convention |
| Name + email required | Name + **cellphone** required, email optional, "been here before?" | Patients are reached by SMS; email is secondary |
| Email confirmation | **SMS via Zoom Connect** + email via **Resend** if given | Practice's chosen channels |
| Signup / host accounts | None for patients; staff use the existing EHR login | No patient portal (POPIA data minimisation) |
| Date overrides | **Blocked days** (theatre, leave, holidays) by reception | Same idea, practice wording |
| Calendar sync | Not built | The EHR is the source of truth |
| Reschedule link | **Cancel link**; rebooking is a fresh pick | Simpler, same outcome |
| Overlap check in app code | Postgres **exclusion constraint** | Two patients cannot win the same slot |

Screens: `/book` (choose rooms and type) → `/book/<rooms>/<type>` (calendar,
times, details, confirmation) → `/book/manage/<token>` (view or cancel).
Reception: `/appointments`. Bulk SMS: `/messages`. Setup: [README](./README.md).
