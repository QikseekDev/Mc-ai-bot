import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import https from "node:https";

function isPrivate(address) {
  if (net.isIPv4(address)) {
    const p = address.split(".").map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 192 && p[1] === 0) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
      p[0] >= 224;
  }
  // IPv6 is intentionally disabled here to keep the SSRF boundary simple.
  return true;
}

// Commands that can break the device, escape the sandbox, or change privileges.
// The configured blocklist is added on top of these defaults.
const DEFAULT_COMMAND_BLOCKLIST = [
  "rm", "rmdir", "dd", "mkfs", "shred", "wipefs",
  "shutdown", "reboot", "poweroff", "halt", "init", "telinit",
  "kill", "killall", "killall5", "pkill", "pidof",
  "sudo", "su", "doas", "chown", "chgrp", "chmod", "chattr", "setfacl",
  "mount", "umount", "fdisk", "parted", "mkswap", "swapon", "swapoff", "cryptsetup", "losetup",
  "iptables", "ip6tables", "nft", "ssh", "sshd", "telnet", "nc", "netcat", "socat", "nmap",
  "systemctl", "service", "crontab", "at", "batch",
  "useradd", "userdel", "usermod", "groupadd", "groupdel", "passwd", "visudo",
  "pm", "am", "settings", "content", "svc", "input", "wm", "dumpsys", "fastboot", "adb",
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh",
  "env", "nohup", "xargs", "eval", "exec", "source", "busybox", "toybox"
];

const PACKAGE_MANAGERS = new Set([
  "pkg", "apt", "apt-get", "dpkg", "apk", "dnf", "yum", "pacman", "brew",
  "npm", "pnpm", "yarn", "pip", "pip3", "gem", "cargo", "go"
]);

const BLOCKED_PACKAGE_ACTIONS = new Set([
  "uninstall", "remove", "purge", "autoremove", "erase", "delete", "rm"
]);

export function tokenizeCommand(input) {
  const text = String(input ?? "");
  if (!text.trim()) throw new Error("The command is empty.");
  if (text.length > 1000) throw new Error("The command is too long.");

  const tokens = [];
  let current = "";
  let quote = null;
  let escaped = false;

  for (const char of text) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (";|&<>`\n\r\0".includes(char)) {
      throw new Error("Shell operators, pipes, and redirection are not allowed.");
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (escaped) current += "\\";
  if (quote) throw new Error("Unbalanced quotes in the command.");
  if (current) tokens.push(current);
  if (!tokens.length) throw new Error("The command is empty.");
  return tokens;
}

export function assertCommandAllowed(tokens, extraBlocklist = []) {
  if (!Array.isArray(tokens) || !tokens.length) throw new Error("The command is empty.");
  const blocked = new Set(DEFAULT_COMMAND_BLOCKLIST);
  for (const name of Array.isArray(extraBlocklist) ? extraBlocklist : []) {
    if (name) blocked.add(String(name).trim().toLowerCase());
  }
  const name = path.basename(String(tokens[0])).toLowerCase();
  if (blocked.has(name)) throw new Error('The command "' + name + '" is blocked.');

  if (PACKAGE_MANAGERS.has(name)) {
    const blockedAction = tokens.slice(1).find(token =>
      BLOCKED_PACKAGE_ACTIONS.has(String(token).toLowerCase())
    );
    if (blockedAction) {
      throw new Error('The package-manager action "' + blockedAction + '" is blocked.');
    }
  }
  return tokens;
}

export function validateShellCommand(input, extraBlocklist = []) {
  return assertCommandAllowed(tokenizeCommand(input), extraBlocklist);
}

function safeEnvironment() {
  const allowed = new Set([
    "PATH", "HOME", "PREFIX", "TMPDIR", "TMP", "TEMP",
    "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM",
    "LD_PRELOAD", "LD_LIBRARY_PATH",
    "ANDROID_ROOT", "ANDROID_DATA", "ANDROID_ART_ROOT", "ANDROID_I18N_ROOT",
    "ANDROID_TZDATA_ROOT", "ANDROID_STORAGE", "ANDROID_ASSETS", "ANDROID_API_LEVEL",
    "EXTERNAL_STORAGE", "JAVA_HOME", "GOROOT", "GOPATH", "CARGO_HOME", "RUSTUP_HOME"
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (allowed.has(key) || key.startsWith("TERMUX_") || key.startsWith("XDG_")) env[key] = value;
  }
  env.DEBIAN_FRONTEND = "noninteractive";
  env.TERM = env.TERM || "dumb";
  // Termux needs libtermux-exec to run child binaries from the app data directory.
  if (!env.LD_PRELOAD && process.platform === "android") {
    const candidate = path.join(process.env.PREFIX ?? "/data/data/com.termux/files/usr", "lib", "libtermux-exec.so");
    if (existsSync(candidate)) env.LD_PRELOAD = candidate;
  }
  return env;
}

const BROWSER_HEADERS = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9"
};

function requestPinned(url, address, family, timeout, maxBytes, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: "GET",
      headers: {
        "user-agent": "MC-AI-Bot/1.0",
        accept: "text/plain,text/html,application/json,application/xml",
        ...extraHeaders
      },
      servername: url.hostname,
      lookup: (_hostname, options, callback) => {
        // Node's Happy Eyeballs path asks for every address; the normal path wants one.
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      }
    }, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy(new Error("Response too large."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
      response.on("error", reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error("Fetch timed out.")));
    req.on("error", reject);
    req.end();
  });
}

function safeCodePoint(code) {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function decodeText(value) {
  return String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => safeCodePoint(parseInt(code, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseBing(html) {
  const unwrap = href => {
    const value = String(href ?? "").replace(/&amp;/g, "&");
    try {
      const target = new URL(value, "https://www.bing.com");
      const encoded = target.searchParams.get("u");
      if (encoded?.startsWith("a1")) {
        const decoded = Buffer.from(encoded.slice(2), "base64url").toString("utf8");
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
      return target.href;
    } catch {
      return value;
    }
  };
  return [...html.matchAll(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/gi)]
    .slice(0, 6)
    .map(match => ({ title: decodeText(match[2]), link: unwrap(match[1]) }))
    .filter(item => item.title && /^https?:\/\//i.test(item.link));
}

function parseDuckDuckGo(html) {
  const snippets = [...html.matchAll(/<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi)]
    .map(match => decodeText(match[1]));
  return [...html.matchAll(/<a\b[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/gi)]
    .slice(0, 6)
    .map((match, index) => {
      const href = /href=['"]([^'"]+)['"]/i.exec(match[0])?.[1] ?? "";
      let link = href;
      try {
        const target = new URL(href, "https://duckduckgo.com");
        const uddg = target.searchParams.get("uddg");
        if (uddg) link = uddg;
        else if (target.protocol === "https:") link = target.href;
      } catch {
        // Keep the raw href when the redirect cannot be parsed.
      }
      return { title: decodeText(match[1]), link, description: snippets[index] ?? "" };
    })
    .filter(item => item.title && /^https?:\/\//i.test(item.link));
}

function formatResults(results) {
  return results.slice(0, 6).map(item =>
    "- " + item.title + ": " + item.link +
    (item.description ? "\n  " + item.description.slice(0, 240) : "")
  ).join("\n");
}

export class Sandbox {
  constructor(config) {
    this.root = path.resolve(config.directory);
    this.timeout = config.commandTimeoutMs ?? 60000;
    this.shellTimeout = config.shellTimeoutMs ?? 180000;
    this.fetchTimeout = config.fetchTimeoutMs ?? 60000;
    this.maxBytes = config.maxFetchBytes ?? 200000;
    this.maxOutput = config.maxOutputChars ?? 3000;
    this.searchEnabled = config.searchEnabled !== false;
    this.fetchEnabled = config.fetchEnabled !== false;
    this.shellEnabled = config.shellEnabled === true;
    this.commandBlocklist = Array.isArray(config.commandBlocklist)
      ? config.commandBlocklist.map(name => String(name).trim().toLowerCase()).filter(Boolean)
      : [];
  }

  async init() {
    await mkdir(this.root, { recursive: true });
  }

  async runShell(input) {
    if (!this.shellEnabled) throw new Error("Shell commands are disabled.");
    const tokens = validateShellCommand(input, this.commandBlocklist);
    return await this.spawnCommand(tokens, this.shellTimeout);
  }

  async command(input) {
    return await this.runShell(input);
  }

  async spawnCommand(tokens, timeout = this.timeout) {
    return await new Promise((resolve, reject) => {
      const child = spawn(tokens[0], tokens.slice(1), {
        cwd: this.root,
        env: safeEnvironment(),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "", err = "", timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeout);
      child.stdout.on("data", chunk => { out = (out + chunk.toString()).slice(-this.maxOutput); });
      child.stderr.on("data", chunk => { err = (err + chunk.toString()).slice(-this.maxOutput); });
      child.on("error", error => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", code => {
        clearTimeout(timer);
        if (timedOut) reject(new Error("Command timed out."));
        else if (code !== 0) reject(new Error(err || "Command exited with code " + code));
        else resolve(out.trim() || "(no output)");
      });
    });
  }

  async search(query) {
    if (!this.searchEnabled) throw new Error("Web search is disabled.");
    const trimmed = String(query ?? "").replace(/[\r\n\t]/g, " ").trim();
    if (!trimmed) throw new Error("Search query is empty.");
    const encoded = encodeURIComponent(trimmed.slice(0, 300));
    const attempts = [
      async () => parseBing(await this.fetchRaw(
        "https://www.bing.com/search?q=" + encoded + "&form=QBLH&mkt=en-US&setlang=en-US",
        BROWSER_HEADERS
      )),
      async () => parseDuckDuckGo(await this.fetchRaw(
        "https://lite.duckduckgo.com/lite/?q=" + encoded + "&kl=us-en",
        BROWSER_HEADERS
      )),
      async () => await this.searchWikipedia(trimmed)
    ];
    for (const attempt of attempts) {
      try {
        const results = await attempt();
        if (results.length) return formatResults(results);
      } catch {
        // Try the next backend when this one is blocked or returns nothing.
      }
    }
    return "No results found.";
  }

  async searchWikipedia(query) {
    const url = "https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=" +
      encodeURIComponent(query.slice(0, 300)) + "&srlimit=6&format=json&origin=*";
    const body = await this.fetchRaw(url);
    const data = JSON.parse(body);
    return (data.query?.search ?? []).map(item => ({
      title: decodeText(item.title),
      link: "https://en.wikipedia.org/wiki/" + encodeURIComponent(String(item.title).replace(/ /g, "_")),
      description: decodeText(item.snippet)
    })).filter(item => item.title && item.link);
  }

  async safeFetch(input) {
    if (!this.fetchEnabled) throw new Error("Web fetch is disabled.");
    const body = await this.fetchRaw(input);
    return decodeText(
      body
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
    ).slice(0, this.maxOutput);
  }

  async fetchRaw(input, extraHeaders = {}) {
    let current;
    try { current = new URL(input); } catch { throw new Error("Invalid URL."); }
    for (let hop = 0; hop < 4; hop++) {
      if (current.protocol !== "https:" || current.username || current.password || !current.hostname) {
        throw new Error("Only public HTTPS URLs are allowed.");
      }
      if (net.isIP(current.hostname)) throw new Error("IP-literal URLs are not allowed.");
      // IPv6 is intentionally unsupported by this sandbox, so only inspect IPv4 records.
      const records = (await dns.lookup(current.hostname, { all: true, verbatim: true }))
        .filter(record => record.family === 4);
      if (!records.length || records.some(record => isPrivate(record.address))) {
        throw new Error("Destination is not allowed.");
      }
      // Pin the HTTPS connection to the exact address that was checked to prevent DNS rebinding.
      const record = records[0];
      const response = await requestPinned(current, record.address, record.family, this.fetchTimeout, this.maxBytes, extraHeaders);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;
        if (!location) throw new Error("Invalid redirect.");
        current = new URL(location, current);
        continue;
      }
      if (response.status < 200 || response.status >= 300) throw new Error("HTTP " + response.status);
      const type = String(response.headers["content-type"] ?? "");
      if (!/text\/(plain|html|xml)|application\/(json|xml)|application\/rss\+xml/i.test(type)) {
        throw new Error("Only text, HTML and JSON responses are allowed.");
      }
      return response.body;
    }
    throw new Error("Too many redirects.");
  }
}
