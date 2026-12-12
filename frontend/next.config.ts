import type { NextConfig } from "next";
import { SECURITY_HEADERS } from "./src/lib/security-headers";

const nextConfig: NextConfig = {
  async headers() {
    // vinext's "/:path*" does not match "/" (Next.js's does), so "/" has its own rule.
    return [
      { source: "/", headers: [...SECURITY_HEADERS] },
      { source: "/:path*", headers: [...SECURITY_HEADERS] },
    ];
  },
};

export default nextConfig;
