const GAMEMODES = { survival: 0, creative: 1, adventure: 2, spectator: 3 };

function gamemodeOf(packet) {
  if (!packet) return null;
  const named = packet.worldState?.gamemode
    ?? packet.worldState?.gameMode
    ?? packet.gameMode
    ?? packet.gamemode;
  if (typeof named === "string") {
    const mode = GAMEMODES[named.toLowerCase()];
    return Number.isFinite(mode) ? mode : null;
  }
  const mode = Number(named);
  return Number.isFinite(mode) ? mode : null;
}

function opLevelOf(packet) {
  if (!packet) return null;
  const status = Number(packet.entityStatus);
  if (!Number.isFinite(status) || status < 24 || status > 28) return null;
  return status - 24;
}

export class SelfCare {
  constructor({ state, config = {}, logger }) {
    this.state = state;
    this.config = config;
    this.log = logger ?? console;
    this.enabled = config.enabled !== false;
    this.op = config.op !== false;
    this.creative = config.creative !== false;
    this.unmute = config.unmute !== false;
    this.unmuteOnJoin = config.unmuteOnJoin !== false;

    this.opCommand = String(config.opCommand ?? "op @s[type=player]");
    this.creativeCommand = String(config.creativeCommand ?? "gmc {username}");
    this.unmuteCommand = String(config.unmuteCommand ?? "unmute {username}");

    this.opDelayMs = Math.max(0, Number(config.opDelayMs) || 1500);
    this.creativeDelayMs = Math.max(0, Number(config.creativeDelayMs) || 2500);
    this.unmuteDelayMs = Math.max(0, Number(config.unmuteDelayMs) || 4000);
    this.opRetryMs = Math.max(1000, Number(config.opRetryMs) || 5000);
    this.creativeRetryMs = Math.max(1000, Number(config.creativeRetryMs) || 3000);
    this.opMaxTries = Math.max(1, Number(config.opMaxTries) || 3);
    this.creativeMaxTries = Math.max(1, Number(config.creativeMaxTries) || 3);
    this.coreBuildDelayMs = Math.max(0, Number(config.coreBuildDelayMs) || 2000);

    this.ready = false;
    this.entityId = null;
    this.opLevel = 0;
    this.gamemode = null;
    this.muted = false;
    this.opTries = 0;
    this.creativeTries = 0;
    this.nextOpAt = 0;
    this.nextCreativeAt = 0;
    this.opGaveUp = false;
    this.creativeGaveUp = false;
    this.timers = new Set();
  }

  get username() {
    return this.state.server?.username ?? "bot";
  }

  handlePacket(name, packet) {
    if (name === "login") this.onLogin(packet);
    else if (name === "respawn") {
      this.gamemode = gamemodeOf(packet);
      if (this.gamemode !== 1) this.ensureCreative({ immediate: true });
    } else if (name === "entity_status") this.onEntityStatus(packet);
    else if (name === "game_state_change") this.onGameState(packet);
    else if (name === "abilities") this.onAbilities(packet);
  }

  onLogin(packet) {
    this.ready = true;
    this.entityId = packet?.entityId ?? null;
    this.opLevel = 0;
    this.gamemode = gamemodeOf(packet);
    this.muted = false;
    this.opTries = 0;
    this.creativeTries = 0;
    this.nextOpAt = 0;
    this.nextCreativeAt = 0;
    this.opGaveUp = false;
    this.creativeGaveUp = false;

    if (!this.enabled) return;

    this.later(() => this.askOp(), this.opDelayMs);
    this.later(() => this.state.core?.build("after op"), this.opDelayMs + this.coreBuildDelayMs);
    this.later(() => this.ensureCreative(), this.opDelayMs + this.creativeDelayMs);
    if (this.unmuteOnJoin) {
      this.later(() => this.unmuteMe(true), this.opDelayMs + this.unmuteDelayMs);
    }
  }

  onEntityStatus(packet) {
    const level = opLevelOf(packet);
    if (level === null) return;
    if (this.entityId !== null && Number(packet.entityId) !== Number(this.entityId)) return;
    if (level > 0) {
      this.opLevel = level;
      this.opTries = 0;
      this.nextOpAt = 0;
      this.opGaveUp = false;
      this.log.info?.("[selfcare] Op confirmed.");
      this.state.core?.build("op confirmed", { force: true });
      this.ensureCreative({ immediate: true });
      if (this.muted) this.unmuteMe();
      return;
    }

    this.opLevel = 0;
    this.opTries = 0;
    this.nextOpAt = 0;
    this.opGaveUp = false;
    this.askOp({ immediate: true });
  }

  onGameState(packet) {
    const reason = packet?.reason;
    if (!(reason === "change_game_mode" || Number(reason) === 3)) return;
    this.gamemode = gamemodeOf(packet);
    if (this.gamemode !== 1) this.ensureCreative({ immediate: true });
  }

  onAbilities(packet) {
    if (!packet || typeof packet.flags !== "number") return;
    if (packet.flags & 0x08) {
      this.gamemode = 1;
      this.creativeTries = 0;
      this.creativeGaveUp = false;
      return;
    }
    if (this.gamemode === null || this.gamemode === 1) {
      this.gamemode = 0;
      this.ensureCreative({ immediate: true });
    }
  }

  onMessage(line) {
    const text = String(line ?? "").toLowerCase();
    if (!text) return false;
    if (text.includes("you have been muted") || text.includes("your voice has been silenced") || text.includes("you are muted")) {
      this.muted = true;
      this.unmuteMe();
      return false;
    }
    if (text.includes("you can now talk again") || text.includes("you have been unmuted") || text.includes("not muted")) {
      this.muted = false;
      return false;
    }
    return false;
  }

  hasOp() {
    return this.opLevel > 0 || Boolean(this.state.core?.ready);
  }

  askOp({ immediate = false } = {}) {
    if (!this.ready || !this.enabled || !this.op) return;
    if (this.hasOp()) return;
    if (this.opTries >= this.opMaxTries) {
      if (!this.opGaveUp) {
        this.opGaveUp = true;
        this.log.info?.("[selfcare] No op after " + this.opTries + " ask(s); not asking again on this connection.");
      }
      return;
    }
    if (!immediate && Date.now() < this.nextOpAt) return;

    this.opTries += 1;
    this.nextOpAt = Date.now() + this.opRetryMs * this.opTries;
    this.log.info?.("[selfcare] Asking for op (" + this.opTries + "/" + this.opMaxTries + ").");
    this.runChat(this.opCommand);
    this.later(() => {
      if (this.ready && !this.hasOp()) this.askOp();
    }, this.opRetryMs * this.opTries);
  }

  ensureCreative({ immediate = false } = {}) {
    if (!this.ready || !this.enabled || !this.creative) return;
    if (this.gamemode === 1) {
      this.creativeTries = 0;
      this.creativeGaveUp = false;
      return;
    }
    if (!this.hasOp()) {
      this.askOp({ immediate });
      return;
    }
    if (this.creativeTries >= this.creativeMaxTries) {
      if (!this.creativeGaveUp) {
        this.creativeGaveUp = true;
        this.log.info?.("[selfcare] Creative was not confirmed after " + this.creativeTries + " ask(s).");
      }
      return;
    }
    if (!immediate && Date.now() < this.nextCreativeAt) return;

    this.creativeTries += 1;
    this.nextCreativeAt = Date.now() + this.creativeRetryMs * this.creativeTries;
    const command = this.creativeCommand.replaceAll("{username}", this.username);
    this.log.info?.("[selfcare] Asking for creative (" + this.creativeTries + "/" + this.creativeMaxTries + ").");
    this.run(command);
    this.later(() => {
      if (this.ready && this.gamemode !== 1) this.ensureCreative();
    }, this.creativeRetryMs);
  }

  unmuteMe(onJoin = false) {
    if (!this.ready || !this.enabled || !this.unmute) return;
    if (!onJoin && !this.muted) return;
    if (!this.hasOp()) {
      this.askOp();
      return;
    }
    const command = this.unmuteCommand.replaceAll("{username}", this.username);
    this.log.info?.("[selfcare] Asking to be unmuted.");
    this.run(command);
  }

  run(command, { chat = false } = {}) {
    const text = String(command ?? "").replace(/^\/+/, "").trim();
    if (!text) return false;
    if (!chat && this.state.core?.ready) {
      const result = this.state.core.run(text, { via: "core" });
      if (result.ok) return true;
    }
    return this.runChat(text);
  }

  runChat(command) {
    const client = this.state.client;
    if (!client || client.ended || typeof client.chat !== "function") return false;
    try {
      client.chat("/" + String(command ?? "").replace(/^\/+/, ""));
      return true;
    } catch (error) {
      this.log.info?.("[selfcare] Command failed: " + error.message);
      return false;
    }
  }

  later(fn, ms) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.ready) fn();
    }, Math.max(0, Number(ms) || 0));
    timer.unref?.();
    this.timers.add(timer);
    return timer;
  }

  destroy() {
    this.ready = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.opLevel = 0;
    this.gamemode = null;
    this.muted = false;
  }
}
