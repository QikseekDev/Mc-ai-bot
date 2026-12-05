import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

const MAX_BODY = 64 * 1024;
const MAX_EVENTS = 300;

function isLoopback(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function lanAddresses() {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class WebUI {
  constructor({ config = {}, logger, getSnapshot, getView, actions }) {
    this.config = config;
    this.log = logger ?? console;
    this.getSnapshot = getSnapshot;
    this.getView = getView;
    this.actions = actions;
    this.host = String(config.host ?? "0.0.0.0");
    this.port = Math.max(1, Math.min(65535, Number(config.port) || 3000));
    this.token = String(config.token ?? "");
    this.generatedToken = false;
    if (!isLoopback(this.host) && !this.token) {
      this.token = randomBytes(16).toString("hex");
      this.generatedToken = true;
    }
    this.server = null;
    this.clients = new Set();
    this.events = [];
    this.page = "";
  }

  async start() {
    try {
      this.page = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
    } catch (error) {
      this.log.error?.("[web] Could not read web/index.html: " + error.message);
      return null;
    }

    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(error => {
        this.log.error?.("[web] Request failed: " + error.message);
        if (!res.headersSent) json(res, 500, { ok: false, error: "Internal server error." });
        else res.end();
      });
    });
    await new Promise((resolve, reject) => {
      const onError = error => {
        this.server?.off("listening", onListening);
        this.server = null;
        reject(new Error("Could not start the web interface on " + this.host + ":" + this.port + ": " + error.message));
      };
      const onListening = () => {
        this.server?.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    }).catch(error => {
      this.log.error?.("[web] " + error.message);
      return null;
    });
    if (!this.server) return null;
    this.server.on("error", error => this.log.error?.("[web] Server error: " + error.message));
    const suffix = this.token ? "/?token=" + encodeURIComponent(this.token) : "/";
    const local = "http://127.0.0.1:" + this.port + suffix;
    const lan = lanAddresses().map(address => "http://" + address + ":" + this.port + suffix);
    this.log.info?.("[web] Interface: " + local);
    for (const url of lan) this.log.info?.("[web] LAN: " + url);
    if (this.generatedToken) this.log.info?.("[web] Generated token (set web.token to keep it): " + this.token);
    return this.server;
  }

  stop() {
    for (const res of this.clients) {
      try { res.end(); } catch { /* already gone */ }
    }
    this.clients.clear();
    this.server?.close();
    this.server = null;
  }

  authorized(req, url) {
    if (!this.token) return true;
    const header = String(req.headers.authorization ?? "");
    if (header === "Bearer " + this.token) return true;
    return url.searchParams.get("token") === this.token;
  }

  async handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(this.page);
      return;
    }

    if (pathname === "/api/events") {
      if (!this.authorized(req, url)) return json(res, 401, { ok: false, error: "Unauthorized." });
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive"
      });
      res.write("retry: 3000\n\n");
      res.write("event: hello\ndata: " + JSON.stringify({
        snapshot: this.getSnapshot?.(),
        events: this.events.slice(-100)
      }) + "\n\n");
      this.clients.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(": ping\n\n"); } catch { /* closed */ }
      }, 15000);
      keepAlive.unref?.();
      req.on("close", () => {
        clearInterval(keepAlive);
        this.clients.delete(res);
      });
      return;
    }

    if (!this.authorized(req, url)) return json(res, 401, { ok: false, error: "Unauthorized." });

    if (pathname === "/api/snapshot" && req.method === "GET") {
      return json(res, 200, { ok: true, snapshot: this.getSnapshot?.() });
    }

    if (pathname === "/api/view" && req.method === "GET") {
      const serverId = url.searchParams.get("server") ?? "";
      const view = this.getView?.(serverId);
      return json(res, 200, { ok: true, view: view ?? null });
    }

    if (pathname === "/api/action" && req.method === "POST") {
      let body;
      try {
        body = JSON.parse(await readBody(req) || "{}");
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
      const action = String(body.action ?? "");
      const serverId = String(body.serverId ?? "");
      const text = String(body.text ?? "");
      const via = String(body.via ?? "");
      try {
        if (action === "chat") {
          const result = await this.actions?.sendChat?.(serverId, text);
          return json(res, result?.ok === false ? 400 : 200, result ?? { ok: true });
        }
        if (action === "command") {
          const result = await this.actions?.sendCommand?.(serverId, text, via);
          return json(res, result?.ok === false ? 400 : 200, result ?? { ok: true });
        }
        if (action === "reconnect") {
          const result = await this.actions?.reconnect?.(serverId);
          return json(res, 200, result ?? { ok: true });
        }
        if (action === "disconnect") {
          const result = await this.actions?.disconnect?.(serverId);
          return json(res, 200, result ?? { ok: true });
        }
        return json(res, 400, { ok: false, error: "Unknown action." });
      } catch (error) {
        return json(res, 500, { ok: false, error: error.message });
      }
    }

    if (pathname === "/api/health") {
      return json(res, 200, { ok: true, uptime: process.uptime() });
    }

    return json(res, 404, { ok: false, error: "Not found." });
  }

  broadcast(event, data) {
    const item = { at: Date.now(), event, data };
    this.events.push(item);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    const payload = "event: " + event + "\ndata: " + JSON.stringify(item) + "\n\n";
    for (const res of this.clients) {
      try { res.write(payload); } catch { this.clients.delete(res); }
    }
  }
}
