# Registered patient messages

Reception can choose one or up to 50 registered patients by name or file number. The server resolves destinations from active files, applies the announcement preference, verified guardian requirement, opt-outs and deduplication, then creates a draft. The existing doctor approval covers that immutable snapshot. Custom numbers remain doctor-only.

The doctor can give standing approval for the exact medical aid submission notice in Communication settings after MFA. The cap defaults to zero and applies practice-wide per Johannesburg day. On the patient's Documents tab, Prepare medical aid SMS opens the fixed notice. Reception checks the masked destination and explicitly confirms that the documents were submitted. Downloading a PDF never triggers a message.

The direct route accepts a patient ID and request UUID. Submission also requires the recipient-bound preview token and confirmation. The database enforces a single notice per patient per local day, the approved cap, practice budgets and outstanding credit reservations. The outbox records the actor and dispatch in the audit transaction. Contact, consent and guardian changes suppress a queued notice at claim. Queue acceptance and provider delivery appear separately in Message history.

Only this notice has standing authority. Free text, groups, closures and reopening campaigns retain doctor approval. Existing birthday, appointment and rescheduling automations retain their policies. There is no delegated admin or covering-doctor authority in this change.

## Release and rollback

Review the migration, authorisation tests and synthetic browser evidence before release. Apply the reviewed migration during a coordinated application release. The finance grants change together with the doctor's read paths. Check clinical and doctor-only reads immediately after release. No new infrastructure, secrets or public booking changes are required.

For a workflow rollback set the daily cap to zero. For an urgent stop use the existing SMS kill switch and inspect in-flight submissions through Message history. Already-submitted SMS cannot be recalled. Retain the migration and immutable history. A legacy frontend requires a compatibility fix for doctor-only reads before rollback. Avoid restoring the former financial grants.
