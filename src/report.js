import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

function text(value, max = 4000) {
  return String(value ?? "").replace(/\r/g, "").trim().slice(0, max);
}

function slug(value) {
  return text(value, 120)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "report";
}

export class ReportWriter {
  constructor(config = {}) {
    this.directory = path.resolve(config.directory ?? "./reports");
    this.cooldownMs = Number(config.cooldownMs) > 0 ? Number(config.cooldownMs) : 60000;
    this.maxPerHour = Math.max(1, Math.floor(Number(config.maxPerHour) || 20));
    this.lastByPlayer = new Map();
    this.hourly = new Map();
    this.log = config.logger ?? console;
  }

  checkLimit(serverId, player) {
    const key = serverId + ":" + player.toLowerCase();
    const now = Date.now();
    const last = this.lastByPlayer.get(key) ?? 0;
    if (now - last < this.cooldownMs) {
      return { ok: false, error: "A report was written too recently. Try again in " + Math.ceil((this.cooldownMs - (now - last)) / 1000) + "s." };
    }

    const recent = (this.hourly.get(key) ?? []).filter(at => now - at < 3600000);
    if (recent.length >= this.maxPerHour) {
      this.hourly.set(key, recent);
      return { ok: false, error: "Hourly report limit reached." };
    }
    return { ok: true, key, recent };
  }

  async write({
    serverId,
    serverName,
    player,
    title,
    severity,
    summary,
    details,
    reproduction,
    impact,
    fix,
    context
  }) {
    const limit = this.checkLimit(serverId, player);
    if (!limit.ok) return limit;

    const name = text(title, 160) || "Untitled report";
    const level = SEVERITIES.has(String(severity ?? "").toLowerCase())
      ? String(severity).toLowerCase()
      : "info";
    const created = new Date().toISOString();
    const filename = Date.now() + "-" + slug(name) + ".md";
    const file = path.join(this.directory, filename);

    const body = [
      "# " + name,
      "",
      "- **Severity:** " + level,
      "- **Server:** " + (text(serverName || serverId, 120) || "unknown"),
      "- **Reported by:** " + (text(player, 64) || "unknown"),
      "- **Created:** " + created,
      "",
      "## Summary",
      "",
      text(summary, 4000) || "(none)",
      "",
      "## Details",
      "",
      text(details, 12000) || "(none)",
      "",
      "## Reproduction",
      "",
      text(reproduction, 6000) || "(none)",
      "",
      "## Impact",
      "",
      text(impact, 4000) || "(none)",
      "",
      "## Suggested fix",
      "",
      text(fix, 4000) || "(none)",
      "",
      "## Context",
      "",
      text(context, 6000) || "(none)",
      ""
    ].join("\n");

    try {
      await mkdir(this.directory, { recursive: true });
      await writeFile(file, body, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error.code === "EEXIST") {
        const unique = path.join(this.directory, Date.now() + "-" + slug(name) + "-" + Math.random().toString(36).slice(2, 7) + ".md");
        try {
          await writeFile(unique, body, { encoding: "utf8", flag: "wx" });
          this.noteWrite(limit.key, limit.recent);
          return { ok: true, path: unique, filename: path.basename(unique) };
        } catch (retry) {
          this.log.error?.("[report] Write failed: " + retry.message);
          return { ok: false, error: "Could not write the report." };
        }
      }
      this.log.error?.("[report] Write failed: " + error.message);
      return { ok: false, error: "Could not write the report." };
    }

    this.noteWrite(limit.key, limit.recent);
    return { ok: true, path: file, filename };
  }

  noteWrite(key, recent) {
    const now = Date.now();
    this.lastByPlayer.set(key, now);
    this.hourly.set(key, [...recent, now].filter(at => now - at < 3600000));
  }
}
