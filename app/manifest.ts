import type { MetadataRoute } from "next";

/** Lets people add KodiRent to their home screen and open it like an app. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "KodiRent",
    short_name: "KodiRent",
    description: "Manage rent, M-Pesa payments, repairs, and property details in one place.",
    start_url: "/",
    display: "standalone",
    background_color: "#f5f7fb",
    theme_color: "#f5f7fb",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
