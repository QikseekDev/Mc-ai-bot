import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const EMPTY = () => ({ version: 1, servers: {} });

function key(value) {
  return String(value ?? "").trim().toLowerCase();
}

function text(value, max = 4000) {
  return String(value ?? "").replace(/\r/g, "").trim().slice(0, max);
}

// Older prompts produced assistant replies that listed internal tools. Keep them
// out of the model context so the bot stops copying that format.
function isLegacyToolInventory(message) {
  if (message?.role !== "assistant") return false;
  const content = String(message.content ?? "");
  return /(several tools available|available tools|tools available|my tools)/i.test(content)
    && /(^|\n)\s*[-*]\s/.test(content);
}

export class MemoryStore {
  constructor(config = {}) {
    this.file = path.resolve(config.file ?? "./data/memory.json");
    this.maxMessages = Math.max(4, Math.floor(Number(config.maxMessages) || 40));
    this.maxNotes = Math.max(1, Math.floor(Number(config.maxNotes) || 20));
    this.data = EMPTY();
    this.dirty = false;
    this.saveTimer = null;
    this.saving = null;
    this.log = config.logger ?? console;
  }

  async init() {
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.servers && typeof parsed.servers === "object") {
        this.data = { version: 1, servers: parsed.servers };
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.log.error?.("[memory] Could not read " + this.file + ": " + error.message);
        try {
          await rename(this.file, this.file + ".corrupt-" + Date.now());
        } catch {
          // A backup is best effort; starting empty is the important part.
        }
      }
    }
    return this;
  }

  server(serverId) {
    const id = key(serverId) || "unknown";
    if (!this.data.servers[id]) this.data.servers[id] = { notes: [], players: {} };
    const server = this.data.servers[id];
    if (!Array.isArray(server.notes)) server.notes = [];
    if (!server.players || typeof server.players !== "object") server.players = {};
    return server;
  }

  player(serverId, player) {
    const name = key(player) || "unknown";
    const server = this.server(serverId);
    if (!server.players[name]) {
      server.players[name] = { messages: [], notes: [], updatedAt: 0 };
    }
    const entry = server.players[name];
    if (!Array.isArray(entry.messages)) entry.messages = [];
    if (!Array.isArray(entry.notes)) entry.notes = [];
    return entry;
  }

  getMessages(serverId, player, limit = 12) {
    const count = Math.max(0, Math.floor(Number(limit) || 0));
    if (!count) return [];
    return this.player(serverId, player).messages
      .filter(message => !isLegacyToolInventory(message))
      .slice(-count)
      .map(message => ({ role: message.role, content: message.content }));
  }

  addExchange(serverId, player, prompt, answer) {
    const entry = this.player(serverId, player);
    entry.messages.push(
      { role: "user", content: text(prompt, 1500) },
      { role: "assistant", content: text(answer, 4000) }
    );
    entry.messages = entry.messages.slice(-this.maxMessages);
    entry.updatedAt = Date.now();
    this.scheduleSave();
  }

  addNote(serverId, player, note, scope = "player") {
    const value = text(note, 300);
    if (!value) return false;
    const entry = scope === "server" ? this.server(serverId) : this.player(serverId, player);
    if (!entry.notes.includes(value)) entry.notes.push(value);
    entry.notes = entry.notes.slice(-this.maxNotes);
    if (scope === "server") this.data.servers[key(serverId) || "unknown"].updatedAt = Date.now();
    else this.player(serverId, player).updatedAt = Date.now();
    this.scheduleSave();
    return true;
  }

  getNotes(serverId, player) {
    const server = this.server(serverId);
    return {
      server: server.notes.slice(-this.maxNotes),
      player: this.player(serverId, player).notes.slice(-this.maxNotes)
    };
  }

  // Read-only view of what the bot already knows about a player, without
  // creating an empty entry just to answer "have we met?".
  getProfile(serverId, player) {
    const entry = this.data.servers[key(serverId) || "unknown"]?.players?.[key(player)];
    if (!entry) return { known: false, exchanges: 0, notes: 0, lastSeen: 0 };
    return {
      known: true,
      exchanges: Math.floor((Array.isArray(entry.messages) ? entry.messages.length : 0) / 2),
      notes: Array.isArray(entry.notes) ? entry.notes.length : 0,
      lastSeen: Number(entry.updatedAt) || 0
    };
  }

  reset(serverId, player) {
    const server = this.server(serverId);
    const name = key(player);
    delete server.players[name];
    this.scheduleSave();
  }

  scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 500);
    this.saveTimer.unref?.();
  }

  async save() {
    if (!this.dirty) return;
    if (this.saving) return this.saving;
    this.dirty = false;
    this.saving = (async () => {
      const temporary = this.file + ".tmp";
      try {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(temporary, JSON.stringify(this.data, null, 2) + "\n", "utf8");
        await rename(temporary, this.file);
      } catch (error) {
        this.dirty = true;
        this.log.error?.("[memory] Save failed: " + error.message);
      } finally {
        this.saving = null;
        if (this.dirty) this.scheduleSave();
      }
    })();
    return this.saving;
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.save();
  }
}
