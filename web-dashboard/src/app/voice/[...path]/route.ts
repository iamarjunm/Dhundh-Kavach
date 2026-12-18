import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

function resolvePlaceholderForClip(clipKey: string): string {
  if (clipKey.startsWith("hz_crash_")) return "FOG_PILEUP_RISK.mp3";
  if (clipKey.startsWith("hz_brake_")) return "HARD_BRAKE_AHEAD.mp3";
  return "GENERIC_HAZARD.mp3";
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ path: string[] }> }
) {
  const { path: segments } = await context.params;
  const lastSegment = (segments?.[segments.length - 1] || "GENERIC_HAZARD.mp3")
    .replace(/[^a-zA-Z0-9._-]/g, "");
  const clipKey = lastSegment.replace(/\.mp3$/i, "");
  const audioDir = path.resolve(process.cwd(), "..", "shared", "assets", "audio");

  const candidates = [
    path.join(audioDir, `${clipKey}.mp3`),
    path.join(audioDir, resolvePlaceholderForClip(clipKey)),
    path.join(audioDir, "GENERIC_HAZARD.mp3"),
  ];

  for (const filePath of candidates) {
    try {
      const data = await readFile(filePath);
      return new NextResponse(data, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Cache-Control": "public, max-age=3600",
          "X-Clip-Key": clipKey,
        },
      });
    } catch {
      // try next fallback
    }
  }

  return NextResponse.json({ error: "Voice clip unavailable" }, { status: 404 });
}
