# Package 3: production results (9 December 2026)

Source: an independent read-only run of
[`../inspection-3.sql`](../inspection-3.sql) on the production project,
reported by the release lead. These are metadata and counts only: no patient
data. The raw JSON results belong in the deployment record.

| Block | Result | Meaning |
| --- | --- | --- |
| P00 preflight | **24/24 passed** | `20261206090000` will not stop on production. Every column, check, index, policy, grant and bucket setting matches what it expects. |
| P02 function code | **25/25 passed**, including the strict code and string-literal fingerprints | `20261206090200` will not stop on production. All 25 drifted functions equal the repository baseline, apart from comments and whitespace. |
| P01 direct writes, first snapshot | Captured **9 December 2026, 08:23 SAST** (06:23 UTC) | The baseline for the two-clinic-day observation |

P01, first snapshot, role `authenticated`:

| Statement | Calls |
| --- | --- |
| `patient_documents` insert | 2,112 |
| `patient_documents` rename (`original_filename` update) | 2,029 |
| `patient_documents` archive (`archived_at` update) | 29 |
| `patients` update | 2 |
| **Total** | **4,172** |

- Statistics reset: **4 June 2026, 14:03:56 UTC**.
- The total is unchanged from package 2 (R11 and R12).

## What this closes, and what it does not

- **Closed:** B-01 (package 3 preflight) and B-23 (function code). The two
  reconciliation migrations will converge on production as rehearsed.
- **Still open:** B-21. The revoke (`20261016071633`) waits for the second
  P01 snapshot, which must be taken after at least two full clinic days. It
  passes only if:
  - every `authenticated` count above is unchanged; and
  - the statistics reset time is still 4 June 2026, 14:03:56 UTC.

  If the reset time has changed, the comparison is void: take a new first
  snapshot and restart the observation. If any count has grown, stop: a
  direct writer still exists and must be found before the revoke.
- The second observation is done by ChatGPT's Supabase connection, read-only,
  with the same P01 block.
