// Simple house mark matching the interface, for the installable app icons.
import { mkdirSync } from "node:fs";
import sharp from "sharp";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="#17345c"/>
  <g fill="none" stroke="#ffffff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M16 29L32 16L48 29V46A2 2 0 0 1 46 48H18A2 2 0 0 1 16 46Z"/>
    <path d="M27 48V33H37V48"/>
  </g>
</svg>`;

mkdirSync("public", { recursive: true });
for (const size of [192, 512]) {
  await sharp(Buffer.from(svg)).resize(size, size).png().toFile(`public/icon-${size}.png`);
  console.log(`Updated public/icon-${size}.png`);
}
