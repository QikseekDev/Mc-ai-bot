import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AIR = 0;

function clamp(value, min, max) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) ? Math.min(Math.max(number, min), max) : min;
}

function keyOf(cell) {
  return Math.floor(cell.x) + ":" + Math.floor(cell.y) + ":" + Math.floor(cell.z);
}

function simplifyNbt(value, depth = 0) {
  if (depth > 64 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(child => simplifyNbt(child, depth + 1));
  if (typeof value.type === "string" && Object.hasOwn(value, "value")) {
    const inner = value.value;
    if (value.type === "compound") {
      const out = {};
      for (const [name, child] of Object.entries(inner || {})) out[name] = simplifyNbt(child, depth + 1);
      return out;
    }
    if (value.type === "list") {
      const items = inner && Array.isArray(inner.value) ? inner.value : [];
      return items.map(child => simplifyNbt(child, depth + 1));
    }
    return simplifyNbt(inner, depth + 1);
  }
  const out = {};
  for (const [name, child] of Object.entries(value)) out[name] = simplifyNbt(child, depth + 1);
  return out;
}

function isCommandBlockNbt(nbt) {
  const data = simplifyNbt(nbt);
  if (!data || typeof data !== "object") return false;
  const id = String(data.id ?? "");
  if (id.includes("command_block")) return true;
  return data.Command !== undefined && (
    data.auto !== undefined ||
    data.TrackOutput !== undefined ||
    data.SuccessCount !== undefined ||
    data.UpdateLastExecution !== undefined
  );
}

export class MinecraftCore {
  constructor({ state, config = {}, logger }) {
    this.state = state;
    this.config = config;
    this.log = logger ?? console;
    this.enabled = config.enabled !== false;
    this.width = clamp(config.width ?? 2, 1, 4);
    this.height = clamp(config.height ?? 1, 1, 4);
    this.depth = clamp(config.depth ?? 2, 1, 4);
    this.offsetY = Number(config.offsetY ?? 2);
    this.offsets = Array.isArray(config.offsets) && config.offsets.length
      ? config.offsets.map(Number).filter(Number.isFinite)
      : [this.offsetY, -3, 4, -5, -1, 6];
    this.block = String(config.block ?? "minecraft:repeating_command_block");
    this.mode = /chain_command_block$/.test(this.block) ? 0
      : /repeating_command_block$/.test(this.block) ? 1
        : 2;
    this.commandTtlMs = config.commandTtlMs === undefined
      ? 500
      : Math.max(0, Number(config.commandTtlMs) || 0);
    this.buildDelayMs = Math.max(250, Number(config.buildDelayMs) || 1500);
    this.verifyTimeoutMs = Math.max(250, Number(config.verifyTimeoutMs) || 2500);
    this.retryMs = Math.max(1000, Number(config.retryMs) || 5000);
    this.maxBuildTries = Math.max(1, Number(config.maxBuildTries) || 5);
    this.moveDistance = Math.max(16, Number(config.moveDistance) || 64);
    this.fallbackToChat = config.fallbackToChat !== false;

    this.position = null;
    this.origin = null;
    this.bounds = null;
    this.cells = [];
    this.cursor = 0;
    this.ready = false;
    this.verified = false;
    this.building = false;
    this.buildTries = 0;
    this.nextBuildAt = 0;
    this.buildTimer = null;
    this.verifyTimer = null;
    this.clearTimers = new Map();
    this.pendingQuery = null;
    this.queryId = 1;
    this.lastError = null;
    this.data = null;
  }

  handlePacket(name, packet) {
    if (name === "position" || name === "position_look") this.onPosition(packet);
    else if (name === "block_change") this.onBlockChange(packet);
    else if (name === "multi_block_change") this.onMultiBlockChange(packet);
    else if (name === "nbt_query_response") this.onQueryResponse(packet);
    else if (name === "login" || name === "respawn") this.onWorldChange();
  }

  status() {
    return {
      enabled: this.enabled,
      ready: this.ready,
      verified: this.verified,
      building: this.building,
      buildTries: this.buildTries,
      origin: this.origin ? { ...this.origin } : null,
      bounds: this.bounds ? { ...this.bounds } : null,
      cells: this.cells.length,
      lastError: this.lastError
    };
  }

  onWorldChange() {
    this.position = null;
    this.reset();
    this.buildTries = 0;
    this.nextBuildAt = 0;
  }

  onPosition(packet) {
    if (!packet) return;
    const flags = packet.flags;
    const relative = name => typeof flags === "number"
      ? Boolean(flags & ({ x: 0x01, y: 0x02, z: 0x04 }[name]))
      : Boolean(flags?.[name]);
    const current = this.position ?? { x: 0, y: 0, z: 0 };
    const x = relative("x") ? current.x + Number(packet.x || 0) : Number(packet.x);
    const y = relative("y") ? current.y + Number(packet.y || 0) : Number(packet.y);
    const z = relative("z") ? current.z + Number(packet.z || 0) : Number(packet.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.position = { x, y, z };

    if (this.ready && this.origin) {
      const centreX = this.origin.x + (this.width - 1) / 2;
      const centreZ = this.origin.z + (this.depth - 1) / 2;
      if (Math.hypot(x - centreX, z - centreZ) > this.moveDistance) {
        this.log.info?.("[core] Bot moved away; rebuilding the core.");
        this.reset();
        this.build("moved", { force: true });
      }
    }
  }

  build(reason = "startup", { force = false } = {}) {
    if (!this.enabled) return false;
    if (this.ready || this.building) return false;
    if (!this.position) return false;
    if (force) {
      this.buildTries = 0;
      this.nextBuildAt = 0;
    }
    if (Date.now() < this.nextBuildAt) return false;
    if (this.buildTries >= this.maxBuildTries) {
      this.nextBuildAt = Date.now() + 300000;
      this.buildTries = 0;
      this.log.info?.("[core] Giving up for now; retrying in 5 minutes.");
      const timer = setTimeout(() => this.build("slow retry"), 300000);
      timer.unref?.();
      return false;
    }

    const offset = this.offsets[this.buildTries % this.offsets.length] ?? this.offsetY;
    const origin = {
      x: Math.floor(this.position.x) - Math.floor(this.width / 2),
      y: Math.floor(this.position.y) + Number(offset),
      z: Math.floor(this.position.z) - Math.floor(this.depth / 2)
    };
    this.origin = origin;
    this.bounds = {
      x: origin.x + this.width - 1,
      y: origin.y + this.height - 1,
      z: origin.z + this.depth - 1
    };
    this.cells = [];
    for (let x = origin.x; x <= this.bounds.x; x++) {
      for (let y = origin.y; y <= this.bounds.y; y++) {
        for (let z = origin.z; z <= this.bounds.z; z++) this.cells.push({ x, y, z });
      }
    }
    this.cursor = 0;

    const command = "fill " + origin.x + " " + origin.y + " " + origin.z + " " +
      this.bounds.x + " " + this.bounds.y + " " + this.bounds.z + " " + this.block;
    if (!this.sendChatCommand(command)) {
      this.lastError = "Could not send the core fill.";
      this.buildFailed(this.lastError);
      return false;
    }

    this.building = true;
    this.buildTries += 1;
    this.lastError = null;
    this.log.info?.("[core] Building " + this.width + "x" + this.height + "x" + this.depth +
      " core at " + origin.x + " " + origin.y + " " + origin.z + " (" + reason + ")");
    this.buildTimer = setTimeout(() => this.verifyBuild(), this.buildDelayMs);
    this.buildTimer.unref?.();
    return true;
  }

  verifyBuild() {
    this.buildTimer = null;
    if (!this.building) return;
    if (!this.cells.length || !this.sendQuery(this.cells[0])) {
      this.markReady("unverified");
      return;
    }
    this.verifyTimer = setTimeout(() => {
      this.verifyTimer = null;
      if (this.building) this.markReady("unverified");
    }, this.verifyTimeoutMs);
    this.verifyTimer.unref?.();
  }

  sendQuery(cell) {
    const client = this.state.client;
    if (!client || typeof client.write !== "function") return false;
    const transactionId = this.queryId++;
    this.pendingQuery = { transactionId, cell: { ...cell } };
    try {
      client.write("query_block_nbt", {
        transactionId,
        location: { x: cell.x, y: cell.y, z: cell.z }
      });
      return true;
    } catch (error) {
      this.pendingQuery = null;
      this.lastError = error.message;
      return false;
    }
  }

  onQueryResponse(packet) {
    if (!packet || !this.pendingQuery) return;
    if (Number(packet.transactionId) !== Number(this.pendingQuery.transactionId)) return;
    this.pendingQuery = null;
    if (this.verifyTimer) {
      clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
    }
    if (isCommandBlockNbt(packet.nbt)) this.markReady("block query");
    else this.buildFailed("the command block was not there");
  }

  markReady(via) {
    if (this.buildTimer) clearTimeout(this.buildTimer);
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.buildTimer = null;
    this.verifyTimer = null;
    this.building = false;
    this.ready = true;
    this.verified = via !== "unverified";
    this.buildTries = 0;
    this.nextBuildAt = 0;
    this.cursor = 0;
    this.lastError = null;
    this.log.info?.("[core] Core ready (" + via + ").");
  }

  buildFailed(reason) {
    if (this.buildTimer) clearTimeout(this.buildTimer);
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.buildTimer = null;
    this.verifyTimer = null;
    this.building = false;
    this.ready = false;
    this.verified = false;
    this.lastError = String(reason || "unknown error");
    const delay = Math.min(this.retryMs * Math.max(1, this.buildTries), 60000);
    this.nextBuildAt = Date.now() + delay;
    this.log.info?.("[core] Build failed: " + this.lastError + "; retrying in " + Math.ceil(delay / 1000) + "s.");
    if (this.buildTries < this.maxBuildTries) {
      const timer = setTimeout(() => this.build("retry"), delay);
      timer.unref?.();
    }
  }

  run(command, { via = "chat" } = {}) {
    const text = String(command ?? "").replace(/[\r\n\t]/g, " ").trim();
    if (!text) return { ok: false, error: "The command is empty." };
    // Command blocks take vanilla commands without a slash, but WorldEdit's
    // //set must keep both slashes.
    const forCore = text.startsWith("//") ? text : text.replace(/^\//, "");
    const mode = via === "core" ? "core" : "chat";

    if (mode === "core") {
      if (this.ready) {
        const cell = this.nextCell();
        if (cell && this.writeCommand(cell, forCore)) {
          this.scheduleClear(cell);
          return { ok: true, via: "core", confirmed: false, cell: { ...cell } };
        }
      }
      if (this.fallbackToChat && this.sendChatCommand(text)) {
        return { ok: true, via: "chat", confirmed: false, fallback: true };
      }
      return {
        ok: false,
        error: this.ready ? "Could not write to the core." : "The core is not ready yet."
      };
    }

    if (this.sendChatCommand(text)) {
      return { ok: true, via: "chat", confirmed: false };
    }
    return { ok: false, error: "Could not send the command through chat." };
  }

  writeCommand(cell, command) {
    const client = this.state.client;
    if (!client || typeof client.write !== "function") return false;
    try {
      client.write("update_command_block", {
        location: { x: cell.x, y: cell.y, z: cell.z },
        command: String(command ?? "").slice(0, 32000),
        mode: this.mode,
        flags: 0b101
      });
      return true;
    } catch (error) {
      this.lastError = error.message;
      return false;
    }
  }

  scheduleClear(cell) {
    if (!this.commandTtlMs) return;
    const key = keyOf(cell);
    const pending = this.clearTimers.get(key);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.clearTimers.delete(key);
      if (!this.ready) return;
      this.writeCommand(cell, "");
    }, this.commandTtlMs);
    timer.unref?.();
    this.clearTimers.set(key, timer);
  }

  nextCell() {
    if (!this.cells.length) return null;
    for (let step = 0; step < this.cells.length; step++) {
      const cell = this.cells[this.cursor++ % this.cells.length];
      if (!this.clearTimers.has(keyOf(cell))) return cell;
    }
    return this.cells[this.cursor++ % this.cells.length];
  }

  sendChatCommand(command) {
    const client = this.state.client;
    if (!client || client.ended || typeof client.chat !== "function") return false;
    const text = String(command ?? "").replace(/[\r\n\t]/g, " ").trim();
    if (!text) return false;
    try {
      client.chat(text.startsWith("/") ? text : "/" + text);
      return true;
    } catch (error) {
      this.lastError = error.message;
      return false;
    }
  }

  noteMessage(line) {
    const text = String(line ?? "");
    if (/^(?:Command set\b|advMode\.setCommand|commands\.setblock\.success|Changed the block at)/i.test(text)) {
      return true;
    }

    const success = /commands\.fill\.success(\d+)/i.exec(text) || /Successfully filled (\d+)/i.exec(text);
    if (success) {
      if (this.building) this.markReady("fill message");
      return true;
    }

    const failed = /commands\.fill\.failed/i.test(text) ||
      /No blocks were filled/i.test(text) ||
      (/^(?:Unknown command|You do not have permission|You don't have permission)/i.test(text) && this.building);
    if (failed) {
      if (this.building) this.buildFailed("the fill was rejected");
      return true;
    }
    return false;
  }

  onBlockChange(packet) {
    if (!this.ready || !this.origin || !packet?.location) return;
    if (!this.inside(packet.location)) return;
    const state = Number(packet.type ?? packet.state ?? packet.blockId);
    if (!Number.isFinite(state)) return;
    if (state === AIR || !this.isCommandBlockState(state)) this.damage("block change");
  }

  onMultiBlockChange(packet) {
    if (!this.ready || !this.origin || !packet?.records || !packet.chunkCoordinates) return;
    const version = String(this.state.client?.version ?? "");
    if (/^1\.(?:[0-9]|1[0-5])(?:\.|$)/.test(version)) return;
    const section = packet.chunkCoordinates;
    if (!Number.isFinite(Number(section.x))) return;
    for (const record of packet.records) {
      if (typeof record !== "number") continue;
      const x = Number(section.x) * 16 + ((record >>> 8) & 0xF);
      const y = Number(section.y) * 16 + (record & 0xF);
      const z = Number(section.z) * 16 + ((record >>> 4) & 0xF);
      const state = record >>> 12;
      if (!this.inside({ x, y, z })) continue;
      if (state === AIR || !this.isCommandBlockState(state)) {
        this.damage("multi block change");
        return;
      }
    }
  }

  isCommandBlockState(state) {
    const data = this.minecraftData();
    const block = data?.blocksByStateId?.[state];
    if (!block) return true;
    return String(block.name ?? "").includes("command_block");
  }

  minecraftData() {
    if (this.data !== null) return this.data || null;
    try {
      this.data = require("minecraft-data")(this.state.client?.version);
    } catch {
      this.data = false;
    }
    return this.data || null;
  }

  inside(location) {
    if (!this.origin || !this.bounds) return false;
    const x = Math.floor(Number(location.x));
    const y = Math.floor(Number(location.y));
    const z = Math.floor(Number(location.z));
    if (![x, y, z].every(Number.isFinite)) return false;
    return x >= this.origin.x && x <= this.bounds.x &&
      y >= this.origin.y && y <= this.bounds.y &&
      z >= this.origin.z && z <= this.bounds.z;
  }

  damage(reason) {
    if (!this.ready) return;
    this.ready = false;
    this.verified = false;
    this.log.info?.("[core] Core damaged (" + reason + "); rebuilding.");
    const timer = setTimeout(() => this.build("repair", { force: true }), 1000);
    timer.unref?.();
  }

  reset() {
    if (this.buildTimer) clearTimeout(this.buildTimer);
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.buildTimer = null;
    this.verifyTimer = null;
    for (const timer of this.clearTimers.values()) clearTimeout(timer);
    this.clearTimers.clear();
    this.pendingQuery = null;
    this.ready = false;
    this.verified = false;
    this.building = false;
    this.origin = null;
    this.bounds = null;
    this.cells = [];
    this.cursor = 0;
  }

  destroy() {
    this.reset();
    this.position = null;
    this.lastError = null;
  }
}
