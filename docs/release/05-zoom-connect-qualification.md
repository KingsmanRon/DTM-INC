# Zoom Connect qualification (awaiting external qualification)

The account exists with 5 test credits. Nothing below has been run. The rules:

- Use only one number the practice owns and has authorised. Never a patient's.
- Send no medical information. The test text is fixed: "DTM test message. Please ignore."
- Buy no credits without approval.
- Webhooks stay disabled unless step 7 qualifies them. Polling settles every message without them.

This budget uses at most 2 of the 5 credits.

Run steps 1–3 from a trusted operator machine. Run steps 4–7 on **staging**:
a Supabase staging project with synthetic data and a Vercel preview with
staging variables. Never run them on production.

## 1. REST authentication

Zoom Connect → Developer Settings → REST API: create the API token. Store
`ZOOMCONNECT_EMAIL` and `ZOOMCONNECT_TOKEN` in the operator's shell for this
session only:

```bash
read -rs ZOOMCONNECT_TOKEN && export ZOOMCONNECT_TOKEN
```

## 2. Read-only balance on both documented bases (no cost)

```bash
curl -sS -w '\nHTTP %{http_code}\n' -H "email: $ZOOMCONNECT_EMAIL" -H "token: $ZOOMCONNECT_TOKEN" -H "Accept: application/json" https://www.zoomconnect.com/app/api/rest/v1/account/balance
```

```bash
curl -sS -w '\nHTTP %{http_code}\n' -H "email: $ZOOMCONNECT_EMAIL" -H "token: $ZOOMCONNECT_TOKEN" -H "Accept: application/json" https://www.zoomconnect.com/api/rest/v1/account/balance
```

Pass: HTTP 200 with `creditBalance` equal to 5. Record which base answers.
A 401 or 403 means the credentials are wrong. Fix them before going further.

## 3. Canonical endpoint

Set `ZOOMCONNECT_API_BASE` to the base that answered:

- if both answered, use the `/app/` base (the Swagger's);
- if only the other one answered, set that one.

Any other value disables SMS by design.

## 4. Cost calculation (staging, 1 credit)

DTM estimates credits as segments × `messaging_settings.credit_rates.ZA`
(default 1). On staging:

1. Turn SMS on.
2. Create a `selected_numbers` campaign with the one practice-owned number and
   the fixed text (1 segment).
3. Approve it. Approval checks the live balance and the limits.
4. Run the tick:
   ```bash
   curl -sS -H "Authorization: Bearer $STAGING_CRON_SECRET" https://<preview>/api/v1/internal/communications/tick
   ```

Pass:

- the response shows `submitted: 1`;
- the balance (step 2) drops by exactly the estimate;
- `select estimated_credits, actual_credits from sms_dispatches` agree.

If Zoom Connect charges differently, set `credit_rates` to the measured rate
**before** any real campaign.

## 5. Provider reference

```sql
select status, provider_message_id, submitted_at from public.sms_dispatches order by created_at desc limit 1;
```

Pass: `submitted`, with a non-null `provider_message_id` that matches the
message in the Zoom Connect dashboard (Reports → Sent).

## 6. Polling to a final status, and bulk latency

Wait for the next tick, or call it again. Pass: the status becomes `sent` or
`delivered`, `final_at` is set, and `provider_status` shows Zoom Connect's
value.

Record the time the tick took (`ran_at` against the request start). Campaign
completion depends on it: 17 bulk calls of 100 messages for 1,700 patients.
At 1.5 s or less per call, they fit in one tick. At 5 s, they take about 4 ticks
(20 minutes).

## 7. Delivery callback (optional, 1 credit)

Only if the owner wants delivery receipts faster than polling:

1. Set the staging callback URL to `https://<preview>/api/v1/webhooks/zoomconnect`.
2. Set the checksum secret to `ZOOMCONNECT_WEBHOOK_SECRET`.
3. Send one more test message.

Pass: a row in `sms_delivery_events` with a valid checksum, and no 4xx in the
Vercel logs.

If it fails, remove the callback URL and leave both webhook variables unset.
Polling is the qualified path.

## Result record

| Step | Result | Date | By |
| --- | --- | --- | --- |
| 2 Balance, base that answered | | | |
| 4 Credits per segment (ZA) | | | |
| 5 Provider reference recorded | | | |
| 6 Final status by polling; bulk call latency | | | |
| 7 Callback (optional) | | | |

Gate G6 (bulk SMS) stays closed until steps 2–6 pass.
