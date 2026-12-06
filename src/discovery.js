import net from "node:net";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;
// Newest protocol minecraft-protocol can speak. Servers ahead of it (e.g. Paper 26.3) usually accept it via ViaVersion.
const MAX_SUPPORTED_PROTOCOL = 775;
const MAX_SUPPORTED_VERSION = "26.1";

function isPrivateIPv4(address) {
  const parts = address.split(".").map(Number);
  return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
    (parts[0] === 192 && parts[1] === 0) ||
    (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
    parts[0] >= 224;
}

function isPrivateIPv6(address) {
  const value = address.toLowerCase();
  return value === "::" || value === "::1" ||
    value.startsWith("fe80:") || value.startsWith("fc") || value.startsWith("fd") ||
    value.startsWith("::ffff:127.") || value.startsWith("::ffff:10.") ||
    value.startsWith("::ffff:192.168.");
}

function normalizeHost(value) {
  let host = String(value ?? "").trim();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host.replace(/\.+$/, "").toLowerCase();
}

function usableHost(host) {
  if (!host || host.length > 253) return false;
  if (host.includes("/") || host.includes("@") || /\s/.test(host)) return false;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return false;
  if (net.isIPv4(host) && isPrivateIPv4(host)) return false;
  if (net.isIPv6(host) && isPrivateIPv6(host)) return false;
  return true;
}

function serverId(entry, host, used) {
  const name = entry?.metadata?.name ?? entry?.raw?.address ?? host;
  const base = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "server";
  let id = base;
  for (let suffix = 2; used.has(id); suffix++) id = base + "-" + suffix;
  used.add(id);
  return id;
}

export async function discoverServers(discovery, defaults = {}) {
  if (!discovery || discovery.enabled !== true) return [];
  if (!discovery.url) throw new Error("discovery.url is required.");

  let url;
  try {
    url = new URL(discovery.url);
  } catch {
    throw new Error("discovery.url is not a valid URL.");
  }
  if (url.protocol !== "https:") throw new Error("discovery.url must use HTTPS.");

  const timeoutMs = Number(discovery.timeoutMs) > 0 ? Number(discovery.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number(discovery.maxResponseBytes) > 0
    ? Number(discovery.maxResponseBytes)
    : DEFAULT_MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let payload;
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "MC-AI-Bot/1.0"
      }
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const text = await response.text();
    if (text.length > maxBytes) throw new Error("Response is too large.");
    payload = JSON.parse(text);
  } catch (error) {
    if (error.name === "AbortError") throw new Error("Request timed out.");
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const entries = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.servers)
      ? payload.servers
      : null;
  if (!entries) throw new Error("Response is not a server list.");

  const includeDown = discovery.includeDown === true;
  const includePremium = discovery.includePremium === true;
  const username = String(discovery.username ?? defaults.username ?? "").trim();
  if (!username) throw new Error("No username is configured for discovered servers.");
  const auth = discovery.auth ?? defaults.auth ?? "offline";
  const version = discovery.version && discovery.version !== "auto" ? discovery.version : undefined;

  const usedIds = new Set();
  const seen = new Set();
  const servers = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const metadata = entry.metadata ?? {};
    if (metadata.down === true && !includeDown) continue;
    if (metadata.premium === true && !includePremium) continue;

    const host = normalizeHost(
      entry.hostname ?? entry.raw?.address ?? entry.ip_v4 ?? entry.ip_v6
    );
    if (!usableHost(host)) continue;

    const port = Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    const key = host.toLowerCase() + ":" + port;
    if (seen.has(key)) continue;
    seen.add(key);
    const pingProtocol = Number(metadata.ping?.data?.version?.protocol);
    const entryVersion = !version && pingProtocol > MAX_SUPPORTED_PROTOCOL && pingProtocol < 0x40000000
      ? MAX_SUPPORTED_VERSION
      : version;

    servers.push({
      id: serverId(entry, host, usedIds),
      enabled: true,
      host,
      port,
      username,
      auth,
      version: entryVersion,
      fakeHost: normalizeHost(entry.raw?.forced_hostname) || undefined,
      discovered: true
    });
  }

  return servers;
}
