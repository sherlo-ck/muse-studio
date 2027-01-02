import fs from "node:fs";
import path from "node:path";
import { assertValidSlotId, loadAccountsConfig, sanitizeFileSegment, writeJsonAtomic } from "./config.mjs";
import { resolveProjectDir } from "./project.mjs";

const GLOBAL_MISTAKE_FILENAME = "muse-mistake-book.json";
const PROJECT_MISTAKE_FILENAME = "mistake-book.json";
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor", "toString", "valueOf"]);

function sanitizeRecordMap(obj) {
  const clean = Object.create(null);
  if (!obj || typeof obj !== "object") return {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RESERVED_KEYS.has(k)) clean[k] = v;
  }
  return { ...clean };
}

const KEYWORD_SYNONYMS = [
  ["lantern", "lamp", "candle", "flame", "fire", "blow", "灯笼", "烛", "火", "吹灯", "熄灯"],
  ["window", "paper", "hole", "peek", "窗", "窗纸", "破洞", "偷窥"],
  ["mask", "skin", "silk", "ceramic", "面具", "画皮", "人皮", "绢"],
  ["hand", "hands", "finger", "fingers", "hold", "brush", "grab", "手", "手指", "握", "拿", "毛笔"],
  ["dialogue", "speak", "speaking", "whisper", "murmur", "voice", "lip", "mouth", "台词", "说话", "低语", "配音", "口型"],
  ["rain", "water", "storm", "wet", "雨", "暴雨", "雨水"],
  ["robe", "dress", "wardrobe", "clothes", "hairpin", "hanfu", "衣", "汉服", "发簪", "服饰"],
];

export function getGlobalMistakeBookPath() {
  const cfg = loadAccountsConfig();
  return path.join(path.dirname(cfg.profilesRoot), GLOBAL_MISTAKE_FILENAME);
}

export function getProjectMistakeBookPath(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  return path.join(projectDir, PROJECT_MISTAKE_FILENAME);
}

function emptyBook(scope) {
  return {
    schema_version: 1,
    scope,
    entries: [],
    updated_at: new Date().toISOString(),
  };
}

function readBookFile(filePath, scope) {
  if (!fs.existsSync(filePath)) {
    return emptyBook(scope);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      schema_version: 1,
      scope: parsed.scope || scope,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      updated_at: parsed.updated_at || new Date().toISOString(),
    };
  } catch {
    return emptyBook(scope);
  }
}

function normalizeTags(tags = []) {
  const set = new Set();
  for (const t of tags) {
    const cleaned = String(t || "").trim().toLowerCase();
    if (cleaned) set.add(cleaned);
  }
  return Array.from(set);
}

/**
 * Record a visual/audio defect into the Muse mistake book (global or project-scoped).
 * Deduplicates by id or normalized muse_rule and increments occurrences when seen again.
 */
export function recordMistake({
  id,
  scope = "global",
  project = null,
  mediaKind = "video",
  category = "physics_lighting",
  severity = "high",
  tags = [],
  defectObserved,
  rootCause = "",
  museRule,
  positiveReplacement = "",
  sourceShot = "",
}) {
  if (!defectObserved || !museRule) {
    throw new Error("Both defectObserved and museRule are required to record a mistake.");
  }
  const resolvedScope = scope === "project" && project ? "project" : "global";
  const filePath =
    resolvedScope === "project" ? getProjectMistakeBookPath(project) : getGlobalMistakeBookPath();
  const book = readBookFile(filePath, resolvedScope);
  const now = new Date().toISOString();
  const normRule = String(museRule).trim().toLowerCase();
  const normTags = normalizeTags(tags);

  const safeId = id ? sanitizeFileSegment(id, "mb_rule") : null;

  const existingIdx = book.entries.findIndex(
    (e) => (safeId && e.id === safeId) || String(e.muse_rule || "").trim().toLowerCase() === normRule
  );

  let savedEntry;
  if (existingIdx >= 0) {
    const prev = book.entries[existingIdx];
    savedEntry = {
      ...prev,
      media_kind: mediaKind || prev.media_kind || "video",
      category: category || prev.category,
      severity: severity || prev.severity,
      tags: normalizeTags([...(prev.tags || []), ...normTags]),
      defect_observed: defectObserved || prev.defect_observed,
      root_cause: rootCause || prev.root_cause,
      muse_rule: String(museRule).trim(),
      positive_replacement: positiveReplacement || prev.positive_replacement,
      source_shot: sourceShot || prev.source_shot,
      occurrences: (Number(prev.occurrences) || 1) + 1,
      active: true,
      synced_slots: sanitizeRecordMap(prev.synced_slots),
      updated_at: now,
    };
    book.entries[existingIdx] = savedEntry;
  } else {
    const usedIds = new Set(book.entries.map((e) => e.id));
    let generatedId = safeId;
    if (!generatedId) {
      const prefix = `mb_${sanitizeFileSegment(category, "rule")}_`;
      let seq = book.entries.length + 1;
      while (usedIds.has(`${prefix}${String(seq).padStart(3, "0")}`)) {
        seq += 1;
      }
      generatedId = `${prefix}${String(seq).padStart(3, "0")}`;
    }
    savedEntry = {
      id: generatedId,
      scope: resolvedScope,
      media_kind: mediaKind,
      category,
      severity,
      tags: normTags.length > 0 ? normTags : ["*"],
      defect_observed: String(defectObserved).trim(),
      root_cause: String(rootCause).trim(),
      muse_rule: String(museRule).trim(),
      positive_replacement: String(positiveReplacement).trim(),
      source_shot: String(sourceShot).trim(),
      occurrences: 1,
      active: true,
      synced_slots: {},
      created_at: now,
      updated_at: now,
    };
    book.entries.push(savedEntry);
  }

  book.updated_at = now;
  writeJsonAtomic(filePath, book);
  return { filePath, entry: savedEntry, totalEntries: book.entries.length };
}

export function listMistakes({ project = null, includeGlobal = true, mediaKind = null, activeOnly = true } = {}) {
  const results = [];
  if (includeGlobal) {
    const gPath = getGlobalMistakeBookPath();
    const gBook = readBookFile(gPath, "global");
    for (const e of gBook.entries) {
      results.push({ ...e, scope: "global", bookPath: gPath });
    }
  }
  if (project) {
    const pPath = getProjectMistakeBookPath(project);
    const pBook = readBookFile(pPath, "project");
    for (const e of pBook.entries) {
      results.push({ ...e, scope: "project", bookPath: pPath });
    }
  }
  return results.filter((e) => {
    if (activeOnly && e.active === false) return false;
    if (mediaKind && mediaKind !== "any" && e.media_kind !== "all" && e.media_kind !== mediaKind) {
      return false;
    }
    return true;
  });
}

function expandTerms(text) {
  const lower = String(text || "").toLowerCase();
  const matchedGroups = new Set();
  for (let i = 0; i < KEYWORD_SYNONYMS.length; i += 1) {
    if (KEYWORD_SYNONYMS[i].some((kw) => lower.includes(kw))) {
      matchedGroups.add(i);
    }
  }
  return { lower, matchedGroups };
}

/**
 * Select the highest-relevance mistake rules for an outgoing Muse prompt and render
 * a compact guardrail block sent directly to Muse so Muse does not repeat past defects.
 */
export function buildMuseMistakeBlock({
  prompt = "",
  mediaKind = "video",
  project = null,
  tags = [],
  maxRules = 6,
} = {}) {
  const candidates = listMistakes({ project, includeGlobal: true, mediaKind, activeOnly: true });
  if (candidates.length === 0) {
    return { blockText: "", appliedIds: [], appliedEntries: [] };
  }

  const queryStr = `${prompt} ${(tags || []).join(" ")}`;
  const { lower, matchedGroups } = expandTerms(queryStr);
  const explicitTags = new Set(normalizeTags(tags));

  const scored = candidates.map((entry) => {
    let score = 0;
    const entryTags = normalizeTags(entry.tags || []);
    const isWildcard = entryTags.includes("*");

    if (entry.severity === "critical") score += 70;
    else if (entry.severity === "high") score += 35;
    else score += 15;

    if (isWildcard) score += 50;
    if (entry.scope === "project") score += 25;
    score += Math.min(25, (Number(entry.occurrences) || 1) * 5);

    let keywordHits = 0;
    for (const tag of entryTags) {
      if (tag === "*") continue;
      if (explicitTags.has(tag) || lower.includes(tag)) {
        keywordHits += 1;
      } else {
        for (const groupIdx of matchedGroups) {
          if (KEYWORD_SYNONYMS[groupIdx].includes(tag)) {
            keywordHits += 1;
            break;
          }
        }
      }
    }
    score += keywordHits * 45;

    return { entry, score, relevant: isWildcard || entry.severity === "critical" || entry.scope === "project" || keywordHits > 0 };
  });

  const selected = scored
    .filter((item) => item.relevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxRules)
    .map((item) => item.entry);

  if (selected.length === 0) {
    return { blockText: "", appliedIds: [], appliedEntries: [] };
  }

  const lines = [
    "[MUSE VISUAL QUALITY GUARDRAILS — LEARNED FROM PAST DEFECTS; STRICTLY OBEY EVERY RULE]",
    ...selected.map((e, i) => `${i + 1}. (${e.category}) ${e.muse_rule}`),
  ];

  return {
    blockText: lines.join("\n"),
    appliedIds: selected.map((e) => e.id),
    appliedEntries: selected,
  };
}

/**
 * Build a text-only memory-sync prompt to teach a Muse account its mistake book without generating media.
 */
export function buildMuseMemorySyncPrompt(entries, { ackToken = "" } = {}) {
  const rulesText = entries
    .map((e, idx) => {
      const alt = e.positive_replacement ? ` Preferred alternative: ${e.positive_replacement}` : "";
      return `${idx + 1}. [${e.id} | ${e.category}] ${e.muse_rule}${alt}`;
    })
    .join("\n");
  const expectedAck = ackToken ? `ACK: rules stored [${ackToken}]` : "ACK: rules stored";

  return [
    "STUDIO QUALITY MEMORY UPDATE — DO NOT GENERATE ANY IMAGE OR VIDEO FOR THIS MESSAGE.",
    "Please store and strictly follow these learned visual quality & physics guardrails for all future Muse Image 2 and Muse Video 2 tasks in this account:",
    rulesText,
    `Reply briefly with '${expectedAck}' and nothing else.`,
  ].join("\n\n");
}

export function markMistakesSyncedForSlot(slotId, entryIds, { project = null } = {}) {
  assertValidSlotId(slotId);
  const now = new Date().toISOString();
  const idSet = new Set(entryIds);
  const paths = [{ filePath: getGlobalMistakeBookPath(), scope: "global" }];
  if (project) {
    paths.push({ filePath: getProjectMistakeBookPath(project), scope: "project" });
  }
  let marked = 0;
  for (const { filePath, scope } of paths) {
    if (!fs.existsSync(filePath)) continue;
    const book = readBookFile(filePath, scope);
    let dirty = false;
    for (const e of book.entries) {
      if (idSet.has(e.id)) {
        const cleanSlots = sanitizeRecordMap(e.synced_slots);
        cleanSlots[slotId] = now;
        e.synced_slots = cleanSlots;
        dirty = true;
        marked += 1;
      }
    }
    if (dirty) {
      book.updated_at = now;
      writeJsonAtomic(filePath, book);
    }
  }
  return marked;
}
