export function clean(value) {
  return String(value ?? "")
    .replace(/§[0-9a-fk-or]/gi, "")
    .replace(/[\r\n\t]/g, " ")
    .trim();
}

// The configured trigger plus a direct greeting using the bot's own name, such
// as "hey vojta_b". Longest first so "hey ai bot" wins over "hey ai".
export function buildTriggers(configured, username) {
  const triggers = [];
  const add = value => {
    const trigger = String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (trigger && !triggers.includes(trigger)) triggers.push(trigger);
  };
  add(configured || "hey ai");
  const name = String(username ?? "").trim();
  if (name) add("hey " + name);
  return triggers.sort((a, b) => b.length - a.length);
}

export function matchTrigger(message, triggers) {
  const text = String(message ?? "").replace(/^\s+/, "");
  const lower = text.toLowerCase();
  const isWord = char => /[a-z0-9_]/.test(char);
  for (const trigger of triggers) {
    if (!lower.startsWith(trigger)) continue;
    const after = lower[trigger.length] ?? "";
    if (after && isWord(after)) continue;
    const prompt = text
      .slice(trigger.length)
      .replace(/^[\s,!.?:;-]+/, "")
      .trim();
    return { trigger, prompt };
  }
  return null;
}

export function splitChatMessage(value, maxLength) {
  const limit = Math.max(32, Math.min(256, Number(maxLength) || 256));
  const minBreak = Math.max(24, Math.floor(limit * 0.6));
  const chars = Array.from(clean(value));
  const chunks = [];
  let start = 0;

  const isSpace = char => /\s/.test(char);
  const isSentenceEnd = char => /[.!?…]/.test(char);
  const isClauseEnd = char => /[;:,]/.test(char);

  while (start < chars.length) {
    if (chars.length - start <= limit) {
      const tail = chars.slice(start).join("").trim();
      if (tail) chunks.push(tail);
      break;
    }

    const window = chars.slice(start, start + limit);
    let cut = -1;

    // Prefer the latest sentence ending that is followed by whitespace.
    for (let index = window.length - 1; index >= minBreak; index--) {
      if (isSentenceEnd(window[index]) && (index + 1 === window.length || isSpace(window[index + 1]))) {
        cut = index + 1;
        break;
      }
    }

    // Then clause punctuation, so lists and clauses stay readable.
    if (cut < 0) {
      for (let index = window.length - 1; index >= minBreak; index--) {
        if (isClauseEnd(window[index]) && (index + 1 === window.length || isSpace(window[index + 1]))) {
          cut = index + 1;
          break;
        }
      }
    }

    // Then any whitespace, so we avoid cutting through a word.
    if (cut < 0) {
      for (let index = window.length - 1; index >= 1; index--) {
        if (isSpace(window[index])) {
          cut = index;
          break;
        }
      }
    }

    // Last resort: a hard cut at the limit. Array.from keeps code points intact.
    if (cut <= 0) cut = limit;

    const chunk = chars.slice(start, start + cut).join("").trim();
    if (chunk) chunks.push(chunk);
    start += cut;
    while (start < chars.length && isSpace(chars[start])) start++;
  }

  return chunks;
}
