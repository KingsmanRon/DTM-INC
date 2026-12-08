import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Refer a patient",
  description: "Secure referral link for referring practices.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

// Public shell for referring practices: no session, no staff navigation.
export default function ReferLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col">
      <header className="glass-header sticky top-0 z-30">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center justify-center gap-3">
          <Image src="/brand/logo.png" alt="" width={36} height={36} className="h-9 w-9 rounded-full object-contain" />
          <span className="font-semibold truncate heading-tight">Refer a patient</span>
        </div>
      </header>
      <main className="flex-1 max-w-3xl mx-auto w-full px-4 py-6">{children}</main>
      <footer className="border-t border-border-subtle text-xs text-text-secondary">
        <div className="max-w-3xl mx-auto px-4 py-3 flex flex-wrap gap-4 justify-between">
          <span>Referral details are kept in the practice&apos;s records system only (POPIA).</span>
          <Link href="/privacy" className="hover:text-accent-teal">Privacy notice</Link>
        </div>
      </footer>
    </div>
  );
}
