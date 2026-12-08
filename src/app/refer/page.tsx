import { ReferralIntake } from "./_components/referral-intake";

export const dynamic = "force-dynamic";

// /refer#<token>: the link reception sends to a referring practice. The token
// stays in the fragment, which browsers never send to a server; the page posts
// it to the intake APIs in request bodies.
export default function ReferPage() {
  return <ReferralIntake />;
}
