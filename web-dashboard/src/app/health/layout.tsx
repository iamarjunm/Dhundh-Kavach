import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "System Health & Diagnostics — Dhundh Kavach",
  description:
    "Live WebSocket, Amazon Location Service map proxy, REST/Redis, and audio diagnostics.",
};

export default function HealthLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return children;
}
