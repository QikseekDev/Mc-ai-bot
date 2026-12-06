import mc from "minecraft-protocol";
import { readFile } from "node:fs/promises";
import { Sandbox } from "./sandbox.js";
import { discoverServers } from "./discovery.js";
import { MemoryStore } from "./memory.js";
import { ReportWriter } from "./report.js";
import { createAI } from "./ai.js";
import { MinecraftCore } from "./core.js";
import { SelfCare } from "./selfcare.js";
import { WorldView } from "./view.js";
import { WebUI } from "./web.js";
import { KaboomWiki } from "./wiki.js";
import { buildTriggers, clean, matchTrigger, splitChatMessage } from "./text.js";
import { nextConnectionAction } from "./reconnect.js";
import { sendChunks } from "./send.js";
import { loadApiKeys } from "./keys.js";

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const { keys: apiKeys, bad: badKeyNames } = loadApiKeys();
if (badKeyNames.length) {
  console.error("Ignoring " + badKeyNames.join(", ") + ": contains non-ByteString characters. Replace it with the original ASCII API key.");
}
if (!apiKeys.length) {
  console.error("Missing NVIDIA_API_KEY. Check the NVIDIA_API_KEY entry in .env.");
  process.exit(1);
}
console.log("Loaded " + apiKeys.length + " NVIDIA API key" + (apiKeys.length === 1 ? "" : "s") + ".");

let web = null;
const sandbox = new Sandbox(config.sandbox);
await sandbox.init();

const memory = new MemoryStore({ ...config.memory, logger: console });
await memory.init();
const reports = new ReportWriter({ ...config.reports, logger: console });
const wiki = new KaboomWiki({ ...config.wiki, logger: makeLogger("wiki") });
await wiki.init();
wiki.refreshInBackground();

function makeLogger(serverId = null) {
  const emit = (level, args) => {
    const message = args.map(value => typeof value === "string" ? value : String(value)).join(" ");
    const line = (serverId ? "[" + serverId + "] " : "") + message;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
    web?.broadcast("log", { serverId, message });
  };
  return {
    info: (...args) => emit("info", args),
    warn: (...args) => emit("warn", args),
    error: (...args) => emit("error", args),
    debug: () => {}
  };
}

const logger = makeLogger();
const ai = createAI({ config, apiKey: apiKeys, memory, reportWriter: reports, logger });

const CHAT_PACKETS = new Set(["player_chat", "profileless_chat", "chat", "system_chat", "disguised_chat"]);

const safeName = value => String(value ?? "").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 16);
const cooldowns = new Map();
const pending = new Set();
const states = new Map();

function unwrapNbt(value, depth = 0, budget = { nodes: 0 }) {
  if (depth > 64 || ++budget.nodes > 10000) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(child => unwrapNbt(child, depth + 1, budget));
  if (typeof value.type === "string" && Object.hasOwn(value, "value")) {
    const inner = value.value;
    if (value.type === "compound") {
      const out = {};
      for (const [key, child] of Object.entries(inner || {})) out[key] = unwrapNbt(child, depth + 1, budget);
      return out;
    }
    if (value.type === "list") {
      const items = inner && Array.isArray(inner.value) ? inner.value : [];
      return items.map(child => unwrapNbt(child, depth + 1, budget));
    }
    if (value.type === "byte") return Boolean(inner);
    return unwrapNbt(inner, depth + 1, budget);
  }
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = unwrapNbt(child, depth + 1, budget);
  return out;
}

function extractText(value, depth = 0, budget = { chars: 4096, nodes: 0 }) {
  if (depth > 64 || ++budget.nodes > 10000 || budget.chars <= 0 || value == null) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try { return extractText(JSON.parse(trimmed), depth + 1, budget); } catch { /* ordinary text */ }
    }
    const out = value.slice(0, budget.chars);
    budget.chars -= out.length;
    return out;
  }
  if (typeof value !== "object") return typeof value === "number" ? String(value) : "";
  const decoded = depth === 0 ? unwrapNbt(value) : value;
  if (decoded !== value) return extractText(decoded, depth + 1, budget);
  if (Array.isArray(value)) return value.map(child => extractText(child, depth + 1, budget)).join("");
  let result = "";
  if (typeof value.text === "string") result += extractText(value.text, depth + 1, budget);
  else if (typeof value.translate === "string") {
    result += value.translate;
    if (Array.isArray(value.with)) result += value.with.map(child => extractText(child, depth + 1, budget)).join("");
  } else if (typeof value.keybind === "string") result += value.keybind;
  else if (typeof value.selector === "string") result += value.selector;
  else if (value[""] !== undefined) result += extractText(value[""], depth + 1, budget);
  if (Array.isArray(value.extra)) result += value.extra.map(child => extractText(child, depth + 1, budget)).join("");
  return result.slice(0, 4096);
}

function senderName(component) {
  const text = clean(extractText(component));
  const stripped = text.replace(/^(?:\[[^\]]{0,32}\]\s*)+/, "").trim();
  return stripped.match(/^[A-Za-z0-9_.*-]{1,32}/)?.[0] ?? "";
}

function parseChatLine(line) {
  const value = clean(line);
  const patterns = [
    /^<([A-Za-z0-9_.*-]{1,32})>\s?(.*)$/,
    /^(?:\[[^\]]{1,32}\]\s*)*([A-Za-z0-9_.*-]{1,32})\s*[:»›>]\s+(.*)$/,
    /^(?:\[[^\]]{1,32}\]\s*)*([A-Za-z0-9_.*-]{1,32})\s*,\s+(.*)$/
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[2]?.trim()) return { name: match[1], message: match[2].trim() };
  }
  return null;
}

function parseIncoming(packet, packetName) {
  if (packetName === "player_chat") {
    return {
      name: senderName(packet.networkName ?? packet.senderName),
      message: clean(packet.plainMessage || extractText(packet.unsignedChatContent))
    };
  }
  if (packetName === "profileless_chat") {
    return { name: senderName(packet.name), message: clean(extractText(packet.message)) };
  }
  if (["chat", "system_chat", "disguised_chat"].includes(packetName)) {
    const raw = extractText(packet.content ?? packet.message ?? packet.formattedMessage);
    return parseChatLine(raw);
  }
  return null;
}

function welcomeFor(state) {
  const connected = [...states.values()].filter(item => item.client && !item.client.ended).length;
  return String(config.chat.welcome ?? "")
    .replaceAll("{username}", state.server.username ?? "bot")
    .replaceAll("{server}", state.server.id ?? "this server")
    .replaceAll("{address}", (state.server.host ?? "") + ":" + (state.server.port ?? ""))
    .replaceAll("{servers}", String(connected));
}

function tell(state, message) {
  const client = state.client;
  if (!client || client.ended || typeof client.chat !== "function") return false;
  const chunks = splitChatMessage(message, config.chat.maxMessageLength);
  if (!chunks.length) return false;

  state.chatChain = state.chatChain
    .then(() => sendChunks({
      client,
      chunks,
      delayMs: config.chat.chunkDelayMs,
      isActive: () => state.client === client,
      onChunk: chunk => web?.broadcast("chat", {
        serverId: state.server.id,
        direction: "out",
        player: state.server.username,
        message: chunk
      })
    }))
    .catch(error => logger.error("[" + state.server.id + "] Chat send failed: " + error.message));
  return true;
}

function normalizeHost(host) {
  return String(host ?? "").trim().toLowerCase().replace(/\.+$/, "");
}

function serverKey(server) {
  const host = normalizeHost(server?.host);
  const port = Number(server?.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return "";
  return host + ":" + port;
}

function mergeServers(...lists) {
  const merged = [];
  const seen = new Set();
  const ids = new Set();
  for (const list of lists) {
    for (const server of list) {
      if (!server || server.enabled === false) continue;
      const key = serverKey(server);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      let id = String(server.id || "server").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32) || "server";
      const base = id;
      for (let suffix = 2; ids.has(id); suffix++) id = base + "-" + suffix;
      ids.add(id);
      merged.push({ ...server, id });
    }
  }
  return merged;
}

function findState(id) {
  for (const state of states.values()) {
    if (state.server.id === id) return state;
  }
  return null;
}

function createState(server) {
  const key = serverKey(server);
  if (!key || states.has(key)) return null;
  const state = {
    server,
    client: null,
    core: null,
    selfCare: null,
    view: null,
    stopping: false,
    reconnectAfterEnd: false,
    reminder: null,
    reconnectTimer: null,
    reconnectDelay: config.minecraft.reconnectDelayMs ?? 10000,
    connectAttempts: 0,
    attemptLoggedIn: false,
    silenced: false,
    chatChain: Promise.resolve(),
    commandWatch: null,
    recentChat: []
  };
  states.set(key, state);
  return state;
}

function rememberChat(state, player, message) {
  if (safeName(player) === safeName(state.server.username)) return;
  state.recentChat.push({ at: Date.now(), player, message: String(message).slice(0, 200) });
  if (state.recentChat.length > 12) state.recentChat.splice(0, state.recentChat.length - 12);
}

function gamemodeName(mode) {
  if (mode === null || mode === undefined) return "unknown";
  return ({ 0: "survival", 1: "creative", 2: "adventure", 3: "spectator" })[mode] ?? "unknown";
}

function positionText(position) {
  if (!position) return "unknown";
  return [position.x, position.y, position.z].map(value => Number(value).toFixed(1)).join(" ");
}

function contextFor(state, player) {
  const current = state.server;
  const connected = [...states.values()].filter(item => item.client && !item.client.ended);
  const position = state.view?.position ?? state.core?.position ?? null;
  const profile = memory.getProfile(current.id, player);
  const allowed = canRunCommands(player);

  const relationship = profile.exchanges > 0
    ? "You have talked with them " + profile.exchanges + " time" + (profile.exchanges === 1 ? "" : "s") + " on this server"
      + (profile.lastSeen ? ", most recently at " + new Date(profile.lastSeen).toISOString() : "") + "."
    : "This is your first recorded conversation with them on this server.";

  const ownStatus = [
    "position " + positionText(position),
    state.selfCare ? "gamemode " + gamemodeName(state.selfCare.gamemode) : null,
    state.selfCare ? "op level " + (state.selfCare.opLevel ?? 0) : null,
    state.core?.ready ? "command core ready" : state.core?.building ? "command core building" : "command core not ready"
  ].filter(Boolean).join(", ");

  const serverLine = item => {
    const bits = [item.server.id + " (" + item.server.host + ":" + item.server.port + ")"];
    if (item === state) bits.push("current server");
    const itemPosition = item.view?.position ?? item.core?.position;
    if (itemPosition) bits.push("position " + positionText(itemPosition));
    if (item.selfCare) {
      bits.push("gamemode " + gamemodeName(item.selfCare.gamemode));
      bits.push("op level " + (item.selfCare.opLevel ?? 0));
    }
    if (item.core?.ready) bits.push("core ready");
    else if (item.core?.building) bits.push("core building");
    return "- " + bits.join(", ");
  };

  const triggers = buildTriggers(config.chat.trigger, current.username);
  // Bot-addressed messages are requests, not background chat. Keeping them in
  // the context makes models copy the player's prompt back into chat.
  const recent = state.recentChat
    .filter(item => safeName(item.player) !== safeName(current.username))
    .filter(item => !matchTrigger(item.message, triggers))
    .slice(-8)
    .map(item => "- " + item.player + ": " + item.message)
    .join("\n");

  return [
    "You are " + current.username + ", the Minecraft bot.",
    "You are talking to the player " + player + " on server " + current.id + " (" + current.host + ":" + current.port + "). " + relationship,
    "This player " + (allowed
      ? "is allowed to ask you to run Minecraft commands."
      : "is not allowed to run Minecraft commands through you."),
    "Your status on this server: " + ownStatus + ".",
    connected.length > 1
      ? "You are connected to " + connected.length + " servers right now:\n" + connected.slice(0, 12).map(serverLine).join("\n")
      : "",
    recent ? "Recent server chat from other players (background only; never repeat or answer these lines):\n" + recent : "",
    "Current UTC time: " + new Date().toISOString()
  ].filter(Boolean).join("\n");
}

function canRunCommands(player) {
  const list = config.chat.commandPlayers;
  if (!Array.isArray(list) || !list.length) return false;
  return list.some(name => name === "*" || String(name).toLowerCase() === String(player).toLowerCase());
}

async function runMinecraftCommand(state, player, command, via = "chat") {
  const text = String(command ?? "").replace(/[\r\n\t]/g, " ").trim().slice(0, 256);
  if (!text) return { ok: false, error: "The command is empty." };
  if (!canRunCommands(player)) return { ok: false, error: "You are not allowed to run commands." };
  const result = state.core?.run(text, { via }) ?? { ok: false, error: "The core is not ready." };
  if (result.ok) {
    // Listen briefly for the server's rejection ("Unknown command", missing
    // permission, no WorldEdit region) so the AI does not claim success.
    const watch = { command: text, at: Date.now(), error: null };
    state.commandWatch = watch;
    await new Promise(resolve => setTimeout(resolve, 450));
    if (state.commandWatch === watch) state.commandWatch = null;
    if (watch.error) {
      result.ok = false;
      result.error = watch.error;
      result.rejected = true;
    }
    web?.broadcast("command", { serverId: state.server.id, by: player, command: text, via: result.via });
  }
  return result;
}

function noteCommandFeedback(state, line) {
  const watch = state.commandWatch;
  if (!watch) return false;
  if (Date.now() - watch.at > 3000) {
    state.commandWatch = null;
    return false;
  }
  const text = String(line ?? "");
  if (!text) return false;
  const failed = /(?:unknown command|you do(?:n't| not) have (?:permission|access)|incorrect argument|expected .* but found|usage:|an internal error occurred|command failed|no blocks were filled|no (?:region|selection)|select (?:a|an) region|worldedit.*(?:error|not))/i.test(text);
  if (failed) {
    watch.error = text.slice(0, 200);
    return true;
  }
  return false;
}

function toolHandlersFor(state, player) {
  const handlers = {
    runMinecraftCommand: (command, via) => runMinecraftCommand(state, player, command, via)
  };
  if (sandbox.searchEnabled) handlers.webSearch = query => sandbox.search(query);
  if (sandbox.fetchEnabled) handlers.webFetch = url => sandbox.safeFetch(url);
  if (sandbox.shellEnabled) handlers.runShellCommand = command => sandbox.runShell(command);
  if (wiki.enabled) {
    handlers.wikiSearch = query => wiki.search(query);
    handlers.wikiPage = title => wiki.page(title);
  }
  return handlers;
}

function snapshot() {
  return {
    servers: [...states.values()].map(state => ({
      id: state.server.id,
      host: state.server.host,
      port: state.server.port,
      username: state.server.username,
      discovered: Boolean(state.server.discovered),
      connected: Boolean(state.client && !state.client.ended),
      silenced: Boolean(state.silenced),
      connectAttempts: state.connectAttempts ?? 0,
      position: state.view?.position ?? state.core?.position ?? null,
      gamemode: state.selfCare?.gamemode ?? null,
      opLevel: state.selfCare?.opLevel ?? 0,
      core: state.core?.status() ?? { enabled: false, ready: false },
      view: state.view?.status() ?? { ready: false, chunks: 0 }
    }))
  };
}

function getView(serverId) {
  const state = findState(serverId);
  return state?.view?.getMap(config.view?.radius) ?? null;
}

function reconnectState(state) {
  state.stopping = false;
  state.reconnectAfterEnd = false;
  state.silenced = false;
  state.connectAttempts = 0;
  state.attemptLoggedIn = false;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectDelay = config.minecraft.reconnectDelayMs ?? 10000;
  if (state.client && !state.client.ended) {
    state.reconnectAfterEnd = true;
    state.client.end("Reconnecting");
  } else {
    connect(state);
  }
  return { ok: true };
}

function disconnectState(state) {
  state.stopping = true;
  state.reconnectAfterEnd = false;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  try { state.client?.end("Disconnected from the web interface"); } catch { /* already gone */ }
  return { ok: true };
}

function silenceState(state, log) {
  state.silenced = true;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  log.warn("Giving up after " + state.connectAttempts + " failed connection attempts; muting this server.");
  web?.broadcast("status", {
    serverId: state.server.id,
    connected: false,
    silenced: true,
    reason: "Gave up after " + state.connectAttempts + " failed attempts"
  });
}

async function handlePlayerMessage(state, username, message) {
  const player = safeName(username);
  if (!player || player === safeName(state.server.username)) return;
  const triggers = buildTriggers(config.chat.trigger, state.server.username);
  const match = matchTrigger(message, triggers);
  if (!match) return;
  // "hey vojta_b" on its own is a greeting, not an empty request.
  const prompt = match.prompt || "hello";

  const key = state.server.id + ":" + player;
  const now = Date.now();
  if (now - (cooldowns.get(key) ?? 0) < config.chat.perPlayerCooldownMs) return;
  if (pending.has(key)) {
    tell(state, "I am still processing your previous message.");
    return;
  }
  cooldowns.set(key, now);
  pending.add(key);
  try {
    const answer = await ai.ask({
      serverId: state.server.id,
      serverName: state.server.id,
      player,
      prompt,
      context: contextFor(state, player),
      wikiContext: wiki.promptContext(),
      allowCommands: canRunCommands(player),
      triggers,
      toolHandlers: toolHandlersFor(state, player)
    });
    for (const line of String(answer).split(/\n+/).filter(Boolean).slice(0, 8)) {
      tell(state, line);
    }
  } catch (error) {
    logger.error("[" + state.server.id + "] Request from " + player + " failed: " + error.message);
    const reason = error.name === "AbortError" ? "Request timed out." : "Request failed: " + error.message.slice(0, 90);
    tell(state, reason);
  } finally {
    pending.delete(key);
  }

  const limit = config.chat.maxPlayersInMemory ?? 500;
  const maximum = limit * Math.max(1, states.size);
  if (cooldowns.size > maximum) {
    const oldest = [...cooldowns.entries()].sort((a, b) => a[1] - b[1])
      .slice(0, cooldowns.size - maximum);
    for (const [oldKey] of oldest) cooldowns.delete(oldKey);
  }
}

function connect(state) {
  if (state.stopping || state.silenced) return;
  const server = state.server;
  const log = makeLogger(server.id);
  state.attemptLoggedIn = false;
  log.info("Connecting to " + server.host + ":" + server.port + " as " + server.username + "...");
  const client = mc.createClient({
    host: server.host,
    port: server.port,
    username: server.username,
    auth: server.auth ?? "offline",
    version: server.version,
    fakeHost: server.fakeHost || undefined
  });
  state.client = client;
  state.core = new MinecraftCore({ state, config: config.core, logger: log });
  state.selfCare = new SelfCare({ state, config: config.selfCare, logger: log });
  state.view = new WorldView({ state, config: config.view, logger: log });

  client.on("login", packet => {
    log.info("Connected.");
    state.attemptLoggedIn = true;
    state.connectAttempts = 0;
    state.silenced = false;
    state.reconnectDelay = config.minecraft.reconnectDelayMs ?? 10000;
    state.core?.handlePacket("login", packet);
    state.selfCare?.handlePacket("login", packet);
    web?.broadcast("status", { serverId: server.id, connected: true });
    if (config.chat.welcomeOnJoin) tell(state, welcomeFor(state));
    clearInterval(state.reminder);
    state.reminder = null;
    if (Number(config.chat.reminderIntervalMs) > 0) {
      state.reminder = setInterval(() => tell(state, welcomeFor(state)), config.chat.reminderIntervalMs);
    }
  });

  client.on("packet", (packet, meta) => {
    if (!meta?.name) return;
    if (meta.name !== "login") {
      state.core?.handlePacket(meta.name, packet);
      state.selfCare?.handlePacket(meta.name, packet);
      state.view?.handlePacket(meta.name, packet);
    }
    if (!CHAT_PACKETS.has(meta.name)) return;

    const raw = extractText(
      packet.content ?? packet.message ?? packet.formattedMessage ?? packet.plainMessage ?? packet.unsignedChatContent
    );
    if (noteCommandFeedback(state, raw)) return;
    if (state.core?.noteMessage(raw)) return;
    state.selfCare?.onMessage(raw);

    const parsed = parseIncoming(packet, meta.name);
    if (parsed?.name && parsed.message) {
      rememberChat(state, parsed.name, parsed.message);
      web?.broadcast("chat", {
        serverId: server.id,
        direction: "in",
        player: parsed.name,
        message: parsed.message
      });
      void handlePlayerMessage(state, parsed.name, parsed.message);
    }
  });

  client.on("end", reason => {
    clearInterval(state.reminder);
    state.reminder = null;
    state.commandWatch = null;
    state.core?.destroy();
    state.selfCare?.destroy();
    state.view?.destroy();
    state.core = null;
    state.selfCare = null;
    state.view = null;
    state.client = null;
    state.chatChain = Promise.resolve();
    log.info("Disconnected: " + reason);
    web?.broadcast("status", { serverId: server.id, connected: false, reason: String(reason) });

    if (state.reconnectAfterEnd) {
      state.reconnectAfterEnd = false;
      state.connectAttempts = 0;
      state.silenced = false;
      state.reconnectTimer = setTimeout(() => connect(state), 250);
      state.reconnectTimer.unref?.();
      return;
    }
    if (!state.stopping && config.minecraft.reconnect) {
      if (nextConnectionAction(state, config) === "silence") {
        silenceState(state, log);
        return;
      }
      const wait = state.reconnectDelay;
      state.reconnectDelay = Math.min(wait * 2, config.minecraft.maxReconnectDelayMs ?? 60000);
      state.reconnectTimer = setTimeout(() => connect(state), wait);
      state.reconnectTimer.unref?.();
    }
  });
  client.on("error", error => log.error("Minecraft error: " + error.message));
}

const configuredServers = Array.isArray(config.minecraft?.servers) ? config.minecraft.servers : [];
const enabledConfigured = configuredServers.filter(server => server?.enabled !== false);
const discoveryConfig = config.discovery ?? config.minecraft?.discovery ?? { enabled: false };
const discoveryEnabled = discoveryConfig.enabled === true;
const discoveryUsername = String(discoveryConfig.username ?? enabledConfigured[0]?.username ?? "v_ai");
const maxDiscovered = Number(discoveryConfig.maxServers) > 0
  ? Math.floor(Number(discoveryConfig.maxServers))
  : 25;

let discoveredServers = [];
if (discoveryEnabled) {
  try {
    discoveredServers = await discoverServers(discoveryConfig, { username: discoveryUsername });
    logger.info("[discovery] Loaded " + discoveredServers.length + " server(s).");
  } catch (error) {
    logger.error("[discovery] Fetch failed: " + error.message);
  }
}

const servers = mergeServers(enabledConfigured, discoveredServers.slice(0, maxDiscovered));
if (!servers.length) {
  throw new Error(discoveryEnabled
    ? "No enabled Minecraft servers are available. Check minecraft.servers and discovery."
    : "No enabled Minecraft servers are configured.");
}
for (const server of servers) createState(server);

if (config.web?.enabled !== false) {
  web = new WebUI({
    config: config.web ?? {},
    logger,
    getSnapshot: snapshot,
    getView,
    actions: {
      sendChat: async (serverId, text) => {
        const state = findState(serverId);
        if (!state) return { ok: false, error: "Unknown server." };
        const client = state.client;
        if (!client || client.ended || typeof client.chat !== "function") {
          return { ok: false, error: "The bot is not connected." };
        }
        const chunks = splitChatMessage(String(text ?? "").slice(0, 2000), config.chat.maxMessageLength);
        if (!chunks.length) return { ok: false, error: "The message is empty." };
        const sent = await sendChunks({
          client,
          chunks,
          delayMs: config.chat.chunkDelayMs,
          isActive: () => state.client === client,
          onChunk: chunk => web?.broadcast("chat", {
            serverId,
            direction: "out",
            player: state.server.username,
            message: chunk
          })
        });
        return sent
          ? { ok: true, chunks: chunks.length }
          : { ok: false, error: "The bot disconnected before the message was sent." };
      },
      sendCommand: async (serverId, text, via) => {
        const state = findState(serverId);
        if (!state) return { ok: false, error: "Unknown server." };
        const command = String(text ?? "").replace(/[\r\n\t]/g, " ").trim().slice(0, 256);
        if (!command) return { ok: false, error: "The command is empty." };
        const result = state.core?.run(command, { via }) ?? { ok: false, error: "The core is not ready." };
        if (result.ok) {
          web?.broadcast("command", { serverId, by: "web", command, via: result.via });
        }
        return result;
      },
      reconnect: async serverId => {
        const state = findState(serverId);
        if (!state) return { ok: false, error: "Unknown server." };
        return reconnectState(state);
      },
      disconnect: async serverId => {
        const state = findState(serverId);
        if (!state) return { ok: false, error: "Unknown server." };
        return disconnectState(state);
      }
    }
  });
  await web.start();
}

let discoveryTimer = null;
let discoveryRefreshing = false;

async function refreshDiscovery() {
  if (!discoveryEnabled || discoveryRefreshing) return;
  discoveryRefreshing = true;
  try {
    const found = await discoverServers(discoveryConfig, { username: discoveryUsername });
    let discoveredCount = 0;
    for (const state of states.values()) if (state.server.discovered) discoveredCount++;
    let added = 0;
    for (const server of found) {
      if (discoveredCount >= maxDiscovered) break;
      const key = serverKey(server);
      if (!key || states.has(key)) continue;
      const state = createState(server);
      if (!state) continue;
      discoveredCount += 1;
      added += 1;
      connect(state);
    }
    if (added) logger.info("[discovery] Added " + added + " new server(s).");
  } catch (error) {
    logger.error("[discovery] Refresh failed: " + error.message);
  } finally {
    discoveryRefreshing = false;
  }
}

if (discoveryEnabled) {
  const interval = Number(discoveryConfig.refreshIntervalMs);
  if (Number.isFinite(interval) && interval > 0) {
    discoveryTimer = setInterval(refreshDiscovery, Math.max(60000, interval));
    discoveryTimer.unref?.();
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(discoveryTimer);
  for (const state of states.values()) {
    state.stopping = true;
    clearInterval(state.reminder);
    clearTimeout(state.reconnectTimer);
    state.core?.destroy();
    state.selfCare?.destroy();
    state.view?.destroy();
    try { state.client?.end("Bot stopped"); } catch { /* already gone */ }
  }
  web?.stop();
  await memory.flush();
  setTimeout(() => process.exit(0), 250).unref?.();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

for (const state of states.values()) connect(state);
