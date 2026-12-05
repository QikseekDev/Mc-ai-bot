import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AIR_NAMES = new Set(["air", "cave_air", "void_air"]);

function chunkKey(x, z) {
  return x + ":" + z;
}

export class WorldView {
  constructor({ state, config = {}, logger }) {
    this.state = state;
    this.config = config;
    this.log = logger ?? console;
    this.radius = Math.max(4, Math.min(32, Math.floor(Number(config.radius) || 12)));
    this.maxChunks = Math.max(9, Math.floor(Number(config.maxChunks) || 64));
    this.verticalRange = Math.max(8, Math.min(64, Math.floor(Number(config.verticalRange) || 24)));
    this.chunks = new Map();
    this.factory = null;
    this.version = null;
    this.position = null;
    this.yaw = 0;
    this.pitch = 0;
    this.lastError = null;
  }

  handlePacket(name, packet) {
    if (name === "map_chunk") this.onChunk(packet);
    else if (name === "block_change") this.onBlockChange(packet);
    else if (name === "multi_block_change") this.onMultiBlockChange(packet);
    else if (name === "position" || name === "position_look") this.onPosition(packet);
  }

  onPosition(packet) {
    if (!packet) return;
    const flags = packet.flags;
    const relative = name => typeof flags === "number"
      ? Boolean(flags & ({ x: 0x01, y: 0x02, z: 0x04, yaw: 0x08, pitch: 0x10 }[name]))
      : Boolean(flags?.[name]);
    const current = this.position ?? { x: 0, y: 0, z: 0 };
    const x = relative("x") ? current.x + Number(packet.x || 0) : Number(packet.x);
    const y = relative("y") ? current.y + Number(packet.y || 0) : Number(packet.y);
    const z = relative("z") ? current.z + Number(packet.z || 0) : Number(packet.z);
    if (![x, y, z].every(Number.isFinite)) return;
    this.position = { x, y, z };
    if (packet.yaw !== undefined && Number.isFinite(Number(packet.yaw))) this.yaw = Number(packet.yaw);
    if (packet.pitch !== undefined && Number.isFinite(Number(packet.pitch))) this.pitch = Number(packet.pitch);
  }

  onChunk(packet) {
    const version = this.state.client?.version;
    if (!version || !packet || packet.chunkData === undefined) return;
    if (version !== this.version) {
      this.version = version;
      this.factory = null;
      this.chunks.clear();
    }
    if (!this.factory) {
      try {
        this.factory = require("prismarine-chunk")(version);
      } catch (error) {
        this.lastError = error.message;
        return;
      }
    }

    try {
      const chunk = new this.factory();
      chunk.load(packet.chunkData);
      this.chunks.set(chunkKey(packet.x, packet.z), chunk);
      this.prune();
      this.lastError = null;
    } catch (error) {
      this.lastError = error.message;
    }
  }

  onBlockChange(packet) {
    const location = packet?.location;
    if (!location) return;
    const chunk = this.chunks.get(chunkKey(Math.floor(location.x / 16), Math.floor(location.z / 16)));
    if (!chunk) return;
    const state = Number(packet.type ?? packet.state ?? packet.blockId);
    if (!Number.isFinite(state)) return;
    try {
      chunk.setBlockStateId({
        x: ((location.x % 16) + 16) % 16,
        y: Math.floor(location.y),
        z: ((location.z % 16) + 16) % 16
      }, state);
    } catch {
      // A block update outside the loaded chunk is not a view problem.
    }
  }

  onMultiBlockChange(packet) {
    if (!packet?.records || !packet.chunkCoordinates) return;
    const version = String(this.state.client?.version ?? "");
    if (/^1\.(?:[0-9]|1[0-5])(?:\.|$)/.test(version)) return;
    const section = packet.chunkCoordinates;
    const chunk = this.chunks.get(chunkKey(Math.floor(Number(section.x)), Math.floor(Number(section.z))));
    if (!chunk) return;
    for (const record of packet.records) {
      if (typeof record !== "number") continue;
      const x = Number(section.x) * 16 + ((record >>> 8) & 0xF);
      const y = Number(section.y) * 16 + (record & 0xF);
      const z = Number(section.z) * 16 + ((record >>> 4) & 0xF);
      const state = record >>> 12;
      try {
        chunk.setBlockStateId({ x: x & 15, y, z: z & 15 }, state);
      } catch {
        // Ignore cells outside the column.
      }
    }
  }

  prune() {
    if (this.chunks.size <= this.maxChunks || !this.position) return;
    const centreX = Math.floor(this.position.x / 16);
    const centreZ = Math.floor(this.position.z / 16);
    const entries = [...this.chunks.entries()].sort((a, b) => {
      const [ax, az] = a[0].split(":").map(Number);
      const [bx, bz] = b[0].split(":").map(Number);
      return Math.hypot(ax - centreX, az - centreZ) - Math.hypot(bx - centreX, bz - centreZ);
    });
    while (entries.length > this.maxChunks) {
      const [key] = entries.pop();
      this.chunks.delete(key);
    }
  }

  getMap(radius = this.radius) {
    if (!this.position) return { ready: false, reason: "Waiting for the bot's position.", chunks: this.chunks.size };
    const size = Math.max(4, Math.min(32, Math.floor(Number(radius) || this.radius)));
    const centreX = Math.floor(this.position.x);
    const centreZ = Math.floor(this.position.z);
    const centreY = Math.floor(this.position.y);
    const minY = centreY - this.verticalRange;
    const maxY = centreY + this.verticalRange;
    const cells = [];

    for (let dz = -size; dz <= size; dz++) {
      for (let dx = -size; dx <= size; dx++) {
        const x = centreX + dx;
        const z = centreZ + dz;
        const chunk = this.chunks.get(chunkKey(Math.floor(x / 16), Math.floor(z / 16)));
        if (!chunk) {
          cells.push(null);
          continue;
        }
        let found = null;
        for (let y = maxY; y >= minY; y--) {
          try {
            const block = chunk.getBlock({ x: ((x % 16) + 16) % 16, y, z: ((z % 16) + 16) % 16 });
            const name = String(block?.name ?? "").replace(/^minecraft:/, "");
            if (name && !AIR_NAMES.has(name)) {
              found = { name, y };
              break;
            }
          } catch {
            break;
          }
        }
        cells.push(found);
      }
    }

    return {
      ready: true,
      centre: { x: centreX, y: centreY, z: centreZ },
      radius: size,
      size: size * 2 + 1,
      yaw: this.yaw,
      pitch: this.pitch,
      chunks: this.chunks.size,
      cells
    };
  }

  status() {
    return {
      ready: Boolean(this.position),
      chunks: this.chunks.size,
      version: this.version,
      position: this.position ? { ...this.position } : null,
      yaw: this.yaw,
      pitch: this.pitch,
      lastError: this.lastError
    };
  }

  destroy() {
    this.chunks.clear();
    this.factory = null;
    this.version = null;
    this.position = null;
  }
}
