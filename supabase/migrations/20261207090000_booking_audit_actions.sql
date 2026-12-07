-- 20261207090000_booking_audit_actions.sql — enum value additions, isolated.
--
-- Same rule as 0005/0035/0062: ALTER TYPE ... ADD VALUE must not share a
-- transaction with a statement that uses the new value. These values are used
-- only at runtime (through write_audit_entry_atomic), never in a migration.
--
-- They back the POPIA trail for practice appointment booking and patient SMS
-- (docs/booking/README.md):
--   appointment_booked       a patient booked online, or reception booked
--   appointment_cancelled    the patient (manage link) or the practice cancelled
--   practice_closure_change  reception blocked or reopened days for booking
--   sms_broadcast_sent       doctor/staff sent a bulk SMS through Zoom Connect
--
-- Apply BEFORE 20261207090100_practice_booking.sql and before deploying the
-- code that writes these actions.

alter type audit_action add value if not exists 'appointment_booked';
alter type audit_action add value if not exists 'appointment_cancelled';
alter type audit_action add value if not exists 'practice_closure_change';
alter type audit_action add value if not exists 'sms_broadcast_sent';
