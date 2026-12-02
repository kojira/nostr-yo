import { defineConfig } from "vite";
import { nip5aManifest } from "@napplet/vite-plugin";

export default defineConfig({
  build: {
    // Vite's module-preload polyfill calls fetch; a single inlined entry needs none.
    modulePreload: { polyfill: false },
    // Inline every asset (the Yo logo) so dist/index.html is self-contained.
    assetsInlineLimit: 1024 * 1024,
    target: "es2022",
  },
  preview: { cors: { origin: "*" } },
  server: {
    // Paja loads the dev page in an opaque-origin sandbox (Origin: null).
    cors: { origin: "*" },
    // Shared protocol core and stylesheet live in the Web variant (../src, ../web).
    fs: { allow: [".."] },
  },
  plugins: [
    nip5aManifest({
      nappletType: "nostr-yo",
      title: "Yo! on Nostr",
      description: "Send just \"Yo!\" on Nostr: pick a follow and Yo, Yo back from your inbox, and Yo again from your sent history. The shell signs and routes.",
      requires: ["identity", "outbox"],
      optional: ["resource"],
      source: "https://github.com/kojira/nostr-yo",
      artifactMode: "single-file",
    }),
  ],
});
