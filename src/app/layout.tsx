import "./globals.css";
import type { Metadata, Viewport } from "next";
import { SwRegister } from "./sw-register";
import { RouterCommitGuard } from "./router-commit-guard";
import { Branding } from "@/lib/branding";
import { IOSInstallBanner } from "@/components/IOSInstallBanner";
import { AndroidInstallButton } from "@/components/AndroidInstallButton";

export const metadata: Metadata = {
  title: Branding.appTitle,
  description: Branding.appDescription,
  applicationName: Branding.appName,
  robots: { index: false, follow: false, nocache: true },
  // manifest is auto-generated from src/app/manifest.ts and served at /manifest.webmanifest.
  icons: {
    icon: [
      { url: "/icons/favicon.ico", sizes: "any" },
      { url: "/icons/favicon-192x192.png", type: "image/png", sizes: "192x192" },
      { url: "/icons/favicon-512x512.png", type: "image/png", sizes: "512x512" },
    ],
    apple: { url: "/icons/apple-touch-icon.png", sizes: "180x180" },
  },
  // iOS ignores the web manifest for home-screen pins, so these meta tags
  // are what give us standalone launch + the correct icon (not a screenshot)
  // + the right title under the icon.
  appleWebApp: {
    capable: true,
    title: Branding.appName,
    statusBarStyle: "black-translucent",
  },
};

export const viewport: Viewport = {
  themeColor: "#050A16",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-ZA">
      <body>
        {children}
        <SwRegister />
        <RouterCommitGuard />
        <IOSInstallBanner />
        <AndroidInstallButton />
      </body>
    </html>
  );
}
