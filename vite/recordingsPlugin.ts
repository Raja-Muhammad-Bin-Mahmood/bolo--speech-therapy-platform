/**
 * BOLO — dev-server endpoint for debug recordings (`vite dev` only).
 *
 *   GET  /__bolo/recordings                       list recordings
 *   GET  /__bolo/recordings/<id>/<file>[?run=r]   read a file
 *   PUT  /__bolo/recordings/<id>/<file>[?run=r]   write a file
 *
 * Files live in recordings/<id>/ (or recordings/<id>/replays/<run>/), which
 * is gitignored. Only loopback clients are served: the dev server binds to
 * every interface, and recordings of someone's voice must not be reachable
 * from the network. Not part of `vite build`.
 */
import type { Plugin } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const MAX_BODY = 200 * 1024 * 1024;

function isLoopback(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

function send(res: ServerResponse, status: number, body: string | Buffer, type = "application/json"): void {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

const TYPES: Record<string, string> = {
  ".wav": "audio/wav",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
};

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function recordingsPlugin(rootDir: string): Plugin {
  const base = resolve(rootDir, "recordings");
  return {
    name: "bolo-recordings",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__bolo/recordings", (req, res) => {
        if (!isLoopback(req)) return send(res, 403, JSON.stringify({ error: "loopback only" }));
        const url = new URL(req.url ?? "/", "http://localhost");
        const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        const run = url.searchParams.get("run");

        if (parts.length === 0 && req.method === "GET") {
          if (!existsSync(base)) return send(res, 200, "[]");
          const list = readdirSync(base)
            .filter((d) => NAME.test(d) && statSync(join(base, d)).isDirectory())
            .map((id) => {
              const dir = join(base, id);
              const replaysDir = join(dir, "replays");
              return {
                id,
                meta: readJson(join(dir, "meta.json")),
                hasLabels: existsSync(join(dir, "labels.json")),
                replays: existsSync(replaysDir) ? readdirSync(replaysDir).filter((r) => NAME.test(r)) : [],
              };
            })
            .sort((a, b) => b.id.localeCompare(a.id));
          return send(res, 200, JSON.stringify(list));
        }

        // Read-only: the verbatim bake-off words (recordings/<id>/verbatim/<file>).
        if (parts.length === 3 && parts[1] === "verbatim" && req.method === "GET" && NAME.test(parts[0]) && NAME.test(parts[2]) && !run) {
          const file = join(base, parts[0], "verbatim", parts[2]);
          if (!resolve(file).startsWith(base) || !existsSync(file)) return send(res, 404, JSON.stringify({ error: "not found" }));
          return send(res, 200, readFileSync(file), "application/json");
        }

        if (parts.length !== 2 || !NAME.test(parts[0]) || !NAME.test(parts[1]) || (run && !NAME.test(run))) {
          return send(res, 400, JSON.stringify({ error: "bad path" }));
        }
        const dir = run ? join(base, parts[0], "replays", run) : join(base, parts[0]);
        const file = join(dir, parts[1]);
        if (!resolve(file).startsWith(base)) return send(res, 400, JSON.stringify({ error: "bad path" }));

        if (req.method === "GET") {
          if (!existsSync(file)) return send(res, 404, JSON.stringify({ error: "not found" }));
          const ext = parts[1].slice(parts[1].lastIndexOf("."));
          return send(res, 200, readFileSync(file), TYPES[ext] ?? "application/octet-stream");
        }

        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          let size = 0;
          let aborted = false;
          req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY) {
              aborted = true;
              send(res, 413, JSON.stringify({ error: "too large" }));
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          req.on("end", () => {
            if (aborted) return;
            mkdirSync(dir, { recursive: true });
            writeFileSync(file, Buffer.concat(chunks));
            send(res, 200, JSON.stringify({ ok: true, bytes: size }));
          });
          return;
        }

        send(res, 405, JSON.stringify({ error: "method not allowed" }));
      });
    },
  };
}
