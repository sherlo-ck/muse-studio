import fs from "node:fs";
import path from "node:path";
import { loadAccountsConfig, writeJsonAtomic } from "./config.mjs";

const fileMutationQueues = new Map();

/**
 * Serialize read-modify-write mutations per JSON file so parallel slots never clobber each other.
 */
function withFileLock(filePath, fn) {
  const key = path.resolve(filePath);
  const prev = fileMutationQueues.get(key) || Promise.resolve();
  const next = prev.then(
    () => fn(),
    () => fn()
  );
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
  if (path.isAbsolute(projectNameOrPath)) {
    return path.resolve(projectNameOrPath);
  }
  const { projectsRoot } = loadAccountsConfig();
  return path.join(projectsRoot, sanitizeProjectSlug(projectNameOrPath));
}

export function initProject({ name, title, aspectRatio = "9:16", targetFps = 30, synopsis = "" }) {
  const projectDir = resolveProjectDir(name);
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
      project_name: name,
      title: title || name,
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
      project_name: name,
      title: title || name,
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
      let mergedRefs = existing.reference_images || [];
      if (Array.isArray(character.reference_images)) {
        mergedRefs = replaceReferences
          ? [...new Set(character.reference_images)]
          : [...new Set([...mergedRefs, ...character.reference_images])];
      }
      const merged = {
        ...existing,
        ...character,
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

export function readShotManifest(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const manifestPath = path.join(projectDir, "shot-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`shot-manifest.json not found in ${projectDir}. Run studio_init_project first.`);
  }
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

export async function upsertShots(projectNameOrPath, { aspectRatio, targetFps, shots = [], finalOutput }) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const manifestPath = path.join(projectDir, "shot-manifest.json");

  return withFileLock(manifestPath, () => {
    const manifest = readShotManifest(projectDir);

    if (aspectRatio) manifest.aspect_ratio = aspectRatio;
    if (targetFps) manifest.target_fps = targetFps;

    for (const shot of shots) {
      if (!shot || !shot.shot_id) continue;
      const idx = manifest.shots.findIndex((s) => s.shot_id === shot.shot_id);
      // Strip undefined fields so partial updates never wipe existing properties
      const definedFields = Object.fromEntries(Object.entries(shot).filter(([, v]) => v !== undefined));
      const merged = {
        status: "pending",
        assigned_slot: "muse2",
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

    // Keep shots ordered by order_index (if set) then shot_id
    manifest.shots.sort((a, b) => {
      const ao = typeof a.order_index === "number" ? a.order_index : Number.MAX_SAFE_INTEGER;
      const bo = typeof b.order_index === "number" ? b.order_index : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return String(a.shot_id).localeCompare(String(b.shot_id));
    });

    if (finalOutput) {
      manifest.final_outputs.push({
        path: finalOutput,
        created_at: new Date().toISOString(),
      });
    }

    manifest.updated_at = new Date().toISOString();
    writeJsonAtomic(manifestPath, manifest);
    return { projectDir, manifestPath, manifest };
  });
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
      let summary = { name: e.name, path: dir, shots: 0 };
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
            updated_at: m.updated_at,
          };
        } catch {
          // ignore malformed file
        }
      }
      return summary;
    });
}
