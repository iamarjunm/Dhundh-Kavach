import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Static export for S3 + CloudFront. The dashboard is a client-side app:
  // the only server routes are placeholder-audio fallbacks, and every real
  // clip is already a static file under public/voice. Unset for local dev,
  // where those fallbacks still work.
  ...(process.env.STATIC_EXPORT ? { output: "export" as const } : {}),
  transpilePackages: ["@dhundh-kavach/shared"],
  outputFileTracingRoot: path.join(__dirname, "..", ".."),
  env: {
    NEXT_PUBLIC_WSS_URL:
      process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || "ws://localhost:8080",
    NEXT_PUBLIC_AMAZON_LOCATION_MAP_NAME:
      process.env.NEXT_PUBLIC_AMAZON_LOCATION_MAP_NAME ||
      process.env.AMAZON_LOCATION_MAP_NAME ||
      "dhundh-kavach-map",
    NEXT_PUBLIC_AMAZON_LOCATION_API_KEY:
      process.env.NEXT_PUBLIC_AMAZON_LOCATION_API_KEY ||
      process.env.AMAZON_LOCATION_API_KEY ||
      "",
    NEXT_PUBLIC_AMAZON_LOCATION_REGION:
      process.env.NEXT_PUBLIC_AMAZON_LOCATION_REGION ||
      process.env.AMAZON_LOCATION_REGION ||
      "ap-southeast-2",
    NEXT_PUBLIC_MAP_STYLE_URL:
      process.env.NEXT_PUBLIC_MAP_STYLE_URL ||
      process.env.MAP_STYLE_URL ||
      process.env.AMAZON_LOCATION_STYLE_URL ||
      "",
    NEXT_PUBLIC_REST_BASE_URL:
      process.env.NEXT_PUBLIC_REST_BASE_URL || process.env.REST_BASE_URL || "",
  },
};

export default nextConfig;
