import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

const AUDIO_ALLOWLIST = new Set([
  "HARD_BRAKE_AHEAD",
  "FOG_PILEUP_RISK",
  "GENERIC_HAZARD",
]);

function normalizeTrackId(rawTrack: string): string {
  const withoutExt = rawTrack.replace(/\.mp3$/i, "").trim().toUpperCase();
  return AUDIO_ALLOWLIST.has(withoutExt) ? withoutExt : "GENERIC_HAZARD";
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ track: string }> }
) {
  const { track } = await context.params;
  const safeTrackId = normalizeTrackId(track || "");
  const audioDir = path.resolve(process.cwd(), "..", "shared", "assets", "audio");
  const primaryPath = path.join(audioDir, `${safeTrackId}.mp3`);
  const fallbackPath = path.join(audioDir, "GENERIC_HAZARD.mp3");

  try {
    const data = await readFile(primaryPath);
    return new NextResponse(data, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "public, max-age=3600",
        "X-Audio-Track": safeTrackId,
      },
    });
  } catch {
    try {
      const fallbackData = await readFile(fallbackPath);
      return new NextResponse(fallbackData, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Cache-Control": "public, max-age=3600",
          "X-Audio-Track": "GENERIC_HAZARD",
        },
      });
    } catch {
      return NextResponse.json(
        { error: "Audio asset unavailable" },
        { status: 404 }
      );
    }
  }
}
