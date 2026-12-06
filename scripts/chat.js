import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import process from "node:process";
import { Sandbox } from "../src/sandbox.js";
import { MemoryStore } from "../src/memory.js";
import { ReportWriter } from "../src/report.js";
import { createAI } from "../src/ai.js";
import { KaboomWiki } from "../src/wiki.js";
import { buildTriggers } from "../src/text.js";
import { loadApiKeys } from "../src/keys.js";

function usage() {
  return [
    "Usage: npm run chat -- [options] [message]",
    "",
    "Options:",
    "  --player <name>   Player name used for memory (default: local)",
    "  --server <id>     Server id used for memory (default: first configured server)",
    "  --reset           Clear saved memory for this player/server before starting",
    "  --notes           Print saved notes and exit when no message is given",
    "  --history <n>     Number of previous messages to include (default: config)",
    "  --no-memory       Do not read or write persistent memory",
    "  --help            Show this help",
    "",
    "With no message, starts an interactive chat. Interactive commands:",
    "  /reset  /notes  /server <id>  /player <name>  /help  /exit"
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    player: "local",
    server: "",
    reset: false,
    notes: false,
    noMemory: false,
    history: null,
    message: "",
    help: false
  };
  const words = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--reset") options.reset = true;
    else if (arg === "--notes") options.notes = true;
    else if (arg === "--no-memory") options.noMemory = true;
    else if (arg === "--player") options.player = argv[++index] ?? options.player;
    else if (arg.startsWith("--player=")) options.player = arg.slice("--player=".length);
    else if (arg === "--server") options.server = argv[++index] ?? options.server;
    else if (arg.startsWith("--server=")) options.server = arg.slice("--server=".length);
    else if (arg === "--history") options.history = Number(argv[++index]);
    else if (arg.startsWith("--history=")) options.history = Number(arg.slice("--history=".length));
    else words.push(arg);
  }

  options.message = words.join(" ").trim();
  return options;
}

function contextFor(serverId, player) {
  const configured = configuredServers
    .map(server => "- " + server.id + " (" + server.host + ":" + server.port + ")")
    .join("\n");
  return [
    "This is a local CLI test session; the bot is not connected to a Minecraft server.",
    "You are talking to the player " + player + ".",
    "Server: " + serverId,
    configured ? "Configured servers:\n" + configured : "",
    "Date: " + new Date().toISOString()
  ].filter(Boolean).join("\n");
}

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const { keys: apiKeys, bad: badKeyNames } = loadApiKeys();
if (badKeyNames.length) {
  console.error("Ignoring " + badKeyNames.join(", ") + ": contains non-ByteString characters. Replace it with the original ASCII API key.");
}
if (!apiKeys.length) {
  console.error("Missing NVIDIA_API_KEY. Put it in .env or export it before running.");
  process.exit(1);
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(usage());
  process.exit(0);
}

const configuredServers = Array.isArray(config.minecraft?.servers)
  ? config.minecraft.servers.filter(server => server?.enabled !== false)
  : [];
let serverId = options.server || configuredServers[0]?.id || config.discovery?.username || "local";
let player = options.player || "local";

const sandbox = new Sandbox(config.sandbox);
await sandbox.init();

const wiki = new KaboomWiki({ ...config.wiki, logger: console });
await wiki.init();
wiki.refreshInBackground();

const memory = options.noMemory
  ? null
  : new MemoryStore({ ...config.memory, logger: console });
if (memory) await memory.init();

const reports = new ReportWriter({ ...config.reports, logger: console });
const aiConfig = { ...config, ai: { ...config.ai } };
if (Number.isFinite(options.history)) {
  aiConfig.ai.historyMessages = Math.max(0, Math.floor(options.history));
}
const ai = createAI({ config: aiConfig, apiKey: apiKeys, memory, reportWriter: reports, logger: console });

function printNotes() {
  if (!memory) {
    console.log("Memory is disabled (--no-memory).");
    return;
  }
  const notes = memory.getNotes(serverId, player);
  console.log("Server notes (" + serverId + "):");
  console.log(notes.server.length ? notes.server.map(note => "- " + note).join("\n") : "(none)");
  console.log("");
  console.log("Player notes (" + player + "):");
  console.log(notes.player.length ? notes.player.map(note => "- " + note).join("\n") : "(none)");
}

function resetMemory() {
  if (!memory) {
    console.log("Memory is disabled (--no-memory).");
    return;
  }
  memory.reset(serverId, player);
  console.log("Cleared memory for " + player + " on " + serverId + ".");
}

async function ask(prompt) {
  const toolHandlers = {};
  if (sandbox.searchEnabled) toolHandlers.webSearch = query => sandbox.search(query);
  if (sandbox.fetchEnabled) toolHandlers.webFetch = url => sandbox.safeFetch(url);
  if (wiki.enabled) {
    toolHandlers.wikiSearch = query => wiki.search(query);
    toolHandlers.wikiPage = title => wiki.page(title);
  }
  return await ai.ask({
    serverId,
    serverName: serverId,
    player,
    prompt,
    context: contextFor(serverId, player),
    wikiContext: wiki.promptContext(),
    allowCommands: false,
    triggers: buildTriggers(config.chat.trigger, config.discovery?.username ?? "vojta_b"),
    toolHandlers
  });
}

if (options.reset) resetMemory();

if (options.message) {
  if (options.notes) {
    printNotes();
    console.log("");
  }
  try {
    console.log(await ask(options.message));
  } catch (error) {
    console.error("error: " + error.message);
    await memory?.flush();
    process.exit(1);
  }
  await memory?.flush();
  process.exit(0);
}

if (options.notes) {
  printNotes();
  await memory?.flush();
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log("MC AI local test chat. Type /help for commands, /exit to quit.");
console.log("Server: " + serverId + "  Player: " + player + (memory ? "" : "  (memory disabled)"));
console.log("");

while (true) {
  let line;
  try {
    line = await rl.question("you> ");
  } catch {
    break;
  }

  const text = line.trim();
  if (!text) continue;
  if (text === "/exit" || text === "/quit") break;
  if (text === "/help") {
    console.log(usage());
    console.log("");
    continue;
  }
  if (text === "/notes") {
    printNotes();
    console.log("");
    continue;
  }
  if (text === "/reset") {
    resetMemory();
    continue;
  }
  if (text.startsWith("/server ")) {
    serverId = text.slice("/server ".length).trim() || serverId;
    console.log("Server is now " + serverId + ".");
    continue;
  }
  if (text.startsWith("/player ")) {
    player = text.slice("/player ".length).trim() || player;
    console.log("Player is now " + player + ".");
    continue;
  }

  try {
    const answer = await ask(text);
    console.log("ai> " + String(answer).replace(/\n/g, "\n    "));
    console.log("");
  } catch (error) {
    console.error("error: " + error.message);
    console.log("");
  }
}

rl.close();
await memory?.flush();
