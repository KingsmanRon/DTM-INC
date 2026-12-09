import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { NewReferralForm } from "./_components/new-referral-form";

export const dynamic = "force-dynamic";

export default async function NewReferralPage() {
  try {
    await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }
  return (
    <div className="space-y-4 max-w-3xl">
      <Link href="/referrals" prefetch={false} className="text-sm text-text-secondary hover:text-accent-teal">← Referrals</Link>
      <h1 className="text-2xl font-semibold">Record a referral</h1>
      <p className="text-sm text-text-secondary">
        For a referral that was phoned in, emailed or handed in. Attach the letter on the next page.
      </p>
      <NewReferralForm />
    </div>
  );
}
