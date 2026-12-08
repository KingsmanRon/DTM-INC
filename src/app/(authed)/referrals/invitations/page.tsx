import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { dateTime } from "../_lib";
import { IssueInvitation, RevokeInvitation } from "./_components/invitation-actions";

export const dynamic = "force-dynamic";

type Invitation = {
  id: string;
  referrer_name: string;
  referrer_practice: string | null;
  max_uses: number;
  uses: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

// Links reception sends to referring practices. A link is shown once, when it
// is issued; afterwards only who it was for, its uses and expiry are visible.
export default async function InvitationsPage() {
  try {
    await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }
  const supabase = await getSupabaseServer();
  const { data } = await supabase
    .from("referrer_invitations")
    .select("id, referrer_name, referrer_practice, max_uses, uses, expires_at, revoked_at, created_at")
    .order("created_at", { ascending: false })
    .limit(100)
    .returns<Invitation[]>();
  const now = Date.now();

  return (
    <div className="space-y-6 max-w-3xl">
      <Link href="/referrals" prefetch={false} className="text-sm text-text-secondary hover:text-accent-teal">← Referrals</Link>
      <div>
        <h1 className="text-2xl font-semibold mb-1">Referrer links</h1>
        <p className="text-sm text-text-secondary">
          A link lets one referring practice send referrals and letters straight into this inbox. It expires (30 days at
          most), works a set number of times and can be withdrawn. Letters it sends wait for you to check them.
        </p>
      </div>
      <IssueInvitation />
      <section className="space-y-2">
        <h2 className="section-title">Issued links</h2>
        {(data ?? []).length === 0 ? (
          <p className="card text-sm text-text-secondary">No links issued yet.</p>
        ) : (
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden text-sm">
            {(data ?? []).map((i) => {
              const live = !i.revoked_at && Date.parse(i.expires_at) > now && i.uses < i.max_uses;
              return (
                <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="min-w-0">
                    <div className="font-medium break-words">
                      {i.referrer_name}
                      {i.referrer_practice ? `, ${i.referrer_practice}` : ""}
                    </div>
                    <div className="text-xs text-text-secondary">
                      Used {i.uses} of {i.max_uses} · {i.revoked_at ? "withdrawn" : `expires ${dateTime.format(new Date(i.expires_at))}`}
                    </div>
                  </div>
                  {live ? <RevokeInvitation id={i.id} /> : <span className="text-xs text-text-secondary">Not active</span>}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
