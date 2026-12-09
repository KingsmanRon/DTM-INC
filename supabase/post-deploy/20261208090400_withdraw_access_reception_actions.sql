-- post-deploy/20261208090400_withdraw_access_reception_actions.sql — POST-DEPLOY.
-- Not in migrations/ on purpose: `supabase db push` must not apply it before
-- the new app is deployed. Run it by hand (docs/hardening/08-runbook.md).
--
-- Apply only after the app version that uses the native referral inbox
-- (/referrals) is live: from here on reception accepts and declines every
-- referral, ACCESS ones included, through transition_referral /
-- link_referral_patient. The ACCESS-only functions stay defined (history,
-- rollback) but no API role may call them. access_referral_inbox and its rows
-- are untouched.
--
-- Rollback: grant execute on the two functions to authenticated again.

begin;

revoke all on function public.accept_access_referral(uuid, uuid, public.referrer_type)
  from public, anon, authenticated, service_role;
revoke all on function public.decline_access_referral(uuid, text)
  from public, anon, authenticated, service_role;

commit;
