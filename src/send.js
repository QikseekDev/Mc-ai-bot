export const CHAT_CHUNK_DELAY_MS = 1000;

export async function sendChunks({
  client,
  chunks,
  onChunk,
  isActive = () => true,
  delayMs = CHAT_CHUNK_DELAY_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  for (let index = 0; index < chunks.length; index++) {
    if (!client || client.ended || !isActive()) return false;
    client.chat(chunks[index], { skipPreview: true });
    onChunk?.(chunks[index]);
    // Pace every chunk, including the last, so separate tell() calls also wait.
    await sleep(delayMs);
  }
  return true;
}
