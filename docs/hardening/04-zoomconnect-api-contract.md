# Zoom Connect REST API: verified contract

Status: verified 2026-12-08 against the sources below, but not yet against
the live API. Owner: the communications outbox (`src/lib/notify/`).

## Sources and how they were read

From this environment, zoomconnect.com refuses automated fetches (the
sandbox proxy and the scraping service both got 403s). So the official pages
were read through search-engine copies of those pages and Zoom Connect's own
Swagger export (the "interactive API", published as an Apidog project titled
"www.zoomconnect.com"):

| Source | What it gave |
| --- | --- |
| zoomconnect.com/app/interactive-api (Swagger UI; indexed copy) | `WebServiceSendSmsResponses { sendSmsResponses: [{ error, messageId }] }`, `WebServiceSendSmsResponse { error, messageId }` |
| Swagger export (kteelpmely.apidog.io) | base `https://www.zoomconnect.com/app/api/rest/v1`; `POST /sms/send-bulk` request and response; documented codes 200, 201, 401, 403, 404; `GET /messages/all` → `WebServiceMessages`; `WebServiceMessage`; `RestErrorDTO`; `/account/balance` |
| zoomconnect.com/app/code-snippets (indexed copy) | headers `email` and `token`; JSON body; sample URL `https://www.zoomconnect.com/api/rest/v1/sms/send-bulk` (**no `/app/`**) |
| zoomconnect.com/app/ai (indexed copy) | base `http://zoomconnect.com/app/api/rest/v1` |
| zoomconnect.com/api (indexed copy) | delivery-report and reply callback parameters; checksum algorithm and worked example |

**Before SMS is switched on in production**, someone with a browser and the
Zoom Connect login must confirm the items marked *unverified* below, using
the read-only check in the runbook (`GET /account/balance`). That call sends
no SMS and costs nothing.

## Base URL

The Swagger, its export and the AI page use `/app/api/rest/v1`; the
code-snippets page uses `/api/rest/v1`. DTM's earlier adapter used the
second form.

Decision: the default is the Swagger's `https://www.zoomconnect.com/app/api/rest/v1`.
`ZOOMCONNECT_API_BASE` may select the other documented base and nothing
else. Any other value turns SMS off (`invalid_base_url`), so a mistyped
variable can never send the credentials to another host. Requests also use
`redirect: "error"`, so a redirect cannot replay the credentials either.

*Unverified:* whether both bases are live. The read-only balance check
settles it.

## Authentication

Headers `email: <account email>` and `token: <REST API token>` on every
request (Developer Settings → REST API). A bad or missing credential returns
401 or 403. Errors use `RestErrorDTO { code, status, message, developerMessage, moreInfoUrl }`.

## Sending: `POST /sms/send-bulk`

Request (`WebServiceSendSmsRequests`):

```json
{ "sendSmsRequests": [ { "recipientNumber": "+27…", "message": "…", "dataField": "<dispatch id>" } ] }
```

Optional fields DTM deliberately does **not** use:

- `campaign`
- `dateToSend` and `defaultDateToSend`: provider-side scheduling would put the
  message beyond DTM's cancellation and stale-reminder controls.
- `messagesPerMinute`

Response, 200 or 201 (`WebServiceSendSmsResponses`):

```json
{ "sendSmsResponses": [ { "messageId": "…", "error": null } ] }
```

One element per request element, in request order. **HTTP 200 does not mean
every message was accepted.** Each element is judged on its own:

| Element | DTM outcome |
| --- | --- |
| `messageId` present, no `error` | `submitted` |
| `error` present, no `messageId` | `rejected` (final) |
| `error` explicitly says credit is insufficient/exhausted | `released` (`insufficient_credits:message`), and the worker halts `insufficient_credits` |
| both present | `unknown`: reconcile |
| neither present | `unknown`: reconcile |
| array missing, not an array, or wrong length; body not JSON | every message `unknown` |

Whole-request failures:

| Response | DTM outcome |
| --- | --- |
| 401 / 403 | all `released`; halt `auth` |
| 429 | all `released`; halt `rate_limited` |
| 402, or a 4xx whose `code` or message explicitly says credit is insufficient | all `released` (`insufficient_credits:http_<status>[:<code>]`); halt `insufficient_credits` |
| other 4xx | all `needs_review` (`http_<status>[:<code>]`); halt `provider_rejected`. Not retried, not failed: the doctor requeues or marks failed |
| 5xx | all `unknown` |
| timeout (15 s, ours) or dropped connection | all `unknown` |

Only the HTTP status and the `RestErrorDTO.code` (a short token; anything
with spaces or a run of 6+ digits is dropped) are stored in `last_error`.
Message text is used to classify and then discarded.

*Unverified:* how Zoom Connect reports insufficient credit. Neither the
Swagger nor the snippets document it. DTM handles it as an HTTP 402, as a
4xx `RestErrorDTO` whose message mentions credit, and as a per-message
`error`, and checks the balance before campaigns are approved.

Zoom Connect documents no idempotency key, request timeout or rate limit.
DTM never retries a submission whose outcome is unknown. It looks the
message up instead (below).

## Reconciliation and status

- `GET /messages/all?dataField=<id>&type=OUTBOUND&page=0&pageSize=10` returns
  `WebServiceMessages { webServiceMessages: [WebServiceMessage], page, pageSize, totalElements, totalPages }`.
  DTM matches `userDataField === <dispatch id>` exactly and does not trust
  the server-side filter alone. Zoom Connect does not document that an
  empty search proves a message was never accepted (its index can lag a
  send that timed out), so a miss is never treated as "not sent". The first
  miss checks again 10 minutes later; the second moves the message to
  `needs_review`, where the doctor checks the Zoom Connect dashboard and
  either sends it once more or marks it as not sent. Nothing is resent
  automatically, so a duplicate SMS or charge needs a human decision.
- `GET /messages/{messageId}` returns `WebServiceMessage { messageId, messageStatus, creditCost, userDataField, toNumber, … }`.
- `GET /account/balance` returns `{ creditBalance }`.

Status values seen in the documentation, as read in the earlier
investigation (`01-investigation-report.md` §6):

- `SCHEDULING`, `SCHEDULED`, `UNKNOWN`
- `SENT`
- `DELIVERED`
- `FAILED`, `FAILED_REFUNDED`, `FAILED_OPTOUT`

The Swagger types `messageStatus` as a free string. The adapter passes
`SENT`, `DELIVERED` and the three `FAILED*` values through, and maps
everything else, including `UNKNOWN`, to `PENDING` (not final).

*Unverified:* that this list is complete.

## Delivery reports (callbacks)

Configured in Zoom Connect as a URL and, optionally, a custom header such as
`Authorization: Bearer …`. DTM's URL is `/api/v1/webhooks/zoomconnect`.

- Parameters: `nonce`, `status`, `messageId`, `checksum`, `nonce-date`
  (`yyyyMMddHHmmss`, an expiry stamp). Reply callbacks add `from`,
  `repliedToMessageId`, `message`, `date`, `campaign` and `dataField`.
- Checksum: HMAC-SHA1 with the account's shared secret, computed over every
  other parameter sorted by name and joined as `k=v&…`, with values not
  URL-encoded.
- DTM's handling:
  - verifies the checksum in constant time, and the custom header if one is
    configured;
  - rejects reports more than one hour past their expiry;
  - uses `zoomconnect:<nonce>` as the event key, so a re-delivered report
    changes nothing;
  - applies statuses only forwards;
  - answers 503 when its database is unavailable, so Zoom Connect retries.

**Finding:** the worked example on zoomconnect.com/api documents the exact
string to hash, and DTM reproduces it byte for byte. Its published digest
(`9d0e933a…`) is not the HMAC-SHA1 of that string with the key `secret`.
DTM gets `a8feae2b…`, and about 4,000 variants (encodings, separators,
parameter subsets, key case) did not reproduce it either. So:

- Delivery reports are treated as an optimisation. Polling
  (`GET /messages/{id}`, 30 minutes after submission) remains the source of
  truth.
- If DTM's construction is wrong, real reports are rejected with 401. That
  fails safe: no forged report is accepted, and polling still settles every
  message.
- Staging check: point a Zoom Connect test account at the staging webhook
  and confirm one report is accepted
  (`sms_delivery_events.source = 'webhook'`). Ask Zoom Connect support to
  correct the example.

## Adding a provider (e.g. SMSPortal)

The worker, the resolver, the database and the UI use only
`src/lib/notify/sms-provider.ts`:

- `submit`, `findByReference`, `getMessage` and `getBalance`;
- the four outcomes;
- the halts;
- the canonical statuses.

A second provider needs:

1. An adapter that implements `SmsProvider`, with its own error mapping and
   tests like `zoomconnect.test.ts`.
2. A delivery-report route that verifies that provider's signature and calls
   `apply_sms_status` with canonical statuses.
3. A selection in `getSmsProvider()` (`src/lib/notify/runner.ts`).
4. `provider` passed into `record_sms_results`. `sms_dispatches.provider`
   already exists. Also change the unique key on `provider_message_id` to
   `(provider, provider_message_id)` in `apply_sms_status`, because two
   providers' message ids can collide.

## Qualification

`src/lib/notify/zoomconnect.test.ts` (37 tests),
`src/lib/notify/zoomconnect-webhook.test.ts` and
`src/lib/notify/outbox.test.ts` cover:

- partial acceptance;
- 200 with errors;
- malformed and short responses;
- 401/403 authentication failures;
- 402, 4xx and per-message insufficient credit;
- 429 and 5xx;
- timeouts and dropped connections;
- adapter crashes mid-dispatch, and a failed result recording (no resend in
  either case);
- reconciliation found, not found and unavailable;
- non-final polled statuses;
- base-URL allowlisting;
- scrubbing of numbers and credentials from stored errors.

Every test uses mocked `fetch` and synthetic numbers. No SMS was sent during
qualification.
