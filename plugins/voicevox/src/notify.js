import { readFileSync, writeFileSync, unlinkSync, existsSync, appendFileSync, statSync } from "fs";
import { homedir, tmpdir, platform } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { speakTexts } from "./tts.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_SPEED = 1.3;
const SPEAKERS_DIR = join(__dirname, "..", "speakers");

function readJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// Project settings take precedence over global settings, key by key
function resolveSetting(cwd, key, fallback) {
  const paths = [];
  if (cwd) paths.push(join(cwd, ".claude", "settings.voicevox.json"));
  paths.push(join(homedir(), ".claude", "settings.voicevox.json"));
  for (const p of paths) {
    const value = readJson(p)?.voicevox?.[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return fallback;
}

// Non-negative integer, or Infinity for "all"; invalid values use the fallback
function parseLineCount(value, fallback) {
  if (value === "all") return Infinity;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function loadSpeakerConfig(name) {
  return readJson(join(SPEAKERS_DIR, `${name}.json`)) ?? {
    styles: [{ id: 1, name: "ノーマル", default: true }],
    notifications: {
      default: "通知", task_complete: "タスク完了",
      permission_needed: "許可が必要", question: "質問がある",
      tool_permission: "{tool}の許可が必要"
    }
  };
}

function getDefaultSpeakerId(config) {
  const styles = config.styles ?? [];
  return (styles.find(s => s.default) ?? styles[0])?.id ?? 1;
}

function extractSessionTitle(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return "Claude Code";
  try {
    const lines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const data = JSON.parse(line);
        if (data.type === "summary" && data.summary) return data.summary;
      } catch {}
    }
    const parts = transcriptPath.split("/").slice(-2)[0].split("-");
    if (parts.length > 0) return parts[parts.length - 1];
  } catch {}
  return "Claude Code";
}

function extractSpeakerIdFromText(text) {
  const lines = text.trimEnd().split("\n");
  const m = lines[lines.length - 1]?.trim().match(/^\(?speaker_id:\s*(\d+)\)?$/);
  return m ? parseInt(m[1]) : null;
}

function removeSpeakerIdLine(text) {
  const lines = text.trimEnd().split("\n");
  if (/^\(?speaker_id:\s*\d+\)?$/.test(lines[lines.length - 1]?.trim())) {
    return lines.slice(0, -1).join("\n").trimEnd();
  }
  return text;
}

function extractLastAssistantMessage(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [null, null];
  try {
    const lines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const data = JSON.parse(line);
        if (data.type !== "assistant") continue;
        for (const block of data.message?.content ?? []) {
          if (block.type !== "text") continue;
          const fullText = block.text?.trim();
          if (!fullText) continue;
          const speakerId = extractSpeakerIdFromText(fullText);
          const body = removeSpeakerIdLine(fullText);
          if (body) return [body, speakerId];
        }
      } catch {}
    }
  } catch {}
  return [null, null];
}

// Find the latest tool_use that has no tool_result yet (the one awaiting permission)
function extractPendingToolName(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    const lines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean).reverse();
    const resolved = new Set();
    for (const line of lines) {
      try {
        const data = JSON.parse(line);
        const blocks = data.message?.content;
        if (!Array.isArray(blocks)) continue;
        for (const block of [...blocks].reverse()) {
          if (block.type === "tool_result") resolved.add(block.tool_use_id);
          if (block.type === "tool_use" && !resolved.has(block.id)) {
            // mcp__server__tool -> tool
            return block.name?.split("__").pop() || null;
          }
        }
      } catch {}
    }
  } catch {}
  return null;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitForPendingToolName(transcriptPath) {
  // The tool_use may take a moment to be flushed to the transcript
  for (let i = 0; i < 10; i++) {
    const tool = extractPendingToolName(transcriptPath);
    if (tool) return tool;
    await sleep(200);
  }
  return null;
}

// Parallel tool calls fire several permission notifications at once; speak only the first
const PERMISSION_DEBOUNCE_MS = 2000;

function acquirePermissionNotifyLock(sessionId) {
  const lockFile = join(tmpdir(), `voicevox-permission.${sessionId || "default"}.lock`);
  try {
    writeFileSync(lockFile, "", { flag: "wx" });
    return true;
  } catch {}
  try {
    if (Date.now() - statSync(lockFile).mtimeMs < PERMISSION_DEBOUNCE_MS) return false;
    unlinkSync(lockFile);
    writeFileSync(lockFile, "", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function firstLine(text) {
  return text?.split("\n")[0] ?? null;
}

// Turn a Markdown response into lines worth reading aloud (code blocks are skipped)
function toSpeechLines(text) {
  const lines = [];
  let inCode = false;
  for (const raw of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) { inCode = !inCode; continue; }
    if (inCode) continue;
    if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(raw)) continue; // table separator row
    const line = raw
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*([-*+]|\d+\.)\s+/, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .replace(/\s*\|\s*/g, "、")
      .replace(/^、|、$/g, "")
      .trim();
    if (line) lines.push(line);
  }
  return lines;
}

// Full text of the latest response for Stop events
function resolveStopMessage(lastAssistantMessage, transcriptPath) {
  // last_assistant_message is always the latest; the transcript may not be flushed yet
  const latest = lastAssistantMessage?.trim();
  if (latest) return removeSpeakerIdLine(latest);
  return extractLastAssistantMessage(transcriptPath)[0];
}

async function processHookMessage(hookEvent, message, transcriptPath, notifications) {

  if (hookEvent === "Notification") {
    if (!message) return notifications.permission_needed ?? "許可が必要";
    if (message.startsWith("Claude needs your permission")) {
      // Newer versions omit the tool name, so fall back to the pending tool_use in the transcript
      const tool = message.match(/^Claude needs your permission to use\s+(.+?)\.?$/)?.[1]
        ?? await waitForPendingToolName(transcriptPath);
      if (!tool) return notifications.permission_needed ?? "許可が必要";
      return (notifications.tool_permission ?? "{tool}の許可が必要").replace("{tool}", tool);
    }
    if (message.startsWith("Claude is waiting")) process.exit(0);
    if (message.startsWith("Claude has a question")) return notifications.question ?? "質問がある";
    if (message.startsWith("Claude wants to")) return notifications.permission_needed ?? "許可が必要";
    if (message.startsWith("Claude Code needs your attention")) {
      const q = firstLine(extractLastAssistantMessage(transcriptPath)[0]);
      return q || (notifications.question ?? "質問がある");
    }
    if (message.startsWith("Claude Code needs your approval")) return notifications.permission_needed ?? "許可が必要";
    return message;
  }

  return message || (notifications.default ?? "通知");
}

async function speak(texts, speakerId, speed) {
  try {
    const errors = await speakTexts(texts, speakerId, speed);
    for (const e of errors) process.stderr.write(`VOICEVOX ${e}\n`);
  } catch (e) {
    const msg = e?.cause?.code === "ECONNREFUSED" ? "Cannot connect to VOICEVOX" : e.message;
    process.stderr.write(`${msg}\n`);
  }
}

// Long readings outlive the hook timeout, so hand them to a detached process
function speakInBackground(texts, speakerId, speed) {
  const jobFile = join(tmpdir(), `voicevox-job.${process.pid}.${randomUUID()}.json`);
  writeFileSync(jobFile, JSON.stringify({ texts, speakerId, speed }));
  spawn(process.execPath, [__filename, "--speak-job", jobFile], { detached: true, stdio: "ignore" }).unref();
}

function showNotification(title, message) {
  if (platform() === "darwin") {
    spawnSync("terminal-notifier", ["-title", title, "-message", message, "-ignoreDnD"], { stdio: "ignore" });
  } else if (spawnSync("which", ["notify-send"], { stdio: "ignore" }).status === 0) {
    spawnSync("notify-send", [title, message], { stdio: "ignore" });
  }
}

// Background reading started by speakInBackground
if (process.argv[2] === "--speak-job") {
  const jobFile = process.argv[3];
  const job = readJson(jobFile);
  try { unlinkSync(jobFile); } catch {}
  if (job) await speak(job.texts, job.speakerId, job.speed);
  process.exit(0);
}

// Main
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { data += chunk; });
process.stdin.on("end", async () => {
  let input = {};
  try { input = JSON.parse(data); } catch {}

  try { appendFileSync("/tmp/voicevox-debug.log", JSON.stringify(input) + "\n"); } catch {}

  const { hook_event_name: hookEvent = "", message, last_assistant_message: lastAssistantMessage, transcript_path: transcriptPath, cwd, session_id: sessionId } = input;

  if (hookEvent === "Notification" && message?.startsWith("Claude needs your permission")
      && !acquirePermissionNotifyLock(sessionId)) process.exit(0);

  const speakerName = resolveSetting(cwd, "current_speaker", "zundamon");
  const config = loadSpeakerConfig(speakerName);
  const notifications = config.notifications ?? {};

  let speakerId = getDefaultSpeakerId(config);

  // Stop events carry the latest message; other events fall back to the transcript
  const [, transcriptSpeakerId] = hookEvent === "Stop" && lastAssistantMessage
    ? [null, extractSpeakerIdFromText(lastAssistantMessage)]
    : extractLastAssistantMessage(transcriptPath);
  if (transcriptSpeakerId !== null) speakerId = transcriptSpeakerId;

  const title = extractSessionTitle(transcriptPath);

  if (hookEvent !== "Stop") {
    const text = await processHookMessage(hookEvent, message, transcriptPath, notifications);
    showNotification(title, text);
    await speak([text], speakerId, DEFAULT_SPEED);
    return;
  }

  const response = resolveStopMessage(lastAssistantMessage, transcriptPath);
  if (!response) {
    const text = notifications.task_complete ?? "タスク完了";
    showNotification(title, text);
    await speak([text], speakerId, DEFAULT_SPEED);
    return;
  }

  showNotification(title, firstLine(response));

  const notifyLines = parseLineCount(resolveSetting(cwd, "notify_lines", 1), 1);
  const extraLines = parseLineCount(resolveSetting(cwd, "extra_lines", 0), 0);
  const lines = toSpeechLines(response);
  const notifyTexts = lines.slice(0, notifyLines);
  const extraTexts = lines.slice(notifyTexts.length, notifyTexts.length + extraLines);

  if (extraTexts.length > 0) {
    // Read both parts in one batch so other audio cannot cut in between
    speakInBackground([...notifyTexts, ...extraTexts], speakerId, DEFAULT_SPEED);
  } else {
    await speak(notifyTexts, speakerId, DEFAULT_SPEED);
  }
});
