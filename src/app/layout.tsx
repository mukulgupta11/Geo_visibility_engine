import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pilgrim AI Search Intelligence — GEO/AEO Visibility Engine",
  description: "Consumer signal discovery, content intelligence, and AI share-of-voice tracking for Pilgrim Hair Care.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
