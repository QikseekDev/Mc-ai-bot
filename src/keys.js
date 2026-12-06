// Collects every NVIDIA API key from the environment, in order:
// NVIDIA_API_KEY, then NVIDIA_API_KEY2, NVIDIA_API_KEY3, ... (NVIDIA_API_KEY_2 also works).
// Duplicates are dropped, and keys with non-ASCII characters are reported and skipped.
export function loadApiKeys(env = process.env) {
  const entries = [];
  const add = name => {
    const value = String(env[name] ?? "").trim();
    if (value && !entries.some(item => item.value === value)) entries.push({ name, value });
  };

  add("NVIDIA_API_KEY");
  const numbered = Object.keys(env)
    .map(name => ({ name, match: /^NVIDIA_API_KEY_?(\d+)$/.exec(name) }))
    .filter(item => item.match)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  for (const item of numbered) add(item.name);

  const isAscii = value => ![...value].some(char => char.codePointAt(0) > 255);
  return {
    keys: entries.filter(item => isAscii(item.value)).map(item => item.value),
    names: entries.filter(item => isAscii(item.value)).map(item => item.name),
    bad: entries.filter(item => !isAscii(item.value)).map(item => item.name)
  };
}
