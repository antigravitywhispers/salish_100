#!/usr/bin/env node
/**
 * Zero-dependency static dev server mirroring Cloudflare Pages (`public/` + `_headers` + Brotli/gzip).
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = process.env.PUBLIC_DIR ? path.resolve(process.env.PUBLIC_DIR) : path.join(ROOT, "public");
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || "127.0.0.1";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const COMPRESSIBLE = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".webmanifest"]);

function parseHeadersFile() {
  const headersPath = path.join(PUBLIC_DIR, "_headers");
  if (!fs.existsSync(headersPath)) return [];
  const rules = [];
  let current = null;
  for (const rawLine of fs.readFileSync(headersPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim();
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      current = { regex: new RegExp(`^${escaped}$`), headers: [] };
      rules.push(current);
    } else if (current) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        current.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
      }
    }
  }
  return rules;
}

const headerRules = parseHeadersFile();

function applyCustomHeaders(urlPath, headersObj) {
  for (const rule of headerRules) {
    if (rule.regex.test(urlPath)) {
      for (const [k, v] of rule.headers) headersObj[k] = v;
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";

  const resolved = path.resolve(PUBLIC_DIR, `.${pathname}`);
  if (!resolved.startsWith(PUBLIC_DIR) || path.basename(resolved) === "_headers") {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  let target = resolved;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, "index.html");
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = path.extname(target).toLowerCase();
  const headers = {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    Vary: "Accept-Encoding",
  };
  applyCustomHeaders(pathname, headers);

  const body = fs.readFileSync(target);
  const etag = `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  headers.ETag = etag;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const acceptEnc = String(req.headers["accept-encoding"] || "");
  if (COMPRESSIBLE.has(ext) && body.length > 512) {
    if (acceptEnc.includes("br")) {
      const compressed = zlib.brotliCompressSync(body, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
      });
      headers["Content-Encoding"] = "br";
      headers["Content-Length"] = String(compressed.length);
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : compressed);
      return;
    }
    if (acceptEnc.includes("gzip")) {
      const compressed = zlib.gzipSync(body);
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = String(compressed.length);
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : compressed);
      return;
    }
  }

  headers["Content-Length"] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
});

server.listen(PORT, HOST, () => {
  console.log(`Salish Playback dev server listening at http://${HOST}:${PORT}`);
});
