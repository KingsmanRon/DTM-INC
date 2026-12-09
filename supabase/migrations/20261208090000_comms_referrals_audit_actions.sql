-- 20261208090000_comms_referrals_audit_actions.sql — enum value additions, isolated.
--
-- ALTER TYPE ... ADD VALUE must not share a transaction with a statement that
-- uses the new value (same rule as 0005/0035/0062/20261207090000). These values
-- are used only at runtime. Apply before 20261208090100 and before deploying
-- the code that writes them. See docs/hardening/06-runbook.md.

-- Patient communications (Zoom Connect outbox)
alter type audit_action add value if not exists 'sms_campaign_created';
alter type audit_action add value if not exists 'sms_campaign_approved';
alter type audit_action add value if not exists 'sms_campaign_cancelled';
alter type audit_action add value if not exists 'sms_dispatch_resolved';
alter type audit_action add value if not exists 'messaging_settings_update';
alter type audit_action add value if not exists 'communication_preferences_update';
alter type audit_action add value if not exists 'patient_date_of_birth_set';
alter type audit_action add value if not exists 'patient_sms_guardian_set';
alter type audit_action add value if not exists 'patient_sms_guardian_revoked';

-- Booking
alter type audit_action add value if not exists 'appointment_rescheduled';

-- Native referrals
alter type audit_action add value if not exists 'referral_created';
alter type audit_action add value if not exists 'referral_view';
alter type audit_action add value if not exists 'referral_status_change';
alter type audit_action add value if not exists 'referral_patient_linked';
alter type audit_action add value if not exists 'referral_document_upload';
alter type audit_action add value if not exists 'referral_document_view';
alter type audit_action add value if not exists 'referral_document_release';
alter type audit_action add value if not exists 'referrer_invitation_issued';
alter type audit_action add value if not exists 'referrer_invitation_revoked';
