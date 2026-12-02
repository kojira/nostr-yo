// Localhost-only server for the NIP-07 napplet publisher page.
// Serves: the publisher UI, the built artifact (dist/index.html) and the plugin's UNSIGNED
// manifest template (dist/.nip5a-manifest.json). It never signs, uploads or publishes
// anything itself and holds no keys: all signing happens in the browser's NIP-07 extension
// after explicit clicks, and uploads/relay sends go from the browser.
//
// "Local only" = bound to 127.0.0.1 and rejecting non-local Host headers (DNS rebinding).
// It is NOT copy protection: the page and the artifact are plain files anyone with the
// repository can read and serve elsewhere.
//
// Usage: node publish/server.mjs [--port 5199] [--dist dist]
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { build } from "esbuild";

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const PORT = Number(arg("--port", "5199"));
const DIST = arg("--dist", "dist");
const HOST = "127.0.0.1";

for (const f of ["index.html", ".nip5a-manifest.json"]) {
  if (!existsSync(`${DIST}/${f}`)) { console.error(`${DIST}/${f} not found — run \`corepack pnpm build\` first`); process.exit(1); }
}
const ui = await build({ entryPoints: ["publish/ui.ts"], bundle: true, format: "esm", target: "es2022", platform: "browser", minify: false, write: false, logLevel: "warning" });
const js = ui.outputFiles[0].text;
const html = readFileSync("publish/index.html", "utf8");

const LOCAL = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const srv = createServer((req, res) => {
  if (!LOCAL.has(String(req.headers.host))) { res.writeHead(403).end("localhost only"); return; }
  if (req.method !== "GET") { res.writeHead(405).end(); return; }
  const h = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/") { res.writeHead(200, { ...h, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP }).end(html); return; }
  if (url.pathname === "/ui.js") { res.writeHead(200, { ...h, "Content-Type": "text/javascript; charset=utf-8" }).end(js); return; }
  // Read on each request so a rebuild is picked up; the page re-hashes the bytes itself.
  if (url.pathname === "/artifact/index.html") { res.writeHead(200, { ...h, "Content-Type": "application/octet-stream" }).end(readFileSync(`${DIST}/index.html`)); return; }
  if (url.pathname === "/artifact/manifest.json") { res.writeHead(200, { ...h, "Content-Type": "application/json" }).end(readFileSync(`${DIST}/.nip5a-manifest.json`)); return; }
  res.writeHead(404, h).end("not found");
});
srv.listen(PORT, HOST, () => console.log(`napplet publisher (localhost only): http://${HOST}:${PORT}/`));
