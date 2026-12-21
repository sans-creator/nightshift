import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import "./globals.css";

// Geist and Geist Mono (SIL OFL 1.1, see fonts/README.md), self-hosted by next/font: no font requests leave the site
// and the build needs no network.
const sans = localFont({ src: "./fonts/geist-latin.woff2", weight: "400 600", variable: "--font-sans", display: "swap" });
const mono = localFont({ src: "./fonts/geist-mono-latin.woff2", weight: "400 600", variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  title: "Dependency Night Shift · morning report",
  description: "What an unattended night of dependency upgrades, Tirion fixes and Sonar clean-up produced, straight from the run's evidence.",
};

export const viewport: Viewport = { themeColor: "#0a0a0b", colorScheme: "dark" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
