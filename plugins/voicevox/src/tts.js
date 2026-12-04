import { writeFileSync, unlinkSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { withPlayLock, playFile } from "./play.js";

const VOICEVOX_HOST = "http://localhost:50021";

// Returns a WAV buffer, or an error message string
export async function synthesize(text, speakerId, speed) {
  const queryResp = await fetch(
    `${VOICEVOX_HOST}/audio_query?text=${encodeURIComponent(text)}&speaker=${speakerId}`,
    { method: "POST", signal: AbortSignal.timeout(10000) }
  );
  if (!queryResp.ok) return `audio_query failed: ${queryResp.status}`;
  const query = await queryResp.json();
  query.speedScale = speed;

  const synthResp = await fetch(`${VOICEVOX_HOST}/synthesis?speaker=${speakerId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(query),
    signal: AbortSignal.timeout(30000)
  });
  if (!synthResp.ok) return `synthesis failed: ${synthResp.status}`;
  return Buffer.from(await synthResp.arrayBuffer());
}

// Synthesize the next text while the current one plays, so there is almost no gap.
// Returns a list of error messages (empty on success).
export async function speakTexts(texts, speakerId, speed, autoPlay = true) {
  if (!texts?.length) return [];
  const errors = [];
  const tmpFiles = [];
  const run = async (keepAlive = () => {}) => {
    let wav = await synthesize(texts[0], speakerId, speed);
    for (let i = 0; i < texts.length; i++) {
      let tmpFile = null;
      if (typeof wav === "string") {
        errors.push(`[${i}] Error: ${wav}`);
      } else {
        tmpFile = join(tmpdir(), `voicevox.${process.pid}.${randomUUID()}.wav`);
        tmpFiles.push(tmpFile);
        writeFileSync(tmpFile, wav);
      }

      const nextPromise = i + 1 < texts.length
        ? synthesize(texts[i + 1], speakerId, speed).catch(e => e.message)
        : null;
      if (autoPlay && tmpFile) playFile(tmpFile);
      keepAlive();
      if (nextPromise) wav = await nextPromise;
    }
  };
  try {
    // Hold the lock for the whole batch so other audio cannot cut in between sentences
    await (autoPlay ? withPlayLock(run) : run());
    return errors;
  } finally {
    for (const f of tmpFiles) if (existsSync(f)) unlinkSync(f);
  }
}
