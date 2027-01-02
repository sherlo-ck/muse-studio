import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { loadAccountsConfig, resolveBinary, sanitizeFileSegment } from "./config.mjs";
import { readShotManifest, resolveProjectDir } from "./project.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");
const FFPROBE_BIN = resolveBinary("ffprobe");

const RESOLUTION_MAP = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "21:9": { width: 2520, height: 1080 },
};

async function runFfmpeg(args) {
  try {
    return await execFileAsync(FFMPEG_BIN, args, { maxBuffer: 30 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`ffmpeg failed: ${err.stderr || err.message}`);
  }
}

export async function probeVideoInfo(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Media file not found: ${abs}`);
  }
  const { stdout } = await execFileAsync(FFPROBE_BIN, [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    abs,
  ]);
  const info = JSON.parse(stdout);
  const vStream = (info.streams || []).find((s) => s.codec_type === "video");
  const aStream = (info.streams || []).find((s) => s.codec_type === "audio");
  return {
    path: abs,
    durationSec: Number(Number(info.format?.duration || 0).toFixed(2)),
    bytes: Number(info.format?.size || fs.statSync(abs).size),
    video: vStream
      ? {
          codec: vStream.codec_name,
          width: vStream.width,
          height: vStream.height,
          fps: vStream.r_frame_rate,
        }
      : null,
    audio: aStream
      ? {
          codec: aStream.codec_name,
          sampleRate: Number(aStream.sample_rate || 0),
          channels: aStream.channels,
        }
      : null,
  };
}

/**
 * Generate a 3x2 (or custom cols x rows) visual QC contact sheet PNG from a video clip
 * so the director agent can inspect facial/wardrobe consistency and motion artifacts with read_file.
 */
export async function inspectClipContactSheet(videoPath, outputImagePath, { cols = 3, rows = 2, tileWidth = 360 } = {}) {
  const safeCols = Math.max(1, Math.min(8, Math.round(Number(cols) || 3)));
  const safeRows = Math.max(1, Math.min(8, Math.round(Number(rows) || 2)));
  const safeTileWidth = Math.max(120, Math.min(1080, Math.round((Number(tileWidth) || 360) / 2) * 2));
  const info = await probeVideoInfo(videoPath);
  const totalFrames = safeCols * safeRows;
  const duration = Math.max(0.2, info.durationSec);
  const outPath = outputImagePath
    ? path.resolve(outputImagePath)
    : path.join(path.dirname(info.path), `${sanitizeFileSegment(path.basename(info.path, path.extname(info.path)))}_qc_sheet.png`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-qc-"));
  try {
    const frameFiles = [];
    for (let i = 0; i < totalFrames; i += 1) {
      const ratio = totalFrames === 1 ? 0.5 : i / (totalFrames - 1);
      // Avoid seeking right at EOF where ffmpeg may produce 0 frames
      const ts = Math.max(0, Math.min(duration - 0.08, duration * ratio));
      const seqIdx = frameFiles.length;
      const framePath = path.join(tmpDir, `f_${String(seqIdx).padStart(2, "0")}.png`);
      await runFfmpeg([
        "-y",
        "-ss", ts.toFixed(3),
        "-i", info.path,
        "-frames:v", "1",
        "-vf", `scale=${safeTileWidth}:-2:flags=lanczos`,
        framePath,
      ]).catch(async () => {
        // Fallback to first frame if EOF seek fails on ultra-short clips
        await runFfmpeg([
          "-y",
          "-i", info.path,
          "-frames:v", "1",
          "-vf", `scale=${safeTileWidth}:-2:flags=lanczos`,
          framePath,
        ]).catch(() => {});
      });
      if (fs.existsSync(framePath) && fs.statSync(framePath).size > 0) {
        frameFiles.push(framePath);
      }
    }

    if (frameFiles.length === 0) {
      throw new Error(`Could not extract any inspection frames from ${info.path}`);
    }

    await runFfmpeg([
      "-y",
      "-i", path.join(tmpDir, "f_%02d.png"),
      "-vf", `tile=${safeCols}x${safeRows}:padding=8:margin=8:color=0x111111`,
      "-frames:v", "1",
      outPath,
    ]);

    return {
      ...info,
      contactSheetPath: outPath,
      framesExtracted: frameFiles.length,
      grid: `${safeCols}x${safeRows}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function formatSrtTimestamp(seconds) {
  const msTotal = Math.max(0, Math.round(seconds * 1000));
  const hrs = Math.floor(msTotal / 3600000);
  const mins = Math.floor((msTotal % 3600000) / 60000);
  const secs = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export function writeSrtFile(cues, outPath) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const blocks = cues.map((cue, idx) => {
    const start = formatSrtTimestamp(cue.start);
    const end = formatSrtTimestamp(cue.end);
    return `${idx + 1}\n${start} --> ${end}\n${String(cue.text || "").trim()}`;
  });
  fs.writeFileSync(abs, `${blocks.join("\n\n")}\n`, "utf8");
  return abs;
}

function parseSrtTimeToSec(str) {
  const m = String(str).trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export function parseSrtFile(srtPath) {
  const abs = path.resolve(srtPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`SRT file not found: ${abs}`);
  }
  const content = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n").trim();
  if (!content) return [];
  const cues = [];
  for (const block of content.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeLineIdx === -1) continue;
    const [startStr, endStr] = lines[timeLineIdx].split("-->");
    const text = lines.slice(timeLineIdx + 1).join("\n").trim();
    if (!text) continue;
    const start = parseSrtTimeToSec(startStr);
    const end = parseSrtTimeToSec(endStr);
    if (end > start) {
      cues.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text });
    }
  }
  return cues;
}

function splitDialogueSentences(text, maxChars = 16) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/(?<=[。！？!?；;…\n])|(?<=,)\s+|(?<=，)/)
    .map((s) => s.replace(/^["“”'‘’\s]+|["“”'‘’\s]+$/g, "").trim())
    .filter(Boolean);

  const chunks = [];
  for (const part of rawParts) {
    if (part.length <= maxChars) {
      chunks.push(part);
    } else {
      for (let i = 0; i < part.length; i += maxChars) {
        chunks.push(part.slice(i, i + maxChars));
      }
    }
  }
  return chunks;
}

/**
 * Infer approximate spoken-dialogue time window [startSec, endSec] from beat markers in prompt,
 * supporting both parenthesized "(8-12s)" and line-prefixed "3.5-7.8s:" markers, and spanning
 * all speech-bearing beats within the shot.
 */
export function inferDialogueWindowFromPrompt(prompt, dialogue, clipDuration) {
  const text = String(prompt || "");
  if (!text) return null;

  const beatRe = /(?:\(\s*|(?:^|\n)[ \t]*(?:[-*•]\s*)?|\bFrom\s+)(\d+(?:\.\d+)?)\s*[-–~to]+\s*(\d+(?:\.\d+)?)\s*s(?:\s*\)|\s*[:：,])?/gim;
  const matches = [];
  let m;
  while ((m = beatRe.exec(text)) !== null) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > clipDuration + 2) continue;
    matches.push({
      start,
      end,
      index: m.index,
      len: m[0].length,
    });
  }
  if (matches.length === 0) return null;

  const dialogueProbe = String(dialogue || "").replace(/[，。！？、,.!?\s"“”]+/g, "").slice(0, 6);
  let speechStart = Infinity;
  let speechEnd = -Infinity;
  for (let i = 0; i < matches.length; i += 1) {
    const segStart = matches[i].index + matches[i].len;
    const segEnd = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const segment = text.slice(segStart, segEnd);
    const hasQuote = (dialogueProbe && segment.includes(dialogueProbe)) || /["“][^"”]{2,}["”]/.test(segment);
    const hasSpeechVerb =
      /\b(speak|speaking|speaks|says|saying|whisper|whispering|murmur|murmurs|murmuring|shout|shouting|shouts|calls\s+out|exclaims|replies|boasts|cheer|cheers|dialogue)\b|开口|说道|低语|念白|台词|喊话|齐呼/i.test(
        segment
      );
    const isExplicitSilent = /\b(silent|no speech|reaction hold)\b|静默|无台词/i.test(segment) && !hasQuote && !hasSpeechVerb;
    if (!isExplicitSilent && (hasQuote || hasSpeechVerb)) {
      speechStart = Math.min(speechStart, matches[i].start);
      speechEnd = Math.max(speechEnd, matches[i].end);
    }
  }
  if (!Number.isFinite(speechStart) || !Number.isFinite(speechEnd) || speechEnd <= speechStart) return null;

  const start = Math.max(0, Math.min(clipDuration - 0.5, speechStart));
  const end = Math.max(start + 0.5, Math.min(clipDuration - 0.05, speechEnd));
  return { start: Number(start.toFixed(2)), end: Number(end.toFixed(2)) };
}

/**
 * Build timed subtitle cues from shot-manifest.json dialogues using actual clip durations (accounting for xfade overlap).
 * Timing priority per shot:
 * 1. Explicit `shot.dialogue_cues` (exact clip-relative [{ start, end, text }] verified against actual audio)
 * 2. Explicit `shot.dialogue_start_sec` / `shot.dialogue_end_sec`
 * 3. Beat-marker window inferred from `shot.prompt` (e.g. "(8-12s) ... speaking ...")
 * 4. Full clip duration fallback
 */
export async function buildSubtitlesFromManifest(
  projectNameOrPath,
  { episode = 1, transitionSec = 0, maxCharsPerLine = 16, onlyExistingClips = true, clipTimeline = null } = {}
) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const manifest = readShotManifest(projectDir, episode);
  const cues = [];
  let cursor = 0;
  let processedClips = 0;
  const timelineByShotId = new Map(
    Array.isArray(clipTimeline) ? clipTimeline.filter((t) => t?.shot_id).map((t) => [t.shot_id, t]) : []
  );

  for (let i = 0; i < manifest.shots.length; i += 1) {
    const shot = manifest.shots[i];
    const clipPath = shot.edited_clip_path || shot.clip_path;
    const hasClip = Boolean(clipPath && fs.existsSync(clipPath));
    if (onlyExistingClips && !hasClip) continue;

    const tlEntry = timelineByShotId.get(shot.shot_id) || null;
    const trimIn = tlEntry
      ? Math.max(0, Number(tlEntry.trimInSec || 0))
      : Number.isFinite(Number(shot.trim_in_sec)) && Number(shot.trim_in_sec) > 0
        ? Number(shot.trim_in_sec)
        : 0;

    let rawDuration = Number(shot.duration_sec || 0);
    if (hasClip && !tlEntry) {
      const probed = await probeVideoInfo(clipPath).catch(() => null);
      if (probed && probed.durationSec > 0) {
        rawDuration = probed.durationSec;
      }
    }
    let duration = tlEntry
      ? Number(tlEntry.trimmedDuration || 0)
      : (() => {
          const trimOut =
            Number.isFinite(Number(shot.trim_out_sec)) && Number(shot.trim_out_sec) > trimIn
              ? Math.min(rawDuration || Number(shot.trim_out_sec), Number(shot.trim_out_sec))
              : rawDuration;
          return Math.max(0, trimOut - trimIn);
        })();
    if (duration <= 0) continue;

    const audioLead = tlEntry ? Math.max(0, Number(tlEntry.audioLeadSec || 0)) : 0;
    const effectiveStart = tlEntry
      ? Math.max(0, Number(tlEntry.timelineStartSec || 0) - audioLead)
      : processedClips === 0
        ? 0
        : Math.max(0, cursor - transitionSec);

    if (Array.isArray(shot.dialogue_cues) && shot.dialogue_cues.length > 0) {
      for (const relCue of shot.dialogue_cues) {
        if (!relCue || !relCue.text) continue;
        const rawStart = Number(relCue.start);
        const rawEnd = Number(relCue.end);
        const shiftedStart = Math.max(0, (Number.isFinite(rawStart) ? rawStart : 0) - trimIn);
        const shiftedEnd = Math.min(duration, (Number.isFinite(rawEnd) ? rawEnd : duration + trimIn) - trimIn);
        if (shiftedEnd <= shiftedStart + 0.04) continue;
        cues.push({
          start: Number((effectiveStart + shiftedStart).toFixed(3)),
          end: Number((effectiveStart + shiftedEnd).toFixed(3)),
          text: String(relCue.text).trim(),
          shot_id: shot.shot_id,
        });
      }
    } else {
      const dialogue = String(shot.dialogue || "").trim();
      if (dialogue) {
        const pieces = splitDialogueSentences(dialogue, maxCharsPerLine);
        const totalChars = pieces.reduce((acc, s) => acc + Math.max(1, s.length), 0);

        let windowStart;
        let windowEnd;
        if (Number.isFinite(Number(shot.dialogue_start_sec)) && shot.dialogue_start_sec !== null && shot.dialogue_start_sec !== undefined) {
          windowStart = Math.max(0, Math.min(duration - 0.4, Number(shot.dialogue_start_sec) - trimIn));
          windowEnd =
            Number.isFinite(Number(shot.dialogue_end_sec)) && shot.dialogue_end_sec !== null && shot.dialogue_end_sec !== undefined
              ? Math.max(windowStart + 0.4, Math.min(duration - 0.05, Number(shot.dialogue_end_sec) - trimIn))
              : Math.max(windowStart + 0.4, duration - 0.1);
        } else {
          const inferred = inferDialogueWindowFromPrompt(shot.prompt, dialogue, rawDuration || duration);
          if (inferred) {
            windowStart = Math.max(0, Math.min(duration - 0.4, inferred.start - trimIn));
            windowEnd = Math.max(windowStart + 0.4, Math.min(duration - 0.05, inferred.end - trimIn));
          } else {
            const padStart = Math.min(0.25, duration * 0.08);
            windowStart = padStart;
            windowEnd = Math.max(padStart + 0.4, duration - padStart);
          }
        }

        const usableDuration = Math.max(0.4, windowEnd - windowStart);
        const clipMaxEnd = effectiveStart + Math.max(0.4, duration - 0.05);
        let subCursor = effectiveStart + windowStart;
        for (let pIdx = 0; pIdx < pieces.length; pIdx += 1) {
          const piece = pieces[pIdx];
          const segDur = (usableDuration * Math.max(1, piece.length)) / totalChars;
          const nextCursor = subCursor + segDur;
          const gap = segDur > 0.12 ? 0.04 : 0.01;
          const cueEnd = Math.min(clipMaxEnd, pIdx < pieces.length - 1 ? Math.max(subCursor + 0.05, nextCursor - gap) : nextCursor);
          if (cueEnd > subCursor) {
            cues.push({
              start: Number(subCursor.toFixed(3)),
              end: Number(cueEnd.toFixed(3)),
              text: piece,
              shot_id: shot.shot_id,
            });
          }
          subCursor = nextCursor;
        }
      }
    }

    cursor = effectiveStart + duration;
    processedClips += 1;
  }

  // Enforce strict monotonic non-overlapping cues across shot boundaries (e.g. fallback J-Cut audio pre-lap)
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let k = 1; k < cues.length; k += 1) {
    const prev = cues[k - 1];
    const curr = cues[k];
    if (curr.start < prev.end + 0.02) {
      const clampedPrevEnd = Math.max(prev.start + 0.25, curr.start - 0.02);
      prev.end = Number(Math.min(prev.end, clampedPrevEnd).toFixed(3));
      if (curr.start < prev.end + 0.02) {
        curr.start = Number((prev.end + 0.02).toFixed(3));
        curr.end = Number(Math.max(curr.start + 0.25, curr.end).toFixed(3));
      }
    }
  }
  return cues;
}

/**
 * Optional local offline speech-to-text using whisper-cli (whisper.cpp) if installed on the user's Mac.
 */
export async function transcribeWithWhisper(videoPath, { modelPath, language = "zh", outputSrtPath } = {}) {
  const absVideo = path.resolve(videoPath);
  if (!fs.existsSync(absVideo)) {
    throw new Error(`Video not found: ${absVideo}`);
  }
  let bin = null;
  let binKind = null;
  for (const candidate of ["whisper-cli", "whisper"]) {
    const resolved = resolveBinary(candidate);
    if (path.isAbsolute(resolved) && fs.existsSync(resolved)) {
      bin = resolved;
      binKind = candidate;
      break;
    }
    try {
      const { stdout } = await execFileAsync("which", [candidate]);
      if (stdout.trim()) {
        bin = stdout.trim();
        binKind = candidate;
        break;
      }
    } catch {
      // keep checking
    }
  }
  if (!bin) {
    throw new Error(
      "Local whisper-cli is not installed. Either install it via `brew install whisper-cpp`, or omit use_whisper to generate subtitles directly from shot-manifest.json / custom cues."
    );
  }
  if (binKind === "whisper-cli" && !modelPath) {
    throw new Error("whisper-cli requires model_path (e.g. path to ggml-base.bin or ggml-medium.bin).");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-whisper-"));
  const wavPath = path.join(tmpDir, "audio.wav");
  const outPrefix = path.join(tmpDir, "transcript");
  try {
    await runFfmpeg(["-y", "-i", absVideo, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath]);
    if (binKind === "whisper-cli") {
      await execFileAsync(bin, ["-m", path.resolve(modelPath), "-f", wavPath, "-l", language, "-osrt", "-of", outPrefix], {
        maxBuffer: 20 * 1024 * 1024,
      });
    } else {
      await execFileAsync(bin, [wavPath, "--language", language, "--output_format", "srt", "--output_dir", tmpDir], {
        maxBuffer: 20 * 1024 * 1024,
      });
    }
    const producedSrt = fs.existsSync(`${outPrefix}.srt`) ? `${outPrefix}.srt` : path.join(tmpDir, "audio.srt");
    if (!fs.existsSync(producedSrt)) {
      throw new Error("Whisper finished without creating an .srt file.");
    }
    const cues = parseSrtFile(producedSrt);
    const finalSrt = outputSrtPath
      ? path.resolve(outputSrtPath)
      : path.join(path.dirname(absVideo), `${path.basename(absVideo, path.extname(absVideo))}.srt`);
    writeSrtFile(cues, finalSrt);
    return { srtPath: finalSrt, cues };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\n/g, "<br/>");
}

function getHeadlessChromeArgs() {
  const args = ["--disable-gpu"];
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    args.push("--no-sandbox");
  }
  return args;
}

function sanitizeCssColor(val, fallback) {
  const s = String(val || "").trim();
  if (/^(#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|[a-zA-Z]{3,20})$/.test(s)) {
    return s;
  }
  return fallback;
}

/**
 * Render crisp CJK-safe transparent PNG subtitle overlays via local headless Chrome (bypasses missing libass/libfreetype in Homebrew ffmpeg).
 */
async function renderSubtitleOverlayPngs(cues, { width, height, aspectRatio, outDir, style = {} }) {
  const cfg = loadAccountsConfig();
  const isVertical = height > width || aspectRatio === "9:16" || aspectRatio === "3:4";
  const fontSize = Math.max(20, Math.min(120, Math.round(Number(style.fontSize) || (isVertical ? 60 : 62))));
  // Keep vertical captions well above Douyin / Xiaohongshu / Reels bottom UI controls; widescreen sits cleanly in cinema lower safe zone
  const bottomMarginPx = Math.max(
    10,
    Math.min(Math.round(height * 0.6), Math.round(Number(style.bottomMarginPx ?? (isVertical ? height * 0.19 : height * 0.062))))
  );
  const maxBoxWidthPx = Math.round(width * (isVertical ? 0.88 : 0.84));
  const textColor = sanitizeCssColor(style.textColor, "#FFFFFF");
  const strokeColor = sanitizeCssColor(style.strokeColor, "rgba(18, 12, 8, 0.92)");
  const bgColor = sanitizeCssColor(style.bgColor, "transparent");
  const hasBgBox = bgColor !== "transparent" && bgColor !== "none";

  const browser = await chromium.launch({
    channel: cfg.chrome_channel || "chrome",
    headless: true,
    args: getHeadlessChromeArgs(),
  });

  const pngPaths = [];
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    for (let i = 0; i < cues.length; i += 1) {
      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
    font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", "Helvetica Neue", Arial, sans-serif;
  }
  .stage {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding-bottom: ${bottomMarginPx}px;
  }
  .caption {
    max-width: ${maxBoxWidthPx}px;
    padding: ${hasBgBox ? "12px 24px" : "4px 12px"};
    border-radius: ${hasBgBox ? "14px" : "0px"};
    background: ${bgColor};
    color: ${textColor};
    font-size: ${fontSize}px;
    font-weight: 800;
    line-height: 1.32;
    text-align: center;
    letter-spacing: 2px;
    -webkit-text-stroke: ${isVertical ? "5px" : "5.5px"} ${strokeColor};
    paint-order: stroke fill;
    text-shadow: 0 4px 14px rgba(0, 0, 0, 0.88), 0 1px 4px rgba(0, 0, 0, 0.96);
    word-break: break-word;
  }
</style>
</head>
<body>
  <div class="stage"><div class="caption">${escapeHtml(cues[i].text)}</div></div>
</body>
</html>`;
      await page.setContent(html, { waitUntil: "load" });
      const pngPath = path.join(outDir, `sub_${String(i).padStart(4, "0")}.png`);
      await page.screenshot({ path: pngPath, omitBackground: true });
      pngPaths.push(pngPath);
    }
    return pngPaths;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Render a crisp CJK-safe transparent top title/subtitle banner PNG for vertical spinoff videos
 * (placed safely above the centered 16:9 frame and below top phone status bars).
 */
export async function renderTitleBannerOverlayPng({
  width = 1080,
  height = 1920,
  title = "",
  subtitle = "",
  topMarginPx = 230,
  outPath,
}) {
  const cleanTitle = String(title || "").trim();
  const cleanSubtitle = String(subtitle || "").trim();
  if (!cleanTitle && !cleanSubtitle) return null;

  const cfg = loadAccountsConfig();
  const targetOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const browser = await chromium.launch({
    channel: cfg.chrome_channel || "chrome",
    headless: true,
    args: getHeadlessChromeArgs(),
  });
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const safeTop = Math.max(80, Math.min(Math.round(height * 0.35), Math.round(Number(topMarginPx) || 230)));
    const titleLen = cleanTitle.length;
    const titleFontSize = titleLen > 16 ? 44 : titleLen > 10 ? 54 : 68;
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
    font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", "Helvetica Neue", Arial, sans-serif;
  }
  .stage {
    width: 100%;
    max-height: 556px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: ${safeTop}px;
    padding-left: 64px;
    padding-right: 64px;
    text-align: center;
  }
  .title {
    font-size: ${titleFontSize}px;
    font-weight: 800;
    line-height: 1.25;
    letter-spacing: 3px;
    color: #F7E3B5;
    -webkit-text-stroke: 2.5px rgba(0, 0, 0, 0.85);
    paint-order: stroke fill;
    text-shadow: 0 6px 22px rgba(0, 0, 0, 0.92);
    word-break: break-word;
  }
  .subtitle {
    margin-top: 18px;
    padding: 8px 26px;
    border-radius: 999px;
    background: rgba(0, 0, 0, 0.5);
    border: 1px solid rgba(247, 227, 181, 0.45);
    font-size: 36px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: 2px;
    color: #FFFFFF;
    text-shadow: 0 2px 8px rgba(0, 0, 0, 0.9);
  }
</style>
</head>
<body>
  <div class="stage">
    ${cleanTitle ? `<div class="title">${escapeHtml(cleanTitle)}</div>` : ""}
    ${cleanSubtitle ? `<div class="subtitle">${escapeHtml(cleanSubtitle)}</div>` : ""}
  </div>
</body>
</html>`;
    await page.setContent(html, { waitUntil: "load" });
    await page.screenshot({ path: targetOut, omitBackground: true });
    return targetOut;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Burn styled subtitles onto an MP4 using FFmpeg native overlay filter (works without libass/drawtext).
 */
export async function burnSubtitlesToVideo({
  videoPath,
  cues,
  outputPath,
  aspectRatio,
  style = {},
  crf = 18,
  saveSrtPath,
}) {
  const info = await probeVideoInfo(videoPath);
  if (!info.video) {
    throw new Error(`No video stream found in ${info.path}`);
  }
  const validCues = (cues || []).filter((c) => c && c.text && Number(c.end) > Number(c.start));
  if (validCues.length === 0) {
    throw new Error("No valid subtitle cues provided (each cue needs start < end and non-empty text).");
  }

  const width = info.video.width || RESOLUTION_MAP[aspectRatio || "9:16"].width;
  const height = info.video.height || RESOLUTION_MAP[aspectRatio || "9:16"].height;
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(info.path), `${path.basename(info.path, path.extname(info.path))}_subtitled.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const srtOut = saveSrtPath
    ? path.resolve(saveSrtPath)
    : path.join(path.dirname(targetOut), `${path.basename(targetOut, path.extname(targetOut))}.srt`);
  writeSrtFile(validCues, srtOut);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-subs-"));
  try {
    const pngPaths = await renderSubtitleOverlayPngs(validCues, {
      width,
      height,
      aspectRatio: aspectRatio || (height > width ? "9:16" : "16:9"),
      outDir: tmpDir,
      style,
    });

    // Apply in chunks of 25 overlays per FFmpeg pass to stay fast and avoid huge filter graphs
    const CHUNK_SIZE = 25;
    let currentInput = info.path;
    for (let offset = 0; offset < validCues.length; offset += CHUNK_SIZE) {
      const sliceCues = validCues.slice(offset, offset + CHUNK_SIZE);
      const slicePngs = pngPaths.slice(offset, offset + CHUNK_SIZE);
      const isLast = offset + CHUNK_SIZE >= validCues.length;
      const passOut = isLast ? targetOut : path.join(tmpDir, `pass_${offset}.mp4`);

      const args = ["-y", "-i", currentInput];
      for (const png of slicePngs) {
        args.push("-i", png);
      }

      const filters = [];
      let prevLabel = "[0:v]";
      for (let j = 0; j < sliceCues.length; j += 1) {
        const inputIdx = j + 1;
        const outLabel = j === sliceCues.length - 1 ? "[vout]" : `[v${j}]`;
        const start = Number(sliceCues[j].start).toFixed(3);
        const end = Number(sliceCues[j].end).toFixed(3);
        filters.push(`${prevLabel}[${inputIdx}:v]overlay=0:0:enable='between(t,${start},${end})'${outLabel}`);
        prevLabel = outLabel;
      }

      args.push(
        "-filter_complex", filters.join(";"),
        "-map", "[vout]",
        "-map", "0:a?",
        "-c:v", "libx264",
        "-preset", isLast ? "medium" : "ultrafast",
        "-crf", isLast ? String(crf) : "10",
        "-pix_fmt", "yuv420p",
        "-colorspace", "bt709",
        "-color_trc", "bt709",
        "-color_primaries", "bt709",
        "-c:a", "copy",
        "-movflags", "+faststart",
        passOut
      );
      await runFfmpeg(args);
      currentInput = passOut;
    }

    const finalInfo = await probeVideoInfo(targetOut);
    return {
      outputPath: targetOut,
      srtPath: srtOut,
      cueCount: validCues.length,
      resolution: `${finalInfo.video.width}x${finalInfo.video.height}`,
      durationSec: finalInfo.durationSec,
      bytes: finalInfo.bytes,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Zero-token local technical health check using FFmpeg:
 * checks duration, audio stream presence, black frames, volume levels, and silence/active speech regions.
 */
export async function inspectClipTechnicalHealth(videoPath) {
  const info = await probeVideoInfo(videoPath);
  const issues = [];
  if (!info.video) issues.push("missing_video_stream");
  if (!info.audio) issues.push("missing_audio_stream");
  if (info.durationSec < 2.0) issues.push(`clip_too_short_${info.durationSec}s`);

  let meanVolumeDb = null;
  let maxVolumeDb = null;
  const blackIntervals = [];
  const silenceIntervals = [];

  try {
    const args = ["-i", info.path];
    if (info.video) args.push("-vf", "blackdetect=d=0.35:pix_th=0.08");
    if (info.audio) args.push("-af", "volumedetect,silencedetect=noise=-32dB:d=0.45");
    args.push("-f", "null", "-");
    const { stderr } = await runFfmpeg(args);

    const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
    const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
    if (meanMatch) meanVolumeDb = Number(meanMatch[1]);
    if (maxMatch) maxVolumeDb = Number(maxMatch[1]);

    const blackRe = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
    let bm;
    while ((bm = blackRe.exec(stderr)) !== null) {
      blackIntervals.push({ start: Number(bm[1]), end: Number(bm[2]), duration: Number(bm[3]) });
    }

    const silStarts = [];
    for (const line of stderr.split("\n")) {
      const sm = line.match(/silence_start:\s*([\d.]+)/);
      if (sm) silStarts.push(Number(sm[1]));
      const em = line.match(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/);
      if (em) {
        const start = silStarts.length > 0 ? silStarts.shift() : Math.max(0, Number(em[1]) - Number(em[2]));
        silenceIntervals.push({ start: Number(start.toFixed(2)), end: Number(Number(em[1]).toFixed(2)), duration: Number(Number(em[2]).toFixed(2)) });
      }
    }
    // Close trailing silence extending to EOF (FFmpeg emits silence_start without silence_end at EOF)
    while (silStarts.length > 0 && info.durationSec > 0) {
      const start = silStarts.shift();
      if (info.durationSec > start + 0.05) {
        silenceIntervals.push({
          start: Number(start.toFixed(2)),
          end: Number(info.durationSec.toFixed(2)),
          duration: Number((info.durationSec - start).toFixed(2)),
        });
      }
    }
  } catch (err) {
    issues.push(`ffmpeg_probe_warning:${err.message.slice(0, 120)}`);
  }

  if (blackIntervals.some((b) => b.duration >= 0.8)) {
    issues.push("long_black_frame_detected");
  }
  if (meanVolumeDb !== null && meanVolumeDb < -52) {
    issues.push("near_silent_audio");
  }

  return {
    ...info,
    meanVolumeDb,
    maxVolumeDb,
    blackIntervals,
    silenceIntervals,
    healthy: issues.length === 0,
    issues,
  };
}

/**
 * Estimate speech window [startSec, endSec] locally at zero LLM token cost by combining
 * prompt beat markers with FFmpeg silence/active-audio detection.
 */
export async function estimateDialogueWindowLocally(videoPath, { prompt = "", dialogue = "" } = {}) {
  const health = await inspectClipTechnicalHealth(videoPath);
  const duration = Math.max(0.5, health.durationSec);
  const promptWin = inferDialogueWindowFromPrompt(prompt, dialogue, duration);
  if (promptWin) {
    return { ...promptWin, source: "prompt_beat_window", health };
  }

  // Fallback: compute non-silent audio segments and select a plausible speech span (never squeeze full dialogue into a tiny tail blip)
  const dialogueChars = String(dialogue || "").replace(/\s+/g, "").length;
  const minSpeechWindowSec = Math.min(duration * 0.72, Math.max(1.6, dialogueChars * 0.15));
  const sils = [...health.silenceIntervals].sort((a, b) => a.start - b.start);
  const activeBlocks = [];
  let cursor = 0;
  for (const s of sils) {
    if (s.start - cursor >= 0.5) {
      activeBlocks.push({ start: cursor, end: s.start });
    }
    cursor = Math.max(cursor, s.end);
  }
  if (duration - cursor >= 0.5) {
    activeBlocks.push({ start: cursor, end: duration - 0.05 });
  }
  if (activeBlocks.length > 0 && activeBlocks.length <= 4) {
    // Prefer the longest active block that can plausibly hold the dialogue; otherwise span from first to last active block
    const sortedByLen = [...activeBlocks].sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const longest = sortedByLen[0];
    const spanStart = activeBlocks[0].start;
    const spanEnd = activeBlocks[activeBlocks.length - 1].end;
    const chosen =
      longest.end - longest.start >= minSpeechWindowSec
        ? longest
        : spanEnd - spanStart >= minSpeechWindowSec
          ? { start: spanStart, end: spanEnd }
          : null;
    if (chosen && chosen.end - chosen.start < duration * 0.88) {
      return {
        start: Number(chosen.start.toFixed(2)),
        end: Number(chosen.end.toFixed(2)),
        source: "ffmpeg_active_audio",
        health,
      };
    }
  }
  return {
    start: Number(Math.min(0.25, duration * 0.08).toFixed(2)),
    end: Number(Math.max(0.6, duration - 0.2).toFixed(2)),
    source: "full_clip_fallback",
    health,
  };
}

/**
 * Extract a short focused sub-clip (e.g. 3-5 seconds) for surgical visual inspection
 * so the director only inspects suspicious seconds instead of burning multimodal tokens on full videos.
 */
export async function extractVideoSlice(videoPath, { startSec = 0, durationSec = 4, outputPath } = {}) {
  const info = await probeVideoInfo(videoPath);
  const safeStart = Math.max(0, Math.min(Math.max(0, info.durationSec - 0.5), Number(startSec) || 0));
  const safeDur = Math.max(0.5, Math.min(15, Number(durationSec) || 4));
  const outPath = outputPath
    ? path.resolve(outputPath)
    : path.join(
        path.dirname(info.path),
        `${sanitizeFileSegment(path.basename(info.path, path.extname(info.path)))}_slice_${Math.round(safeStart)}s_${Math.round(safeDur)}s.mp4`
      );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  await runFfmpeg([
    "-y",
    "-ss", safeStart.toFixed(2),
    "-t", safeDur.toFixed(2),
    "-i", info.path,
    "-c:v", "libx264",
    "-preset", "fast",
    "-crf", "23",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    outPath,
  ]);
  const sliced = await probeVideoInfo(outPath);
  return {
    sourcePath: info.path,
    slicePath: outPath,
    startSec: safeStart,
    durationSec: sliced.durationSec,
    bytes: sliced.bytes,
  };
}

/**
 * Build ONE compact overview contact sheet for an entire episode (1 row per shot x framesPerClip columns)
 * so the director inspects an entire 5-8 shot episode in a single low-resolution image read.
 */
export async function buildEpisodeOverviewSheet(
  clipEntries,
  outputImagePath,
  { framesPerClip = 3, tileWidth = 260 } = {}
) {
  const safeFramesPerClip = Math.max(1, Math.min(8, Math.round(Number(framesPerClip) || 3)));
  const safeTileWidthInput = Math.max(120, Math.min(720, Math.round(Number(tileWidth) || 260)));
  const valid = (clipEntries || []).filter((c) => c && c.path && fs.existsSync(c.path));
  if (valid.length === 0) {
    throw new Error("No valid clips supplied for episode overview sheet.");
  }
  const outPath = path.resolve(outputImagePath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-ep-qc-"));
  try {
    // Lock uniform tile dimensions from the first valid clip so mixed-resolution clips never break ffmpeg's tile filter
    const firstInfo = await probeVideoInfo(valid[0].path);
    const srcW = firstInfo.video?.width || 720;
    const srcH = firstInfo.video?.height || 1280;
    const targetTileW = Math.max(120, Math.round(safeTileWidthInput / 2) * 2);
    const targetTileH = Math.max(120, Math.round(((targetTileW * srcH) / srcW) / 2) * 2);
    const uniformVf = `scale=${targetTileW}:${targetTileH}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${targetTileW}:${targetTileH}:(ow-iw)/2:(oh-ih)/2:color=0x111111`;

    let idx = 0;
    const rowOrder = [];
    for (const item of valid) {
      const info = await probeVideoInfo(item.path).catch(() => null);
      if (!info) continue;
      const dur = Math.max(0.4, info.durationSec);
      rowOrder.push({ shot_id: item.shot_id || path.basename(item.path), durationSec: dur });
      for (let j = 0; j < safeFramesPerClip; j += 1) {
        // Sample at ~12%, ~51%, ~90% of each clip (start action, mid beat, end pose/dialogue)
        const ratio = safeFramesPerClip === 1 ? 0.5 : 0.12 + (j / (safeFramesPerClip - 1)) * 0.78;
        const ts = Math.max(0, Math.min(dur - 0.1, dur * ratio));
        const framePath = path.join(tmpDir, `tile_${String(idx).padStart(4, "0")}.png`);
        await runFfmpeg([
          "-y",
          "-ss", ts.toFixed(3),
          "-i", info.path,
          "-frames:v", "1",
          "-vf", uniformVf,
          framePath,
        ]).catch(async () => {
          await runFfmpeg([
            "-y",
            "-i", info.path,
            "-frames:v", "1",
            "-vf", uniformVf,
            framePath,
          ]).catch(async () => {
            // Synthesize dark placeholder tile so a corrupt frame never breaks %04d sequence continuity
            await runFfmpeg([
              "-y",
              "-f", "lavfi",
              "-i", `color=c=0x111111:s=${targetTileW}x${targetTileH}:d=0.1`,
              "-frames:v", "1",
              framePath,
            ]).catch(() => {});
          });
        });
        if (fs.existsSync(framePath) && fs.statSync(framePath).size > 0) {
          idx += 1;
        }
      }
    }

    if (idx === 0 || rowOrder.length === 0) {
      throw new Error("Could not extract any overview frames from supplied clips.");
    }

    await runFfmpeg([
      "-y",
      "-i", path.join(tmpDir, "tile_%04d.png"),
      "-vf", `tile=${safeFramesPerClip}x${rowOrder.length}:padding=6:margin=6:color=0x111111`,
      "-frames:v", "1",
      outPath,
    ]);

    return {
      overviewSheetPath: outPath,
      rows: rowOrder.length,
      cols: safeFramesPerClip,
      shotOrder: rowOrder,
      bytes: fs.statSync(outPath).size,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
