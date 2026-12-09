# Cost assessment

The variable cost of this work is SMS credit. Infrastructure cost is negligible
on the current plans. All figures below are in **Zoom Connect credits**. The
rand price per credit depends on the practice's Zoom Connect bundle and is
**not verified here**: read it from the latest Zoom Connect invoice and
multiply. No services were purchased.

## Credits per message

These lengths were measured with DTM's own templates and segment counter
(`smsLength`), using a 24-character practice name, a 7-letter first name and a
production-length manage link. A GSM-7 SMS is 160 characters, or 153 per part
when the text is split. One part costs one credit for South Africa
(`messaging_settings.credit_rates` default `{"ZA": 1}`).

| Message | Characters | Parts (credits, ZA) |
| --- | --- | --- |
| Booking confirmation (with the manage link) | 267 | 2 |
| Appointment reminder | 151 | 1 |
| Appointment moved | 130 | 1 |
| Cancelled by the practice | 168 | 2 |
| Birthday (default template) | ~75 | 1 |
| Campaign | shown before approval | `segments × rate`, per recipient |

An emoji or a non-GSM character (for example a curly apostrophe) switches the
message to UCS-2 (70/67 characters per part). The composer shows this before
approval.

**Neighbouring countries:** numbers from BW, LS, SZ, NA, ZW and MZ are accepted
and stored. Until a doctor adds that country's rate to `credit_rates` (from
Zoom Connect's rate card), they are refused at queue time and counted as
"unsupported", never sent at an unknown price.

## Monthly estimate (formula)

```
credits/month ≈ 2 × online bookings
              + 1 × reminders   (appointments × reminder offsets, when enabled)
              + 1 × moves        + 2 × practice cancellations
              + 1 × birthdays    (opted-in patients ÷ 12, when enabled)
              + campaign credits (each approved by the doctor)
```

Example: 400 bookings, 400 reminders, 40 moves, 20 cancellations, 30 birthdays
and one 1,500-patient closure notice (1 part) come to
`800 + 400 + 40 + 40 + 30 + 1,500 = 2,810` credits, under the default
`monthly_credit_limit` of 3,000. That closure notice is larger than the default
`daily_credit_limit` (300), though: approval refuses it until the doctor raises
the daily limit, so a notice is never trickled out over several days. Set the
limits to the practice's real volumes before switching SMS on.

## Spend controls (all enforced in the database)

| Control | Default | Effect when reached |
| --- | --- | --- |
| `sms_enabled` | `false` | Nothing is sent. |
| `daily_credit_limit` | 300 | The worker stops claiming; queued messages wait for the next day (practice time). |
| `monthly_credit_limit` | 3,000 | Same, until the next month or until a doctor raises the limit. |
| `max_campaign_credits` | 2,500 | A larger campaign cannot be approved. |
| `daily_credit_limit` at approval | 300 | A campaign larger than one day's allowance cannot be approved. |
| `public_confirmations_per_day` | 150 | Over a rolling 24 h, further booking confirmations are not queued (the booking itself stands; reception sees "capped"). |
| `confirmations_per_number_per_day` | 3 | Same, per cellphone. |
| `low_credit_threshold` | 200 | Warning on `/messages` (from `GET /account/balance`). |
| Approval balance check | n/a | A campaign larger than the provider balance cannot be approved. |

Worst-case abuse of the public booking form is bounded by
`public_confirmations_per_day × 2` = **300 credits a day**.

## Infrastructure

- Tick: 288 calls a day from pg_cron/pg_net (about 8,640 a month), each a
  short Vercel function run. This is well inside the Vercel and Supabase
  allowances on their current plans. Verify against the practice's plan.
- Rate-limit and dispatch rows: a few thousand small rows a month.
- Referral documents: up to 10 MB each in the existing private bucket and S3
  backup. Volume follows the referral count; the per-referral file limits
  apply.
- New dependency: `libphonenumber-js` (MIT, no runtime service).
- ACCESS: no longer required. If the practice stops using it, its cost goes.
