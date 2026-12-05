import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { KABOOM_KNOWLEDGE } from "./wiki-knowledge.js";

const USER_AGENT = "mc-ai-bot/1.0 (Kaboom wiki cache)";

function stripTags(value) {
  return String(value ?? "").replace(/<[^>]+>/g, " ");
}

export function cleanWikitext(value) {
  return String(value ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*\/>/gi, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, "")
    .replace(/\{\{[\s\S]*?\}\}/g, "")
    .replace(/\[\[(?:File|Image):[^\]]*\]\]/gi, "")
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, "$1")
    .replace(/\[https?:\/\/([^\s\]]+)\s+([^\]]+)\]/g, "$2 ($1)")
    .replace(/\[https?:\/\/[^\]]+\]/g, "")
    .replace(/'''?/g, "")
    .replace(/^=+\s*(.*?)\s*=+$/gm, "\n## $1\n")
    .replace(/^\s*\{\|.*$/gm, "")
    .replace(/^\s*\|\}.*$/gm, "")
    .replace(/^\s*\|-.*$/gm, "")
    .replace(/^\s*!\s*/gm, "")
    .replace(/^\s*\|\s*/gm, "")
    .replace(/!!/g, " | ")
    .replace(/\|\|/g, " | ")
    .replace(/\[\[Category:[^\]]+\]\]/gi, "")
    .replace(stripTags, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeTitle(value) {
  let title = String(value ?? "").trim();
  if (!title) return "";
  try {
    const url = new URL(title);
    if (url.hostname.endsWith("kaboom.wiki")) {
      const fromQuery = url.searchParams.get("title");
      title = fromQuery || decodeURIComponent(url.pathname.replace(/^\/wiki\//, ""));
    }
  } catch {
    // Not a URL; use the raw title.
  }
  return title.replace(/_/g, " ").replace(/#.*$/, "").trim();
}

function snippetFor(text, query) {
  const lower = text.toLowerCase();
  const term = String(query ?? "").toLowerCase().split(/\s+/).find(Boolean) ?? "";
  const index = term ? lower.indexOf(term) : -1;
  if (index < 0) return text.replace(/\s+/g, " ").slice(0, 240).trim();
  return text
    .slice(Math.max(0, index - 90), index + 240)
    .replace(/\s+/g, " ")
    .trim();
}

export class KaboomWiki {
  constructor(config = {}) {
    this.enabled = config.enabled !== false;
    this.baseUrl = String(config.baseUrl ?? "https://kaboom.wiki").replace(/\/$/, "");
    this.apiUrl = String(config.apiUrl ?? this.baseUrl + "/api.php");
    this.cacheFile = path.resolve(config.cacheFile ?? "./data/kaboom-wiki.json");
    this.refreshIntervalMs = Math.max(0, Number(config.refreshIntervalMs) || 86400000);
    this.timeoutMs = Math.max(1000, Number(config.timeoutMs) || 20000);
    this.maxPageChars = Math.max(500, Number(config.maxPageChars) || 6000);
    this.maxResults = Math.max(1, Math.min(10, Number(config.maxResults) || 5));
    this.pages = new Map();
    this.redirects = {};
    this.fetchedAt = 0;
    this.refreshing = null;
    this.log = config.logger ?? console;
  }

  async init() {
    if (!this.enabled) return this;
    await this.load();
    if (!this.pages.size) {
      try {
        await this.refresh();
      } catch (error) {
        this.log.warn?.("[wiki] Could not download the Kaboom wiki cache: " + error.message);
      }
    }
    return this;
  }

  async load() {
    try {
      const raw = await readFile(this.cacheFile, "utf8");
      const data = JSON.parse(raw);
      if (!data || typeof data.pages !== "object") return;
      this.pages = new Map();
      for (const [title, page] of Object.entries(data.pages)) {
        const content = String(page?.content ?? "");
        this.pages.set(title, {
          pageid: page?.pageid,
          content,
          text: cleanWikitext(content)
        });
      }
      this.redirects = data.redirects && typeof data.redirects === "object" ? data.redirects : {};
      this.fetchedAt = Date.parse(data.fetchedAt ?? "") || 0;
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.log.warn?.("[wiki] Could not read " + this.cacheFile + ": " + error.message);
      }
    }
  }

  async save() {
    await mkdir(path.dirname(this.cacheFile), { recursive: true });
    const pages = {};
    for (const [title, page] of this.pages) {
      pages[title] = { pageid: page.pageid, content: page.content };
    }
    const temporary = this.cacheFile + ".tmp";
    await writeFile(temporary, JSON.stringify({
      version: 1,
      fetchedAt: new Date(this.fetchedAt || Date.now()).toISOString(),
      redirects: this.redirects,
      pages
    }, null, 2) + "\n", "utf8");
    await rename(temporary, this.cacheFile);
  }

  async request(params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.apiUrl + "?" + new URLSearchParams(params), {
        signal: controller.signal,
        headers: { "user-agent": USER_AGENT }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async listTitles() {
    const titles = [];
    let continuation = {};
    do {
      const data = await this.request({
        action: "query",
        format: "json",
        list: "allpages",
        apnamespace: "0",
        aplimit: "500",
        ...continuation
      });
      for (const page of data.query?.allpages ?? []) titles.push(page.title);
      continuation = data.continue ?? {};
    } while (continuation.continue);
    return titles;
  }

  async refresh() {
    if (!this.enabled) throw new Error("The Kaboom wiki cache is disabled.");
    const titles = await this.listTitles();
    const pages = new Map();
    const redirects = {};
    for (let start = 0; start < titles.length; start += 50) {
      const batch = titles.slice(start, start + 50);
      const data = await this.request({
        action: "query",
        format: "json",
        formatversion: "2",
        prop: "revisions",
        rvprop: "content",
        rvslots: "main",
        titles: batch.join("|"),
        redirects: "1"
      });
      for (const redirect of data.query?.redirects ?? []) redirects[redirect.from] = redirect.to;
      for (const page of data.query?.pages ?? []) {
        if (page.missing) continue;
        const content = page.revisions?.[0]?.slots?.main?.content ?? "";
        pages.set(page.title, {
          pageid: page.pageid,
          content,
          text: cleanWikitext(content)
        });
      }
    }
    this.pages = pages;
    this.redirects = redirects;
    this.fetchedAt = Date.now();
    await this.save();
    this.log.info?.("[wiki] Cached " + pages.size + " Kaboom wiki articles.");
    return pages.size;
  }

  refreshInBackground() {
    if (!this.enabled || this.refreshing) return;
    if (this.pages.size && Date.now() - this.fetchedAt < this.refreshIntervalMs) return;
    this.refreshing = this.refresh()
      .catch(error => this.log.warn?.("[wiki] Background refresh failed: " + error.message))
      .finally(() => { this.refreshing = null; });
  }

  urlFor(title) {
    return this.baseUrl + "/wiki/" + encodeURIComponent(String(title).replace(/ /g, "_"));
  }

  resolveTitle(input) {
    const title = normalizeTitle(input);
    if (!title) return "";
    if (this.pages.has(title)) return title;
    const lower = title.toLowerCase();
    for (const name of this.pages.keys()) {
      if (name.toLowerCase() === lower) return name;
    }
    for (const [from, to] of Object.entries(this.redirects)) {
      if (from.toLowerCase() === lower) return to;
    }
    for (const name of this.pages.keys()) {
      if (name.toLowerCase().includes(lower) || lower.includes(name.toLowerCase())) return name;
    }
    return "";
  }

  async fetchPage(input) {
    const title = normalizeTitle(input);
    if (!title) return null;
    try {
      const data = await this.request({
        action: "query",
        format: "json",
        formatversion: "2",
        prop: "revisions",
        rvprop: "content",
        rvslots: "main",
        titles: title,
        redirects: "1"
      });
      for (const redirect of data.query?.redirects ?? []) this.redirects[redirect.from] = redirect.to;
      const page = (data.query?.pages ?? [])[0];
      if (!page || page.missing) return null;
      const content = page.revisions?.[0]?.slots?.main?.content ?? "";
      const entry = {
        pageid: page.pageid,
        content,
        text: cleanWikitext(content)
      };
      this.pages.set(page.title, entry);
      this.redirects[title] = page.title;
      return {
        title: page.title,
        url: this.urlFor(page.title),
        text: entry.text
      };
    } catch (error) {
      this.log.warn?.("[wiki] Fetch failed for " + title + ": " + error.message);
      return null;
    }
  }

  async page(input) {
    const title = this.resolveTitle(input);
    if (title) {
      const entry = this.pages.get(title);
      return {
        title,
        url: this.urlFor(title),
        text: entry.text.slice(0, this.maxPageChars)
      };
    }
    if (!this.enabled) return null;
    const fetched = await this.fetchPage(input);
    if (!fetched) return null;
    return { ...fetched, text: fetched.text.slice(0, this.maxPageChars) };
  }

  search(query, limit = this.maxResults) {
    const terms = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const results = [];
    for (const [title, page] of this.pages) {
      const text = page.text ?? "";
      const lowerTitle = title.toLowerCase();
      const lowerText = text.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lowerTitle === term) score += 30;
        else if (lowerTitle.includes(term)) score += 12;
        const count = lowerText.split(term).length - 1;
        score += Math.min(count, 6) * 2;
      }
      if (!score) continue;
      results.push({
        title,
        score,
        snippet: snippetFor(text, query),
        url: this.urlFor(title)
      });
    }
    return results
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, Math.max(1, Math.min(10, Number(limit) || this.maxResults)));
  }

  promptContext() {
    if (!this.enabled) return "";
    const count = this.pages.size;
    const cache = count
      ? "Kaboom Wiki cache: " + count + " articles. Use wiki_search and wiki_page for details; cite the page title."
      : "The Kaboom Wiki cache is empty right now. Use wiki_page to fetch a page directly if needed.";
    return KABOOM_KNOWLEDGE + "\n\n" + cache;
  }
}
