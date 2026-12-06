import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";

import { discoverServers } from "../src/discovery.js";
import { MemoryStore } from "../src/memory.js";
import { ReportWriter } from "../src/report.js";
import { Sandbox, tokenizeCommand, validateShellCommand } from "../src/sandbox.js";
import { createAI, extractInlineToolCalls, isToolInventoryAnswer, stripLeadingEcho } from "../src/ai.js";
import { MinecraftCore } from "../src/core.js";
import { SelfCare } from "../src/selfcare.js";
import { WorldView } from "../src/view.js";
import { WebUI } from "../src/web.js";
import { buildTriggers, matchTrigger, splitChatMessage } from "../src/text.js";
import { KaboomWiki, cleanWikitext } from "../src/wiki.js";
import { nextConnectionAction, maxConnectAttempts } from "../src/reconnect.js";
import { sendChunks, CHAT_CHUNK_DELAY_MS } from "../src/send.js";
import { loadApiKeys } from "../src/keys.js";

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = await mkdtemp(path.join(tmpdir(), "mcai-smoke-"));
let failures = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log("ok   " + name);
  } catch (error) {
    failures += 1;
    console.error("FAIL " + name + ": " + error.stack);
  }
}

await test("discovery filters, dedupes, normalizes", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    async text() {
      return JSON.stringify([
        { id: "a", hostname: "Example.ORG.", port: 25565, metadata: { name: "Example", down: false, premium: false }, raw: { address: "example.org", forced_hostname: "play.example.org" } },
        { id: "b", hostname: "example.org", port: 25565, metadata: { name: "Duplicate" } },
        { id: "c", hostname: "down.example.org", port: 25565, metadata: { name: "Down", down: true } },
        { id: "d", hostname: "paid.example.org", port: 25565, metadata: { name: "Paid", premium: true } },
        { id: "e", hostname: "127.0.0.1", port: 25565, metadata: { name: "Local" } },
        { id: "f", hostname: "bad", port: 99999, metadata: { name: "Bad port" } }
      ]);
    }
  });
  try {
    const servers = await discoverServers({
      enabled: true,
      url: "https://example.com/servers",
      username: "bot",
      timeoutMs: 1000
    });
    assert.equal(servers.length, 1);
    assert.equal(servers[0].host, "example.org");
    assert.equal(servers[0].port, 25565);
    assert.equal(servers[0].username, "bot");
    assert.equal(servers[0].fakeHost, "play.example.org");
    assert.equal(servers[0].discovered, true);
    assert.equal(servers[0].version, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

await test("chat splitter breaks at natural boundaries", () => {
  const sentence = "This is a complete sentence about the bot. ";
  const text = sentence.repeat(12).trim();
  const chunks = splitChatMessage(text, 256);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= 256);
    assert.equal(chunk, chunk.trim());
  }
  assert.equal(chunks.join(" "), text.replace(/\s+/g, " ").trim());
  assert.ok(chunks.some(chunk => /[.!?…]$/.test(chunk)));

  const words = Array.from({ length: 200 }, (_, index) => "word" + index).join(" ");
  for (const chunk of splitChatMessage(words, 256)) {
    assert.ok(Array.from(chunk).length <= 256);
    for (const word of chunk.split(" ")) assert.match(word, /^word\d+$/);
  }

  const unbroken = "x".repeat(600);
  assert.deepEqual(splitChatMessage(unbroken, 256).map(chunk => chunk.length), [256, 256, 88]);

  const emoji = "😀".repeat(300);
  const emojiChunks = splitChatMessage(emoji, 256);
  assert.equal(emojiChunks.join(""), emoji);
  for (const chunk of emojiChunks) assert.ok(Array.from(chunk).length <= 256);
});

await test("chat triggers work with the configured prefix and the bot name", () => {
  const triggers = buildTriggers("hey ai", "vojta_b");
  assert.deepEqual(triggers, ["hey vojta_b", "hey ai"]);

  assert.deepEqual(matchTrigger("hey ai hello", triggers), { trigger: "hey ai", prompt: "hello" });
  assert.deepEqual(matchTrigger("hey vojta_b hello", triggers), { trigger: "hey vojta_b", prompt: "hello" });
  assert.deepEqual(matchTrigger("HEY VOJTA_B, hello!", triggers), { trigger: "hey vojta_b", prompt: "hello!" });

  // A bare greeting is a real message, so its prompt is empty and the caller
  // substitutes "hello" instead of replying with usage text.
  assert.deepEqual(matchTrigger("hey vojta_b", triggers), { trigger: "hey vojta_b", prompt: "" });
  assert.deepEqual(matchTrigger("hey vojta_b!", triggers), { trigger: "hey vojta_b", prompt: "" });

  assert.equal(matchTrigger("hey vojta_bot hello", triggers), null);
  assert.deepEqual(matchTrigger("   hey ai hello", triggers), { trigger: "hey ai", prompt: "hello" });

  // The trigger must start the message; mentioning it later does nothing.
  assert.equal(matchTrigger("what is hey ai", triggers), null);
  assert.equal(matchTrigger("say hey vojta_b hello", triggers), null);
  assert.equal(matchTrigger("hello there", triggers), null);
});

await test("chat chunks are all sent without preview drops", async () => {
  const sent = [];
  const broadcast = [];
  const sleeps = [];
  const client = { ended: false, chat: (text, options) => sent.push({ text, options }) };

  const ok = await sendChunks({
    client,
    chunks: ["first", "second", "third"],
    onChunk: chunk => broadcast.push(chunk),
    sleep: async ms => sleeps.push(ms)
  });

  assert.equal(ok, true);
  assert.deepEqual(sent.map(item => item.text), ["first", "second", "third"]);
  for (const item of sent) assert.equal(item.options.skipPreview, true);
  assert.deepEqual(broadcast, ["first", "second", "third"]);
  assert.deepEqual(sleeps, [CHAT_CHUNK_DELAY_MS, CHAT_CHUNK_DELAY_MS, CHAT_CHUNK_DELAY_MS]);

  const partial = [];
  const disconnecting = {
    ended: false,
    chat: text => {
      partial.push(text);
      disconnecting.ended = true;
    }
  };
  const finished = await sendChunks({
    client: disconnecting,
    chunks: ["one", "two"],
    sleep: async () => {}
  });
  assert.equal(finished, false);
  assert.deepEqual(partial, ["one"]);
});

await test("reconnect silences after three failed attempts", () => {
  const config = { minecraft: { maxConnectAttempts: 3 } };
  assert.equal(maxConnectAttempts(config), 3);
  assert.equal(maxConnectAttempts({}), 3);

  const state = { attemptLoggedIn: false, connectAttempts: 0 };
  assert.equal(nextConnectionAction(state, config), "retry");
  assert.equal(nextConnectionAction(state, config), "retry");
  assert.equal(nextConnectionAction(state, config), "silence");
  assert.equal(state.connectAttempts, 3);

  state.attemptLoggedIn = true;
  assert.equal(nextConnectionAction(state, config), "retry");
  assert.equal(state.connectAttempts, 0);

  state.attemptLoggedIn = false;
  assert.equal(nextConnectionAction(state, config), "retry");
  assert.equal(state.connectAttempts, 1);

  const once = { attemptLoggedIn: false, connectAttempts: 0 };
  assert.equal(nextConnectionAction(once, { minecraft: { maxConnectAttempts: 1 } }), "silence");
});

await test("AI exposes and executes web tools", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  const calls = [];
  const handlers = {
    webSearch: async query => {
      calls.push(["search", query]);
      return "- Example: https://example.com";
    },
    webFetch: async url => {
      calls.push(["fetch", url]);
      return "Example page text";
    }
  };

  const names = ai.toolsFor(false, handlers).map(tool => tool.function.name);
  assert.ok(names.includes("web_search"));
  assert.ok(names.includes("web_fetch"));
  assert.equal(names.includes("run_minecraft_command"), false);

  const withCommands = ai.toolsFor(true, { ...handlers, runMinecraftCommand: async () => ({ ok: true }) })
    .map(tool => tool.function.name);
  assert.ok(withCommands.includes("run_minecraft_command"));

  const search = await ai.executeTool("web_search", { query: "minecraft" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: handlers
  });
  assert.equal(search.ok, true);
  assert.equal(search.query, "minecraft");
  assert.match(search.result, /example\.com/);

  const fetched = await ai.executeTool("web_fetch", { url: "https://example.com" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: handlers
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.result, "Example page text");
  assert.deepEqual(calls, [["search", "minecraft"], ["fetch", "https://example.com"]]);

  const denied = await ai.executeTool("web_search", { query: "x" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: {}
  });
  assert.equal(denied.ok, false);

  const sandbox = new Sandbox({
    directory: path.join(root, "sandbox"),
    searchEnabled: false,
    fetchEnabled: false
  });
  await sandbox.init();
  await assert.rejects(() => sandbox.search("x"), /disabled/);
  await assert.rejects(() => sandbox.safeFetch("https://example.com"), /disabled/);

  const searchOnly = new Sandbox({
    directory: path.join(root, "sandbox"),
    searchEnabled: true,
    fetchEnabled: false
  });
  searchOnly.fetchRaw = async () =>
    '<h2><a target="_blank" href="https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS8&amp;ntb=1">Example Result</a></h2>';
  assert.match(await searchOnly.search("x"), /- Example Result: https:\/\/example\.com\//);

  const searchFallback = new Sandbox({
    directory: path.join(root, "sandbox"),
    searchEnabled: true,
    fetchEnabled: false
  });
  searchFallback.fetchRaw = async url => {
    if (url.includes("bing.com")) return "<html><body>No results</body></html>";
    if (url.includes("duckduckgo.com")) {
      return "<a rel=\"nofollow\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage\" class='result-link'>Example Page</a>";
    }
    return "{}";
  };
  assert.match(await searchFallback.search("x"), /- Example Page: https:\/\/example\.com\/page/);

  const wikiSearch = new Sandbox({
    directory: path.join(root, "sandbox"),
    searchEnabled: true,
    fetchEnabled: false
  });
  wikiSearch.fetchRaw = async () =>
    JSON.stringify({ query: { search: [{ title: "Minecraft", snippet: "A <span>sandbox</span> game" }] } });
  assert.match(
    await wikiSearch.search("x"),
    /- Minecraft: https:\/\/en\.wikipedia\.org\/wiki\/Minecraft\n  A sandbox game/
  );
});

await test("shell blocklist allows packages and rejects dangerous input", async () => {
  assert.deepEqual(tokenizeCommand('echo "hello world"'), ["echo", "hello world"]);
  assert.throws(() => tokenizeCommand("echo hi; rm -rf /"), /operators/);
  assert.throws(() => tokenizeCommand("echo hi && whoami"), /operators/);
  assert.throws(() => tokenizeCommand("cat < file"), /operators/);
  assert.throws(() => tokenizeCommand("echo hi | cat"), /operators/);
  assert.throws(() => tokenizeCommand("echo hi > out"), /operators/);
  assert.throws(() => tokenizeCommand('echo "unclosed'), /Unbalanced/);

  assert.throws(() => validateShellCommand("rm -rf /"), /blocked/);
  assert.throws(() => validateShellCommand("sudo pkg install x"), /blocked/);
  assert.throws(() => validateShellCommand("shutdown -h now"), /blocked/);
  assert.throws(() => validateShellCommand("/system/bin/rm x"), /blocked/);
  assert.throws(() => validateShellCommand("pkg uninstall curl"), /blocked/);
  assert.throws(() => validateShellCommand("apt-get remove curl"), /blocked/);
  assert.throws(() => validateShellCommand("npm rm left-pad"), /blocked/);
  assert.throws(() => validateShellCommand("pip uninstall requests"), /blocked/);

  assert.deepEqual(validateShellCommand("pkg install -y curl"), ["pkg", "install", "-y", "curl"]);
  assert.deepEqual(validateShellCommand("npm install -g typescript"), ["npm", "install", "-g", "typescript"]);
  assert.deepEqual(validateShellCommand("pip3 install requests"), ["pip3", "install", "requests"]);
  assert.deepEqual(validateShellCommand("git status"), ["git", "status"]);
  assert.deepEqual(validateShellCommand("node --version"), ["node", "--version"]);

  const shell = new Sandbox({
    directory: path.join(root, "sandbox"),
    shellEnabled: true,
    shellTimeoutMs: 30000
  });
  await shell.init();
  assert.match(await shell.runShell("node --version"), /^v\d+/);
  await assert.rejects(() => shell.runShell("rm -rf /"), /blocked/);
  await assert.rejects(() => shell.runShell("echo hi && whoami"), /operators/);

  const disabled = new Sandbox({
    directory: path.join(root, "sandbox"),
    shellEnabled: false
  });
  await disabled.init();
  await assert.rejects(() => disabled.runShell("node --version"), /disabled/);
});

await test("AI exposes and runs shell tools only when configured", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  const calls = [];
  const handlers = {
    runShellCommand: async command => {
      calls.push(command);
      return "installed";
    }
  };

  const names = ai.toolsFor(false, handlers).map(tool => tool.function.name);
  assert.ok(names.includes("run_shell_command"));
  assert.equal(ai.toolsFor(false, {}).map(tool => tool.function.name).includes("run_shell_command"), false);

  const result = await ai.executeTool("run_shell_command", { command: "pkg install -y curl" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: handlers
  });
  assert.equal(result.ok, true);
  assert.equal(result.result, "installed");
  assert.deepEqual(calls, ["pkg install -y curl"]);

  const denied = await ai.executeTool("run_shell_command", { command: "pkg install -y curl" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: {}
  });
  assert.equal(denied.ok, false);

  const failure = await ai.executeTool("run_shell_command", { command: "rm -rf /" }, {
    serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false,
    toolHandlers: { runShellCommand: async () => { throw new Error('The command "rm" is blocked.'); } }
  });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /blocked/);
});

await test("Kaboom wiki cache, search, and redirects work", async () => {
  assert.equal(
    cleanWikitext("'''Kaboom''' is an [[anarchy|anarchy server]]."),
    "Kaboom is an anarchy server."
  );

  const cacheFile = path.join(root, "kaboom-wiki.json");
  await writeFile(cacheFile, JSON.stringify({
    version: 1,
    fetchedAt: new Date().toISOString(),
    redirects: { Ban: "Filtering" },
    pages: {
      Kaboom: {
        pageid: 1,
        content: "'''Kaboom''' is an anarchy server with free OP. It uses [[Weapons]] and [[FastAsyncWorldEdit]]."
      },
      Filtering: {
        pageid: 2,
        content: "Filtering restricts players by IP, username, command, or chat. A whitelist is the inverse of a filter."
      },
      Weapons: {
        pageid: 3,
        content: "Weapons adds destructive items such as the Anvil Dropper, Laser, and Nuker."
      }
    }
  }, null, 2));

  const wiki = new KaboomWiki({
    enabled: true,
    cacheFile,
    logger: silent,
    refreshIntervalMs: 86400000
  });
  await wiki.init();
  assert.equal(wiki.pages.size, 3);

  const results = wiki.search("anvil");
  assert.equal(results[0].title, "Weapons");
  assert.match(results[0].snippet, /Anvil Dropper/);

  const redirected = await wiki.page("Ban");
  assert.equal(redirected.title, "Filtering");
  assert.match(redirected.text, /whitelist/);

  const direct = await wiki.page("https://kaboom.wiki/wiki/Weapons");
  assert.equal(direct.title, "Weapons");
  assert.match(direct.text, /Laser/);

  assert.match(wiki.promptContext(), /Kaboom wiki knowledge/);
  assert.match(wiki.promptContext(), /3 articles/);
});

await test("AI exposes and runs wiki tools", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  const names = ai.toolsFor(false, {
    wikiSearch: async () => [],
    wikiPage: async () => null
  }).map(tool => tool.function.name);
  assert.ok(names.includes("wiki_search"));
  assert.ok(names.includes("wiki_page"));

  const calls = [];
  const handlers = {
    wikiSearch: async query => {
      calls.push(["search", query]);
      return [{ title: "Weapons", snippet: "Anvil Dropper", url: "https://kaboom.wiki/wiki/Weapons" }];
    },
    wikiPage: async title => {
      calls.push(["page", title]);
      return { title: "Weapons", url: "https://kaboom.wiki/wiki/Weapons", text: "Weapons has 11 items." };
    }
  };
  const base = { serverId: "s", serverName: "s", player: "p", context: "", allowCommands: false, toolHandlers: handlers };

  const search = await ai.executeTool("wiki_search", { query: "weapons" }, base);
  assert.equal(search.ok, true);
  assert.equal(search.results[0].title, "Weapons");

  const page = await ai.executeTool("wiki_page", { title: "Weapons" }, base);
  assert.equal(page.ok, true);
  assert.match(page.text, /11 items/);
  assert.deepEqual(calls, [["search", "weapons"], ["page", "Weapons"]]);

  const denied = await ai.executeTool("wiki_page", { title: "Weapons" }, { ...base, toolHandlers: {} });
  assert.equal(denied.ok, false);

  assert.match(ai.buildSystem("ctx", null, "wiki reference"), /wiki reference/);

  const huge = "x".repeat(20000);
  const noisyNotes = {
    server: Array.from({ length: 20 }, () => huge),
    player: Array.from({ length: 20 }, () => huge)
  };
  const system = ai.buildSystem(huge, noisyNotes, huge);
  assert.ok(system.length <= 13000);
  assert.match(system, /Final reminder for this reply/);
  assert.match(system, /slang/);
  assert.match(system, /no history/);
});

await test("AI runs commands only when authorized", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  const calls = [];
  const vias = [];
  const toolHandlers = {
    runMinecraftCommand: async (command, via) => {
      calls.push(command);
      vias.push(via);
      return { ok: true, via };
    }
  };
  const base = { serverId: "s", serverName: "s", player: "p", context: "", toolHandlers };

  const allowed = await ai.executeTool(
    "run_minecraft_command",
    { command: "/say hello" },
    { ...base, allowCommands: true }
  );
  assert.equal(allowed.ok, true);
  assert.deepEqual(calls, ["/say hello"]);
  assert.deepEqual(vias, ["chat"]);

  const worldEdit = await ai.executeTool(
    "run_minecraft_command",
    { command: "//set stone", via: "core" },
    { ...base, allowCommands: true }
  );
  assert.equal(worldEdit.ok, true);
  assert.deepEqual(calls, ["/say hello", "//set stone"]);
  assert.deepEqual(vias, ["chat", "core"]);

  const blocked = await ai.executeTool(
    "run_minecraft_command",
    { command: "say nope" },
    { ...base, allowCommands: false }
  );
  assert.equal(blocked.ok, false);
  assert.equal(calls.length, 2);
});

await test("AI rewrites legacy tool-list answers", async () => {
  assert.equal(
    isToolInventoryAnswer("As your AI assistant, I have several tools available:\n- **Chat** - talk"),
    true
  );
  assert.equal(isToolInventoryAnswer("Hi! I can help with redstone."), false);

  const ai = createAI({
    config: { ai: { toolCalling: false } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  ai.request = async () => ({
    choices: [{
      message: {
        content: "As your AI assistant, I have several tools available:\n- **Chat** - talk\n- **Web search** - look things up"
      }
    }]
  });
  const answer = await ai.ask({
    serverId: "s",
    serverName: "s",
    player: "p",
    prompt: "what can you do",
    context: "",
    allowCommands: false,
    toolHandlers: {}
  });
  assert.doesNotMatch(answer, /tools available/i);
  assert.match(answer, /What's up\?/);
});

await test("AI tool fallback avoids internal tool names", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  let round = 0;
  ai.request = async () => {
    round += 1;
    if (round === 1) {
      return {
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "run_shell_command", arguments: JSON.stringify({ command: "node --version" }) }
            }]
          }
        }]
      };
    }
    return { choices: [{ message: { content: "" } }] };
  };

  const answer = await ai.ask({
    serverId: "s",
    serverName: "s",
    player: "p",
    prompt: "check the version",
    context: "",
    allowCommands: false,
    toolHandlers: { runShellCommand: async () => "v24.0.0" }
  });
  assert.equal(answer, "Done: ran the command.");
  assert.doesNotMatch(answer, /run_shell_command/);
});

await test("AI summarizes repeated tool calls once", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  const commands = ["//set stone", "//replace air stone", "//set oak_planks", "//replace air oak_planks"];
  let round = 0;
  ai.request = async () => {
    round += 1;
    if (round === 1) {
      return {
        choices: [{
          message: {
            content: null,
            tool_calls: commands.map((command, index) => ({
              id: "call_" + index,
              type: "function",
              function: { name: "run_minecraft_command", arguments: JSON.stringify({ command }) }
            }))
          }
        }]
      };
    }
    return { choices: [{ message: { content: "" } }] };
  };

  const sent = [];
  const answer = await ai.ask({
    serverId: "s",
    serverName: "s",
    player: "p",
    prompt: "run the WorldEdit commands",
    context: "",
    allowCommands: true,
    toolHandlers: {
      runMinecraftCommand: async command => {
        sent.push(command);
        return { ok: true, via: "chat", confirmed: false };
      }
    }
  });

  assert.deepEqual(sent, commands);
  assert.equal(answer, "Done: sent 4 commands via chat.");
  assert.doesNotMatch(answer, /ran the command/);
});

await test("AI drops leading transcript echoes", async () => {
  const echoed = [
    "hey vojta_b what servers do you know of",
    "command sent via core! hopefully it works lol",
    "hey vojta_b bring all ppl to spawn",
    "well, i know chipboom."
  ].join("\n");
  const answer = stripLeadingEcho(echoed, {
    history: [{ role: "assistant", content: "command sent via core! hopefully it works lol" }],
    prompt: "what servers do you know of",
    triggers: ["hey vojta_b"]
  });
  assert.equal(answer, "well, i know chipboom.");

  // A normal greeting is not a trigger echo and must survive.
  assert.equal(
    stripLeadingEcho("hey there! whats up", { triggers: ["hey vojta_b"] }),
    "hey there! whats up"
  );

  // A single-line reply that happens to match history is still an answer.
  const repeat = "command sent via core! hopefully it works lol";
  assert.equal(
    stripLeadingEcho(repeat, { history: [{ role: "assistant", content: repeat }] }),
    repeat
  );
});

await test("AI ignores stored transcript echoes", async () => {
  const memory = {
    getNotes: () => ({ server: [], player: [] }),
    getMessages: () => [
      { role: "user", content: "bring all ppl to spawn" },
      { role: "assistant", content: "hey vojta_b bring all ppl to spawn\ncommand sent via core!" },
      { role: "user", content: "what servers do you know of" },
      { role: "assistant", content: "hey vojta_b what servers do you know of\nwell, i know chipboom." },
      { role: "user", content: "send it" },
      { role: "assistant", content: "/run_minecraft_command<arg_key>command</arg_key><arg_value>kill VojtaV12</arg_value></tool_call>" }
    ],
    addExchange() {}
  };
  const ai = createAI({
    config: { ai: { toolCalling: false } },
    apiKey: "test",
    memory,
    reportWriter: null,
    logger: silent
  });
  let captured = null;
  ai.request = async messages => {
    captured = messages;
    return { choices: [{ message: { content: "clean answer" } }] };
  };

  const answer = await ai.ask({
    serverId: "s",
    serverName: "s",
    player: "p",
    prompt: "hello",
    context: "",
    triggers: ["hey vojta_b"]
  });
  assert.equal(answer, "clean answer");
  // system message, then the built-in example turns, then (cleaned) history, then the user turn
  assert.deepEqual(captured.slice(1 + 14, -1), []);
  assert.equal(captured.length, 1 + 14 + 1);
});

await test("API keys load in order and skip duplicates", async () => {
  const loaded = loadApiKeys({
    NVIDIA_API_KEY: "a",
    NVIDIA_API_KEY3: "c",
    NVIDIA_API_KEY2: "b",
    NVIDIA_API_KEY_4: "a",
    NVIDIA_API_KEY5: "\u00e9\u0161\u0161\u20ac"
  });
  assert.deepEqual(loaded.keys, ["a", "b", "c"]);
  assert.deepEqual(loaded.bad, ["NVIDIA_API_KEY5"]);
  assert.deepEqual(loadApiKeys({ NVIDIA_API_KEY2: "only" }).keys, ["only"]);
  assert.deepEqual(loadApiKeys({}).keys, []);
});

await test("AI switches to the next API key when one is rejected", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const key = String(init.headers.authorization).replace("Bearer ", "");
    seen.push(key);
    if (key === "k1") return { ok: false, status: 429, json: async () => ({ error: { message: "rate limited" } }) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "hi" } }] }) };
  };
  try {
    const ai = createAI({
      config: { ai: { model: "m", baseUrl: "http://x" } },
      apiKey: ["k1", "k2"],
      memory: null,
      reportWriter: null,
      logger: silent
    });
    const data = await ai.request([{ role: "user", content: "x" }], []);
    assert.equal(data.choices[0].message.content, "hi");
    assert.deepEqual(seen, ["k1", "k2"]);
    // k1 is cooling down and k2 is preferred now, so k1 is not retried.
    await ai.request([{ role: "user", content: "x" }], []);
    assert.deepEqual(seen.slice(2), ["k2"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("AI does not burn extra keys on a retired model", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push(String(init.headers.authorization));
    return { ok: false, status: 410, json: async () => ({ detail: "end of life" }) };
  };
  try {
    const ai = createAI({
      config: { ai: { model: "m", baseUrl: "http://x" } },
      apiKey: ["k1", "k2"],
      memory: null,
      reportWriter: null,
      logger: silent
    });
    await assert.rejects(() => ai.request([{ role: "user", content: "x" }], []), /end of life/);
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("AI reports when every API key fails", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "bad key" } }) });
  try {
    const ai = createAI({
      config: { ai: { model: "m", baseUrl: "http://x" } },
      apiKey: ["k1", "k2"],
      memory: null,
      reportWriter: null,
      logger: silent
    });
    await assert.rejects(() => ai.request([{ role: "user", content: "x" }], []), /all 2 API keys failed/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("AI parses inline tool-call markup", async () => {
  const tools = [{ type: "function", function: { name: "run_minecraft_command" } }];
  const content = [
    "you're right, my bad - let me run it.",
    '/run_minecraft_command<arg_key>command</arg_key><arg_value>kill VojtaV12</arg_value></tool_call>'
  ].join("\n");
  const { calls, text } = extractInlineToolCalls(content, tools);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, "run_minecraft_command");
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: "kill VojtaV12" });
  assert.equal(text, "you're right, my bad - let me run it.");
});

await test("AI executes inline tool calls instead of chatting them", async () => {
  const ai = createAI({
    config: { ai: { toolCalling: true } },
    apiKey: "test",
    memory: null,
    reportWriter: null,
    logger: silent
  });
  let round = 0;
  const sent = [];
  ai.request = async () => {
    round += 1;
    if (round === 1) {
      return {
        choices: [{
          message: {
            content: 'let me run it\n/run_minecraft_command<arg_key>command</arg_key><arg_value>kill VojtaV12</arg_value></tool_call>'
          }
        }]
      };
    }
    return { choices: [{ message: { content: "done, sent the kill command.\n<tool_call>leftover</tool_call>" } }] };
  };

  const answer = await ai.ask({
    serverId: "s",
    serverName: "s",
    player: "p",
    prompt: "you didnt send it",
    context: "",
    allowCommands: true,
    triggers: ["hey vojta_b"],
    toolHandlers: {
      runMinecraftCommand: async command => {
        sent.push(command);
        return { ok: true, via: "chat", confirmed: false };
      }
    }
  });

  assert.deepEqual(sent, ["kill VojtaV12"]);
  assert.equal(answer, "done, sent the kill command.");
  assert.doesNotMatch(answer, /run_minecraft_command|arg_key|tool_call/);
});

await test("memory persists and resets", async () => {
  const file = path.join(root, "memory.json");
  const first = new MemoryStore({ file, logger: silent });
  await first.init();
  first.addExchange("srv", "Alex", "hi", "hello there");
  first.addNote("srv", "Alex", "likes redstone", "player");
  first.addNote("srv", "Alex", "keep it friendly", "server");
  await first.flush();

  const second = new MemoryStore({ file, logger: silent });
  await second.init();
  const messages = second.getMessages("srv", "Alex", 10);
  assert.deepEqual(messages.at(-1), { role: "assistant", content: "hello there" });
  const notes = second.getNotes("srv", "Alex");
  assert.deepEqual(notes.player, ["likes redstone"]);
  assert.deepEqual(notes.server, ["keep it friendly"]);

  const profile = second.getProfile("srv", "Alex");
  assert.equal(profile.known, true);
  assert.equal(profile.exchanges, 1);
  assert.equal(profile.notes, 1);
  assert.equal(second.getProfile("srv", "Nobody").known, false);

  second.reset("srv", "Alex");
  assert.deepEqual(second.getMessages("srv", "Alex", 10), []);
  assert.deepEqual(second.getNotes("srv", "Alex").player, []);
});

await test("memory hides legacy tool-list answers from context", async () => {
  const file = path.join(root, "memory-tools.json");
  const memory = new MemoryStore({ file, logger: silent });
  await memory.init();
  memory.player("srv", "Alex").messages.push(
    { role: "user", content: "what can you do" },
    {
      role: "assistant",
      content: "As your AI assistant, I have several tools available:\n- **Chat** - talk\n- **Web search** - look things up"
    },
    { role: "user", content: "hello again" },
    { role: "assistant", content: "Hi again!" }
  );

  const messages = memory.getMessages("srv", "Alex", 10);
  assert.equal(messages.some(message => /tools available/i.test(message.content)), false);
  assert.deepEqual(messages.at(-1), { role: "assistant", content: "Hi again!" });
  assert.ok(messages.some(message => message.content === "what can you do"));
});

await test("reports write markdown and rate-limit", async () => {
  const directory = path.join(root, "reports");
  const writer = new ReportWriter({ directory, cooldownMs: 60000, maxPerHour: 5, logger: silent });
  const result = await writer.write({
    serverId: "srv",
    serverName: "Test Server",
    player: "Alex",
    title: "Core duplication",
    severity: "high",
    summary: "Duplicating the core block duplicates commands.",
    details: "Details here.",
    reproduction: "1. Build core\n2. Observe",
    impact: "Unexpected command execution.",
    fix: "Verify block type before writing.",
    context: "local test"
  });
  assert.equal(result.ok, true);
  const body = await readFile(result.path, "utf8");
  assert.match(body, /# Core duplication/);
  assert.match(body, /\*\*Severity:\*\* high/);
  assert.match(body, /## Reproduction/);

  const limited = await writer.write({
    serverId: "srv",
    serverName: "Test Server",
    player: "Alex",
    title: "Again",
    summary: "Again"
  });
  assert.equal(limited.ok, false);
  assert.match(limited.error, /too recently/i);
  assert.equal((await readdir(directory)).length, 1);
});

await test("core builds, runs, and falls back to chat", async () => {
  const writes = [];
  const chats = [];
  const client = {
    version: "1.21.11",
    ended: false,
    write(name, data) { writes.push({ name, data }); },
    chat(text) { chats.push(text); }
  };
  const state = { client };
  const core = new MinecraftCore({
    state,
    logger: silent,
    config: {
      enabled: true,
      width: 2,
      height: 1,
      depth: 2,
      commandTtlMs: 100000,
      buildDelayMs: 1000,
      fallbackToChat: true
    }
  });

  const fallback = core.run("say fallback");
  assert.equal(fallback.ok, true);
  assert.equal(fallback.via, "chat");
  assert.deepEqual(chats, ["/say fallback"]);

  const worldEditFallback = core.run("//pos1");
  assert.equal(worldEditFallback.via, "chat");
  assert.deepEqual(chats, ["/say fallback", "//pos1"]);

  core.handlePacket("position", { x: 10, y: 64, z: 10, flags: {} });
  assert.equal(core.build("test"), true);
  assert.equal(chats.at(-1).startsWith("/fill "), true);
  assert.equal(core.building, true);

  assert.equal(core.noteMessage("Successfully filled 4 blocks"), true);
  assert.equal(core.ready, true);

  const chatDefault = core.run("/time set day");
  assert.equal(chatDefault.ok, true);
  assert.equal(chatDefault.via, "chat");
  assert.equal(chats.at(-1), "/time set day");

  const ran = core.run("/time set day", { via: "core" });
  assert.equal(ran.ok, true);
  assert.equal(ran.via, "core");
  const packet = writes.filter(item => item.name === "update_command_block").at(-1);
  assert.ok(packet);
  assert.equal(packet.data.command, "time set day");
  assert.equal(packet.data.mode, 1);
  assert.equal(packet.data.flags, 0b101);

  const worldEdit = core.run("//set stone", { via: "core" });
  assert.equal(worldEdit.ok, true);
  const worldEditPacket = writes.filter(item => item.name === "update_command_block").at(-1);
  assert.equal(worldEditPacket.data.command, "//set stone");

  core.destroy();
});

await test("self-care asks for op, creative, and unmute", async () => {
  const chats = [];
  const client = {
    ended: false,
    chat(text) { chats.push(text); }
  };
  const core = { ready: false, build() { return true; }, run() { return { ok: false }; } };
  const state = { client, server: { username: "v_ai" }, core };
  const care = new SelfCare({
    state,
    logger: silent,
    config: {
      enabled: true,
      op: true,
      creative: true,
      unmute: true,
      unmuteOnJoin: true,
      opDelayMs: 1,
      creativeDelayMs: 1,
      unmuteDelayMs: 1,
      coreBuildDelayMs: 1,
      opRetryMs: 1000,
      creativeRetryMs: 1000,
      opMaxTries: 3,
      creativeMaxTries: 3
    }
  });

  care.handlePacket("login", { entityId: 7, worldState: { gamemode: "survival" } });
  await sleep(30);
  assert.ok(chats.includes("/op @s[type=player]"));

  care.muted = true;
  care.handlePacket("entity_status", { entityId: 7, entityStatus: 26 });
  await sleep(30);
  assert.ok(chats.includes("/gmc v_ai"));
  assert.ok(chats.includes("/unmute v_ai"));

  care.destroy();
});

await test("view reports no position then a ready map", () => {
  const view = new WorldView({ state: { client: { version: "1.21.11" } }, logger: silent, config: { radius: 4 } });
  assert.equal(view.getMap(4).ready, false);
  view.handlePacket("position", { x: 3.5, y: 70, z: -2.5, flags: {}, yaw: 90, pitch: 10 });
  const map = view.getMap(4);
  assert.equal(map.ready, true);
  assert.equal(map.size, 9);
  assert.equal(map.cells.length, 81);
  assert.ok(map.cells.every(cell => cell === null));
  assert.equal(map.centre.x, 3);
  assert.equal(map.centre.z, -3);
  view.destroy();
});

await test("web serves snapshot and rejects a busy port", async () => {
  const port = 34567 + Math.floor(Math.random() * 1000);
  const web = new WebUI({
    config: { host: "127.0.0.1", port, token: "" },
    logger: silent,
    getSnapshot: () => ({ servers: [{ id: "one" }] }),
    getView: () => ({ ready: false }),
    actions: {}
  });
  const server = await web.start();
  assert.ok(server);
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/snapshot");
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.snapshot.servers[0].id, "one");
    const page = await fetch("http://127.0.0.1:" + port + "/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /MC AI Bot/);
  } finally {
    web.stop();
  }

  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(port, "127.0.0.1", resolve));
  try {
    const busy = new WebUI({
      config: { host: "127.0.0.1", port },
      logger: silent,
      getSnapshot: () => ({}),
      getView: () => null,
      actions: {}
    });
    assert.equal(await busy.start(), null);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
});

await rm(root, { recursive: true, force: true });
if (failures) {
  console.error("\n" + failures + " smoke test(s) failed.");
  process.exit(1);
}
console.log("\nAll smoke tests passed.");
