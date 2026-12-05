import { readFile } from "node:fs/promises";
import { KaboomWiki } from "../src/wiki.js";

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const wiki = new KaboomWiki({ ...config.wiki, logger: console });
const count = await wiki.refresh();
console.log("Cached " + count + " Kaboom wiki articles in " + wiki.cacheFile);
