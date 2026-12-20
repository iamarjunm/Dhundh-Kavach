import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Dhundh Kavach — Fog Control Room",
  description:
    "Real-time V2V fog hazard monitoring and simulation dashboard for Dhundh Kavach.",
  icons: { icon: "/logo.png", apple: "/logo.png" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
