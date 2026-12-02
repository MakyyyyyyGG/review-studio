import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export function resolveStaticPath(rootDir, urlPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPathname || "/");
  } catch {
    return null;
  }

  const clean = decoded.split("?")[0];
  let rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
  if (!path.extname(rel)) {
    rel = `${rel}.html`;
  }

  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, rel);
  const relative = path.relative(resolvedRoot, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  return candidate;
}

export function createFixtureServer(rootDir = __dirname) {
  return http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const filePath = resolveStaticPath(rootDir, req.url || "/");
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = Number(process.env.PORT || 4173);
  const server = createFixtureServer(__dirname);
  server.listen(port, "127.0.0.1", () => {
    console.log(`Harborline Spatial synthetic fixture listening at http://127.0.0.1:${port}`);
  });
}
