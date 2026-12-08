import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Book an appointment",
  description: "Book an in-person appointment at Dr Mtshali's rooms.",
};

// Public, patient-facing shell: no session, no staff navigation.
export default function BookLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col">
      <header className="glass-header sticky top-0 z-30">
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center justify-center">
          <Link href="/book" className="press flex items-center gap-3 min-w-0">
            <Image src="/brand/logo.png" alt="" width={36} height={36} className="h-9 w-9 rounded-full object-contain" />
            <span className="font-semibold truncate heading-tight">Book an appointment</span>
          </Link>
        </div>
      </header>
      <main className="flex-1 max-w-5xl mx-auto w-full px-4 py-6">{children}</main>
      <footer className="border-t border-border-subtle text-xs text-text-secondary">
        <div className="max-w-5xl mx-auto px-4 py-3 flex flex-wrap gap-4 justify-between">
          <span>Your details are used only to manage your appointment (POPIA).</span>
          <Link href="/privacy" className="hover:text-accent-teal">Privacy notice</Link>
        </div>
      </footer>
    </div>
  );
}
