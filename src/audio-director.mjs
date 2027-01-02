import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expandHome, resolveBinary, sanitizeFileSegment, writeJsonAtomic } from "./config.mjs";
import { ensureEpisodeDirs, readCharacterBible, readShotManifest, upsertShots } from "./project.mjs";
import { parseSrtFile } from "./subtitle-engine.mjs";
import { generateVoiceover, remuxAudioToVideo } from "./voiceover.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");
const FFPROBE_BIN = resolveBinary("ffprobe");

const ALLOWED_BGM_EXTS = new Set([".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac"]);

export const DEFAULT_BGM_MOODS = [
  "nostalgic_warm_piano",
  "cny_festive_strings",
  "epic_anime_battle",
  "suspense_indie_ambient",
  "comedy_light_pluck",
];

export function getBgmRoot() {
  return expandHome(process.env.MUSE_STUDIO_BGM_ROOT || "~/.muse-studio/bgm");
}

export function getBgmCatalogPath() {
  return path.join(getBgmRoot(), "catalog.json");
}

export function ensureBgmCatalog() {
  const root = getBgmRoot();
  fs.mkdirSync(root, { recursive: true });
  const catalogPath = getBgmCatalogPath();
  if (!fs.existsSync(catalogPath)) {
    const initial = {
      schema_version: 1,
      updated_at: new Date().toISOString(),
      moods: DEFAULT_BGM_MOODS,
      tracks: [],
    };
    writeJsonAtomic(catalogPath, initial);
  }
  return JSON.parse(fs.readFileSync(catalogPath, "utf8"));
}

async function probeAudioDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE_BIN, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    const dur = Number(stdout.trim());
    return Number.isFinite(dur) && dur > 0 ? Number(dur.toFixed(2)) : null;
  } catch {
    return null;
  }
}

export function listBgmTracks({ mood = null, onlyExisting = false } = {}) {
  const catalog = ensureBgmCatalog();
  const q = mood ? String(mood).trim().toLowerCase() : null;
  const tracks = (catalog.tracks || [])
    .map((t) => {
      const absPath = t.path ? expandHome(t.path) : null;
      return {
        ...t,
        resolved_path: absPath,
        exists: Boolean(absPath && fs.existsSync(absPath)),
      };
    })
    .filter((t) => {
      if (onlyExisting && !t.exists) return false;
      if (!q) return true;
      const hay = [t.id, t.mood, ...(t.tags || []), t.title].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });
  return {
    bgmRoot: getBgmRoot(),
    catalogPath: getBgmCatalogPath(),
    supportedMoods: catalog.moods || DEFAULT_BGM_MOODS,
    count: tracks.length,
    tracks,
  };
}

export async function registerBgmTrack({
  id,
  filePath,
  mood,
  title = "",
  tags = [],
  bpm = null,
  climaxSec = null,
  defaultVolume = 0.18,
  copyIntoLibrary = true,
}) {
  const absSrc = expandHome(filePath);
  if (!absSrc || !fs.existsSync(absSrc)) {
    throw new Error(`BGM source audio file not found: ${filePath}`);
  }
  const catalog = ensureBgmCatalog();
  const safeId = sanitizeFileSegment(id || path.basename(absSrc, path.extname(absSrc)), "bgm");
  const rawExt = path.extname(absSrc).toLowerCase();
  if (!ALLOWED_BGM_EXTS.has(rawExt)) {
    throw new Error(`Unsupported BGM audio extension "${rawExt || "(none)"}". Allowed: ${Array.from(ALLOWED_BGM_EXTS).join(", ")}`);
  }
  const ext = rawExt;
  let storedPath = absSrc;

  if (copyIntoLibrary) {
    const dest = path.join(getBgmRoot(), `${safeId}${ext}`);
    if (path.resolve(absSrc) !== path.resolve(dest)) {
      fs.copyFileSync(absSrc, dest);
    }
    storedPath = dest;
  }

  const durationSec = await probeAudioDurationSec(storedPath);
  const cleanMood = String(mood || "nostalgic_warm_piano").trim().toLowerCase();
  const parseOptNum = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const entry = {
    id: safeId,
    title: title || safeId,
    mood: cleanMood,
    tags: Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [],
    path: storedPath,
    duration_sec: durationSec,
    bpm: parseOptNum(bpm),
    climax_sec: parseOptNum(climaxSec),
    default_volume: Math.max(0.02, Math.min(1.0, Number(defaultVolume) || 0.18)),
    updated_at: new Date().toISOString(),
  };

  const tracks = Array.isArray(catalog.tracks) ? catalog.tracks : [];
  const idx = tracks.findIndex((t) => t.id === safeId);
  if (idx >= 0) {
    tracks[idx] = entry;
  } else {
    tracks.push(entry);
  }
  catalog.tracks = tracks;
  if (!Array.isArray(catalog.moods)) catalog.moods = [...DEFAULT_BGM_MOODS];
  if (!catalog.moods.includes(cleanMood)) catalog.moods.push(cleanMood);
  catalog.updated_at = new Date().toISOString();
  writeJsonAtomic(getBgmCatalogPath(), catalog);

  return {
    catalogPath: getBgmCatalogPath(),
    track: entry,
    totalTracks: tracks.length,
  };
}

/**
 * Resolve explicit `bgmPath` or look up an existing track matching `bgmMood` from ~/.muse-studio/bgm/catalog.json.
 */
export function resolveBgmForMood({ bgmPath = null, bgmMood = null } = {}) {
  if (bgmPath) {
    const abs = expandHome(bgmPath);
    if (!fs.existsSync(abs)) {
      throw new Error(`BGM audio file not found: ${abs}`);
    }
    return { path: abs, source: "explicit_path", track: null };
  }
  if (!bgmMood) {
    return { path: null, source: "none", track: null };
  }
  const listed = listBgmTracks({ mood: bgmMood, onlyExisting: true });
  if (listed.tracks.length === 0) {
    // Also allow dropping a raw file directly in ~/.muse-studio/bgm/<mood>.(mp3|wav|m4a)
    const cleanMood = sanitizeFileSegment(String(bgmMood).toLowerCase(), "bgm");
    for (const ext of [".mp3", ".wav", ".m4a", ".flac"]) {
      const direct = path.join(getBgmRoot(), `${cleanMood}${ext}`);
      if (fs.existsSync(direct)) {
        return { path: direct, source: "mood_filename", track: { id: cleanMood, mood: cleanMood, path: direct } };
      }
    }
    return {
      path: null,
      source: "mood_not_found",
      track: null,
      warning: `No BGM track registered for mood "${bgmMood}" in ${getBgmCatalogPath()}. Register one via studio_list_bgm(action="register", ...) or drop ${cleanMood}.mp3 into ${getBgmRoot()}.`,
    };
  }
  const picked = listed.tracks[0];
  return {
    path: picked.resolved_path,
    source: "bgm_catalog",
    track: picked,
  };
}

/**
 * Dub or re-voice a single shot using VoxCPM2 + optional character-bible voice_profile,
 * align the speech at `startSec` inside the shot while keeping attenuated ambient audio,
 * and write both `edited_clip_path` and exact synced `dialogue_cues` back into shot-manifest.json.
 */
export async function dubShotDialogue({
  project,
  episode = 1,
  shotId,
  characterId = null,
  text = null,
  control = null,
  referenceAudio = null,
  promptAudio = null,
  promptText = null,
  startSec = 0,
  mixOriginalAudio = true,
  originalAudioVolume = 0.22,
  backend = "local",
  device = "auto",
  gpu = "T4",
  seed = null,
  updateManifest = true,
}) {
  const epPaths = ensureEpisodeDirs(project, episode);
  const manifest = readShotManifest(epPaths.projectDir, epPaths.episodeNumber);
  const shot = manifest.shots.find((s) => s.shot_id === shotId);
  if (!shot) {
    throw new Error(`Shot "${shotId}" not found in ${epPaths.manifestPath}`);
  }
  const safeShot = sanitizeFileSegment(shotId, "shot");
  const dubAudioPath = path.join(epPaths.editsDir, `${safeShot}_dub.wav`);
  const dubVideoPath = path.join(epPaths.editsDir, `${safeShot}_dubbed.mp4`);

  // Avoid reusing our own previous dubbed clip as sourceVideo (which would cause in-place read/write truncation and double-voice mixing)
  const preferredEdited =
    shot.edited_clip_path &&
    path.resolve(shot.edited_clip_path) !== path.resolve(dubVideoPath) &&
    fs.existsSync(shot.edited_clip_path)
      ? shot.edited_clip_path
      : null;
  const sourceVideo =
    preferredEdited ||
    (shot.clip_path && fs.existsSync(shot.clip_path) ? shot.clip_path : null) ||
    (shot.edited_clip_path && fs.existsSync(shot.edited_clip_path) ? shot.edited_clip_path : null);
  if (!sourceVideo) {
    throw new Error(`Source video clip for "${shotId}" does not exist on disk.`);
  }

  // Pull voice_profile defaults from character-bible.json when characterId is supplied
  let charVoice = null;
  if (characterId) {
    try {
      const bible = readCharacterBible(epPaths.projectDir);
      const ch = (bible.characters || []).find((c) => c.id === characterId);
      if (ch?.voice_profile) {
        charVoice = ch.voice_profile;
      }
    } catch {
      // ignore missing bible
    }
  }

  const finalText = String(text ?? shot.dialogue ?? "").trim();
  if (!finalText) {
    throw new Error(`No dialogue text supplied or found on shot "${shotId}".`);
  }

  const resolvedRef = referenceAudio
    ? expandHome(referenceAudio)
    : charVoice?.reference_audio
      ? expandHome(charVoice.reference_audio)
      : null;
  const resolvedPromptAudio = promptAudio
    ? expandHome(promptAudio)
    : charVoice?.prompt_audio
      ? expandHome(charVoice.prompt_audio)
      : null;
  const resolvedPromptText = promptText ?? charVoice?.prompt_text ?? "";
  const resolvedControl =
    control !== null && control !== undefined && String(control).trim() !== ""
      ? String(control).trim()
      : charVoice?.default_control || "";

  const vo = await generateVoiceover({
    text: finalText,
    outputPath: dubAudioPath,
    control: resolvedControl,
    referenceAudio: resolvedRef,
    promptAudio: resolvedPromptAudio,
    promptText: resolvedPromptText,
    seed,
    timestamps: true,
    timestampLevel: "word",
    timestampLanguage: "zh",
    backend,
    device,
    gpu,
  });

  const safeStartSec = Math.max(0, Number(startSec) || 0);
  const voWavPath = vo.wavPath || vo.outputPath;
  if (!voWavPath || !fs.existsSync(voWavPath)) {
    throw new Error(`VoxCPM2 did not produce a valid WAV file for "${shotId}".`);
  }
  let audioForRemux = voWavPath;
  const tmpDir = safeStartSec > 0 ? fs.mkdtempSync(path.join(os.tmpdir(), "muse-dub-")) : null;

  try {
    if (safeStartSec > 0 && tmpDir) {
      const delayMs = Math.round(safeStartSec * 1000);
      const delayedWav = path.join(tmpDir, `${safeShot}_delayed.wav`);
      await execFileAsync(FFMPEG_BIN, [
        "-y",
        "-i", voWavPath,
        "-af", `adelay=${delayMs}:all=1`,
        "-ar", "48000",
        delayedWav,
      ]);
      audioForRemux = delayedWav;
    }

    const remuxed = await remuxAudioToVideo({
      videoPath: sourceVideo,
      audioPath: audioForRemux,
      outputPath: dubVideoPath,
      mixOriginal: mixOriginalAudio,
      originalVolume: originalAudioVolume,
    });

    // Derive clip-relative dialogue_cues directly from VoxCPM2 timestamps (shifted by safeStartSec)
    let syncedCues = [];
    if (vo.srtPath && fs.existsSync(vo.srtPath)) {
      const parsed = parseSrtFile(vo.srtPath);
      syncedCues = parsed.map((c) => ({
        start: Number((c.start + safeStartSec).toFixed(3)),
        end: Number((c.end + safeStartSec).toFixed(3)),
        text: c.text,
      }));
    } else if (vo.durationSec > 0) {
      syncedCues = [
        {
          start: Number(safeStartSec.toFixed(3)),
          end: Number((safeStartSec + vo.durationSec).toFixed(3)),
          text: finalText,
        },
      ];
    }

    if (updateManifest) {
      await upsertShots(epPaths.projectDir, {
        episode: epPaths.episodeNumber,
        shots: [
          {
            shot_id: shotId,
            dialogue: finalText,
            edited_clip_path: remuxed.outputPath,
            dialogue_cues: syncedCues.length > 0 ? syncedCues : undefined,
            dialogue_start_sec: syncedCues[0]?.start ?? safeStartSec,
            dialogue_end_sec: syncedCues[syncedCues.length - 1]?.end ?? Number((safeStartSec + (vo.durationSec || 2)).toFixed(3)),
            qc_notes: `Dubbed via VoxCPM2 (${vo.mode}, start=${safeStartSec}s, cues=${syncedCues.length})`,
          },
        ],
      });
    }

    return {
      shotId,
      characterId,
      sourceVideo,
      dubbedVideoPath: remuxed.outputPath,
      voiceoverWavPath: voWavPath,
      srtPath: vo.srtPath || null,
      voiceMode: vo.mode,
      startSec: safeStartSec,
      syncedCues,
      manifestUpdated: updateManifest,
    };
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
