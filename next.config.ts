import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  // The development badge sat on top of the Home button on phones. Errors still show.
  devIndicators: false,
  // This folder is the project root (another package-lock.json exists higher up on this PC).
  outputFileTracingRoot: process.cwd(),
  // Native and database packages run as normal Node modules on the server.
  serverExternalPackages: ["@prisma/client", "nodemailer", "sharp"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default config;
