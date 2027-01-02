import fs from "node:fs";
import path from "node:path";
import { assertNoControlCharsInPath, loadAccountsConfig, writeJsonAtomic } from "./config.mjs";

const fileMutationQueues = new Map();
const RESERVED_OBJ_KEYS = new Set(["__proto__", "prototype", "constructor", "toString", "valueOf"]);

function sanitizeStringMap(obj) {
  if (!obj || typeof obj !== "object") return undefined;
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RESERVED_OBJ_KEYS.has(k)) {
      clean[k] = String(v ?? "");
    }
  }
  return clean;
}

function stripUndefinedAndReserved(obj) {
  const clean = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && !RESERVED_OBJ_KEYS.has(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function acquireJsonFileLock(filePath, timeoutMs = 15000) {
  const lockPath = `${path.resolve(filePath)}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (cur?.token === token) fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (info?.pid && !isProcessAlive(Number(info.pid))) {
          const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(lockPath, stalePath);
            fs.unlinkSync(stalePath);
          } catch {
            // another process already reclaimed it
          }
          continue;
        }
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15000) {
            const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
            try {
              fs.renameSync(lockPath, stalePath);
              fs.unlinkSync(stalePath);
            } catch {
              // ignore
            }
            continue;
          }
        } catch {
          continue;
        }
      }
      await sleep(80);
    }
  }
  throw new Error(`Timed out waiting for JSON file lock: ${lockPath}`);
}

/**
 * Serialize read-modify-write mutations per JSON file across both in-process callers and sibling CLI/MCP processes.
 */
function withFileLock(filePath, fn) {
  const key = path.resolve(filePath);
  const prev = fileMutationQueues.get(key) || Promise.resolve();
  const run = async () => {
    const release = await acquireJsonFileLock(key);
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const next = prev.then(run, run);
  fileMutationQueues.set(key, next.catch(() => {}));
  return next;
}

function sanitizeProjectSlug(name) {
  const slug = String(name || "untitled")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `project-${Date.now()}`;
}

export function resolveProjectDir(projectNameOrPath) {
  if (!projectNameOrPath) {
    throw new Error("project is required");
  }
  assertNoControlCharsInPath(projectNameOrPath, "project path");
  if (path.isAbsolute(projectNameOrPath)) {
    return path.resolve(projectNameOrPath);
  }
  const { projectsRoot } = loadAccountsConfig();
  return path.join(projectsRoot, sanitizeProjectSlug(projectNameOrPath));
}

export function initProject({ name, title, aspectRatio = "9:16", targetFps = 24, synopsis = "" }) {
  const projectDir = resolveProjectDir(name);
  const cleanProjectName = path.isAbsolute(name) ? path.basename(projectDir) : String(name).trim();
  const dirs = [
    projectDir,
    path.join(projectDir, "assets", "characters"),
    path.join(projectDir, "assets", "frames"),
    path.join(projectDir, "assets", "clips"),
    path.join(projectDir, "assets", "edits"),
    path.join(projectDir, "assets", "final"),
    path.join(projectDir, "logs"),
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
  }

  const now = new Date().toISOString();
  const biblePath = path.join(projectDir, "character-bible.json");
  const manifestPath = path.join(projectDir, "shot-manifest.json");

  if (!fs.existsSync(biblePath)) {
    const bible = {
      schema_version: 1,
      project_name: cleanProjectName,
      title: title || cleanProjectName,
      synopsis,
      style_guardrails: "",
      characters: [],
      updated_at: now,
    };
    writeJsonAtomic(biblePath, bible);
  }

  if (!fs.existsSync(manifestPath)) {
    const manifest = {
      schema_version: 1,
      project_name: cleanProjectName,
      title: title || cleanProjectName,
      aspect_ratio: aspectRatio,
      target_fps: targetFps,
      shots: [],
      final_outputs: [],
      updated_at: now,
    };
    writeJsonAtomic(manifestPath, manifest);
  }

  return {
    projectDir,
    biblePath,
    manifestPath,
    bible: readCharacterBible(projectDir),
    manifest: readShotManifest(projectDir),
  };
}

export function readCharacterBible(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const biblePath = path.join(projectDir, "character-bible.json");
  if (!fs.existsSync(biblePath)) {
    throw new Error(`character-bible.json not found in ${projectDir}. Run studio_init_project first.`);
  }
  return JSON.parse(fs.readFileSync(biblePath, "utf8"));
}

export async function upsertCharacterBible(projectNameOrPath, { styleGuardrails, synopsis, character, replaceReferences = false }) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const biblePath = path.join(projectDir, "character-bible.json");

  return withFileLock(biblePath, () => {
    const bible = readCharacterBible(projectDir);

    if (typeof styleGuardrails === "string") bible.style_guardrails = styleGuardrails;
    if (typeof synopsis === "string") bible.synopsis = synopsis;

    if (character && character.id) {
      const idx = bible.characters.findIndex((c) => c.id === character.id);
      const existing = idx >= 0 ? bible.characters[idx] : {};
      const cleanChar = stripUndefinedAndReserved(character);
      let mergedRefs = existing.reference_images || [];
      if (Array.isArray(cleanChar.reference_images)) {
        mergedRefs = replaceReferences
          ? [...new Set(cleanChar.reference_images)]
          : [...new Set([...mergedRefs, ...cleanChar.reference_images])];
      }
      const mergedVoiceProfile =
        cleanChar.voice_profile && typeof cleanChar.voice_profile === "object"
          ? {
              ...(existing.voice_profile && typeof existing.voice_profile === "object" ? existing.voice_profile : {}),
              ...stripUndefinedAndReserved(cleanChar.voice_profile),
            }
          : existing.voice_profile;
      const merged = {
        ...existing,
        ...cleanChar,
        ...(mergedVoiceProfile !== undefined ? { voice_profile: mergedVoiceProfile } : {}),
        reference_images: mergedRefs,
        updated_at: new Date().toISOString(),
      };
      if (idx >= 0) {
        bible.characters[idx] = merged;
      } else {
        bible.characters.push(merged);
      }
    }

    bible.updated_at = new Date().toISOString();
    writeJsonAtomic(biblePath, bible);
    return { projectDir, biblePath, bible };
  });
}

export function normalizeEpisodeNumber(episode) {
  const n = Number(episode);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

export function formatEpisodeTag(episode = 1) {
  return `ep${String(normalizeEpisodeNumber(episode)).padStart(2, "0")}`;
}

export function resolveEpisodePaths(projectNameOrPath, episode = 1) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const epNum = normalizeEpisodeNumber(episode);
  const epTag = formatEpisodeTag(epNum);
  if (epNum === 1) {
    return {
      projectDir,
      episodeNumber: 1,
      episodeTag: epTag,
      manifestPath: path.join(projectDir, "shot-manifest.json"),
      clipsDir: path.join(projectDir, "assets", "clips"),
      framesDir: path.join(projectDir, "assets", "frames"),
      editsDir: path.join(projectDir, "assets", "edits"),
      finalDir: path.join(projectDir, "assets", "final"),
    };
  }
  const epAssetsBase = path.join(projectDir, "assets", epTag);
  return {
    projectDir,
    episodeNumber: epNum,
    episodeTag: epTag,
    manifestPath: path.join(projectDir, "episodes", epTag, "shot-manifest.json"),
    clipsDir: path.join(epAssetsBase, "clips"),
    framesDir: path.join(epAssetsBase, "frames"),
    editsDir: path.join(epAssetsBase, "edits"),
    finalDir: path.join(epAssetsBase, "final"),
  };
}

export function ensureEpisodeDirs(projectNameOrPath, episode = 1) {
  const paths = resolveEpisodePaths(projectNameOrPath, episode);
  for (const d of [
    path.dirname(paths.manifestPath),
    paths.clipsDir,
    paths.framesDir,
    paths.editsDir,
    paths.finalDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return paths;
}

export function readShotManifest(projectNameOrPath, episode = 1) {
  const paths = resolveEpisodePaths(projectNameOrPath, episode);
  if (!fs.existsSync(paths.manifestPath)) {
    if (paths.episodeNumber === 1) {
      throw new Error(`shot-manifest.json not found in ${paths.projectDir}. Run studio_init_project first.`);
    }
    const baseManifest = fs.existsSync(path.join(paths.projectDir, "shot-manifest.json"))
      ? JSON.parse(fs.readFileSync(path.join(paths.projectDir, "shot-manifest.json"), "utf8"))
      : {};
    return {
      schema_version: 1,
      project_name: baseManifest.project_name || path.basename(paths.projectDir),
      title: `${baseManifest.title || path.basename(paths.projectDir)} (${paths.episodeTag})`,
      episode_number: paths.episodeNumber,
      aspect_ratio: baseManifest.aspect_ratio || "9:16",
      target_fps: baseManifest.target_fps || 24,
      shots: [],
      final_outputs: [],
      updated_at: new Date().toISOString(),
    };
  }
  return JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
}

export async function upsertShots(projectNameOrPath, { episode = 1, title, aspectRatio, targetFps, shots = [], finalOutput }) {
  const paths = ensureEpisodeDirs(projectNameOrPath, episode);

  return withFileLock(paths.manifestPath, () => {
    const manifest = readShotManifest(paths.projectDir, paths.episodeNumber);
    manifest.episode_number = paths.episodeNumber;
    if (title) manifest.title = title;
    if (aspectRatio) manifest.aspect_ratio = aspectRatio;
    if (targetFps) manifest.target_fps = targetFps;

    for (const shot of shots) {
      if (!shot || !shot.shot_id) continue;
      const idx = manifest.shots.findIndex((s) => s.shot_id === shot.shot_id);
      const definedFields = Object.fromEntries(Object.entries(shot).filter(([, v]) => v !== undefined));
      const merged = {
        status: "pending",
        assigned_slot: "muse1",
        duration_sec: 12,
        ...(idx >= 0 ? manifest.shots[idx] : {}),
        ...definedFields,
        updated_at: new Date().toISOString(),
      };
      if (idx >= 0) {
        manifest.shots[idx] = merged;
      } else {
        manifest.shots.push(merged);
      }
    }

    manifest.shots.sort((a, b) => {
      const ao = typeof a.order_index === "number" ? a.order_index : Number.MAX_SAFE_INTEGER;
      const bo = typeof b.order_index === "number" ? b.order_index : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return String(a.shot_id).localeCompare(String(b.shot_id));
    });

    if (finalOutput) {
      manifest.final_outputs = manifest.final_outputs || [];
      manifest.final_outputs.push({
        path: finalOutput,
        created_at: new Date().toISOString(),
      });
    }

    manifest.updated_at = new Date().toISOString();
    writeJsonAtomic(paths.manifestPath, manifest);
    return {
      projectDir: paths.projectDir,
      episodeNumber: paths.episodeNumber,
      episodeTag: paths.episodeTag,
      manifestPath: paths.manifestPath,
      manifest,
    };
  });
}

export function getSeriesMemoryPath(projectNameOrPath) {
  return path.join(resolveProjectDir(projectNameOrPath), "series-memory.json");
}

export function readSeriesMemory(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const memPath = getSeriesMemoryPath(projectDir);
  if (fs.existsSync(memPath)) {
    return JSON.parse(fs.readFileSync(memPath, "utf8"));
  }
  const bible = fs.existsSync(path.join(projectDir, "character-bible.json"))
    ? readCharacterBible(projectDir)
    : {};
  return {
    schema_version: 1,
    project_name: bible.project_name || path.basename(projectDir),
    title: bible.title || path.basename(projectDir),
    style_guardrails: bible.style_guardrails || "",
    current_episode: 1,
    episodes: [],
    updated_at: new Date().toISOString(),
  };
}

export async function upsertSeriesEpisodeHandoff(projectNameOrPath, episodePatch) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const memPath = getSeriesMemoryPath(projectDir);
  return withFileLock(memPath, () => {
    const mem = readSeriesMemory(projectDir);
    const epNum = normalizeEpisodeNumber(episodePatch.episode_number || 1);
    const epTag = formatEpisodeTag(epNum);
    const epPaths = resolveEpisodePaths(projectDir, epNum);
    const cleanPatch = Object.fromEntries(Object.entries(episodePatch || {}).filter(([, v]) => v !== undefined));
    if (cleanPatch.character_states !== undefined) {
      cleanPatch.character_states = sanitizeStringMap(cleanPatch.character_states);
    }

    const idx = (mem.episodes || []).findIndex((e) => Number(e.episode_number) === epNum);
    const merged = {
      episode_number: epNum,
      episode_tag: epTag,
      manifest_path: epPaths.manifestPath,
      status: "in_progress",
      ...(idx >= 0 ? mem.episodes[idx] : {}),
      ...cleanPatch,
      episode_number: epNum,
      episode_tag: epTag,
      updated_at: new Date().toISOString(),
    };
    if (idx >= 0) {
      mem.episodes[idx] = merged;
    } else {
      mem.episodes.push(merged);
    }
    mem.episodes.sort((a, b) => Number(a.episode_number) - Number(b.episode_number));
    mem.current_episode = Math.max(Number(mem.current_episode || 1), epNum);
    mem.updated_at = new Date().toISOString();
    writeJsonAtomic(memPath, mem);
    return { projectDir, memoryPath: memPath, episode: merged, seriesMemory: mem };
  });
}

/**
 * Compact cross-session continuity packet so starting Episode N in a fresh chat costs minimal tokens
 * while inheriting character lock images, previous episode ending frame, cliffhanger, and character states.
 */
export function buildSeriesResumePacket(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const bible = readCharacterBible(projectDir);
  const series = readSeriesMemory(projectDir);
  const episodes = Array.isArray(series.episodes) ? series.episodes : [];
  const lastEp = episodes.length > 0 ? episodes[episodes.length - 1] : null;
  const nextEpisodeNumber = lastEp
    ? lastEp.status === "completed" || lastEp.status === "approved"
      ? Number(lastEp.episode_number) + 1
      : Number(lastEp.episode_number)
    : 1;

  return {
    projectDir,
    projectName: bible.project_name || path.basename(projectDir),
    title: bible.title || series.title,
    synopsis: bible.synopsis || "",
    style_guardrails: bible.style_guardrails || series.style_guardrails || "",
    characters: (bible.characters || []).map((c) => ({
      id: c.id,
      name: c.name,
      appearance: c.appearance,
      wardrobe: c.wardrobe,
      voice_style: c.voice_style,
      voice_profile: c.voice_profile || null,
      reference_images: (c.reference_images || []).filter((p) => fs.existsSync(p)),
    })),
    episodeHistory: episodes.map((e) => ({
      episode_number: e.episode_number,
      title: e.title,
      status: e.status,
      ending_summary: e.ending_summary || "",
      cliffhanger: e.cliffhanger || "",
      ending_frame_path: e.ending_frame_path && fs.existsSync(e.ending_frame_path) ? e.ending_frame_path : null,
      final_video_path: e.final_video_path && fs.existsSync(e.final_video_path) ? e.final_video_path : null,
      vertical_video_path: e.vertical_video_path && fs.existsSync(e.vertical_video_path) ? e.vertical_video_path : null,
      cover_path: e.cover_path && fs.existsSync(e.cover_path) ? e.cover_path : null,
    })),
    previousEpisodeHandoff: lastEp
      ? {
          episode_number: lastEp.episode_number,
          title: lastEp.title || formatEpisodeTag(lastEp.episode_number),
          ending_summary: lastEp.ending_summary || "",
          cliffhanger: lastEp.cliffhanger || "",
          character_states: lastEp.character_states || {},
          ending_frame_path: lastEp.ending_frame_path && fs.existsSync(lastEp.ending_frame_path) ? lastEp.ending_frame_path : null,
        }
      : null,
    nextEpisodeNumber,
    nextEpisodeTag: formatEpisodeTag(nextEpisodeNumber),
  };
}

export function listProjects() {
  const { projectsRoot } = loadAccountsConfig();
  if (!fs.existsSync(projectsRoot)) return [];
  const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = path.join(projectsRoot, e.name);
      const manifestPath = path.join(dir, "shot-manifest.json");
      const seriesPath = path.join(dir, "series-memory.json");
      let summary = { name: e.name, path: dir, shots: 0, episodes: 1 };
      if (fs.existsSync(manifestPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          summary = {
            name: m.project_name || e.name,
            title: m.title || e.name,
            path: dir,
            aspect_ratio: m.aspect_ratio,
            shots: Array.isArray(m.shots) ? m.shots.length : 0,
            completed_shots: Array.isArray(m.shots)
              ? m.shots.filter((s) => s.status === "done" || s.status === "approved").length
              : 0,
            episodes: 1,
            updated_at: m.updated_at,
          };
        } catch {
          // ignore malformed file
        }
      }
      if (fs.existsSync(seriesPath)) {
        try {
          const s = JSON.parse(fs.readFileSync(seriesPath, "utf8"));
          if (Array.isArray(s.episodes) && s.episodes.length > 0) {
            summary.episodes = s.episodes.length;
            summary.current_episode = s.current_episode || s.episodes[s.episodes.length - 1].episode_number;
          }
        } catch {
          // ignore
        }
      }
      return summary;
    });
}
