import fs from "node:fs";
import path from "node:path";
import { loadAccountsConfig, sanitizeFileSegment, writeJsonAtomic, writeTextAtomic } from "./config.mjs";
import { resolveProjectDir } from "./project.mjs";
import { recordMistake } from "./mistake-book.mjs";

const GLOBAL_HIGHLIGHT_FILENAME = "muse-highlight-book.json";
const PROJECT_HIGHLIGHT_FILENAME = "highlight-book.json";
const REFERENCE_BENCHMARK_FILENAME = "reference-benchmark.json";
const REVIEWS_SUBDIR = "reviews";
const REVIEWS_INDEX_FILENAME = "video-reviews.json";

const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor", "toString", "valueOf"]);

function sanitizeRecordMap(obj) {
  const clean = Object.create(null);
  if (!obj || typeof obj !== "object") return {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RESERVED_KEYS.has(k)) clean[k] = v;
  }
  return { ...clean };
}

/**
 * 8-Dimension Professional Video Directing & Production Rubric (1-10 scale).
 * Weighted average produces overall score & tier (S/A/B/C/D).
 * Dimensions >= 8.5 qualify for automatic extraction into the Highlight Book (金镜集);
 * Dimensions <= 6.5 trigger automatic routing into the Mistake Book (错题集).
 */
export const VIDEO_REVIEW_RUBRIC = [
  {
    id: "cinematography_transitions",
    label_zh: "镜头语言与转场质感",
    label_en: "Cinematography & Transitions",
    weight: 0.15,
    criteria:
      "Dynamic camera arcs, foreground parallax depth, rack-focus/veil/object-wipe transitions, deliberate focal length variation. Penalize flat vertical elevator pans or abrupt PPT jump cuts.",
    highlight_category: "camera_transition",
    mistake_category: "action_staging",
  },
  {
    id: "pacing_suspense",
    label_zh: "节奏张力与悬念控制",
    label_en: "Pacing & Suspense Architecture",
    weight: 0.15,
    criteria:
      "Build-up, breathing room, anticipation beats, and climax payoff timing. For suspense reveals, never spoil the face/reveal early before the climax beat.",
    highlight_category: "pacing_suspense",
    mistake_category: "action_staging",
  },
  {
    id: "performance_choreography",
    label_zh: "表演调度与动作克制",
    label_en: "Performance & Choreography",
    weight: 0.15,
    criteria:
      "Character gesture, posture, gaze authority, and expressive micro-acting aligned with persona. Penalize mechanical repetitive spinning (turntable look) or stiff lifeless posing.",
    highlight_category: "performance_choreography",
    mistake_category: "action_staging",
  },
  {
    id: "art_style_consistency",
    label_zh: "视觉美学与画风统一",
    label_en: "Art Direction & Style Consistency",
    weight: 0.12,
    criteria:
      "Lineart fidelity, color palette contrast, lighting mood, background purity, and strict medium lock (e.g., pure 2D anime illustration without drifting into glossy 3D CGI).",
    highlight_category: "art_lighting",
    mistake_category: "physics_lighting",
  },
  {
    id: "identity_anatomy_physics",
    label_zh: "角色一致性与解剖物理",
    label_en: "Identity, Anatomy & Physics",
    weight: 0.13,
    criteria:
      "Face, hair, wardrobe, and emblem continuity across shots; five-finger hands, intact limbs/head framing, coherent cloth/liquid/anti-gravity physics.",
    highlight_category: "character_consistency",
    mistake_category: "anatomy_hands",
  },
  {
    id: "framing_composition",
    label_zh: "构图美学与画幅安全区",
    label_en: "Framing & Composition",
    weight: 0.1,
    criteria:
      "Visual hierarchy, focal balance, intentional shot-scale alternation, clean margin breathing room, and vertical/widescreen platform UI safe zones.",
    highlight_category: "framing_composition",
    mistake_category: "general",
  },
  {
    id: "audio_visual_sync",
    label_zh: "音画咬合与声音层次",
    label_en: "Audio-Visual Sync & Sound Design",
    weight: 0.1,
    criteria:
      "Millisecond-accurate sync between visual climax frames (eye-open, glint, impact) and BGM drops/SFX; clean loudness (~ -14 LUFS) with zero clashing off-key clips.",
    highlight_category: "audio_sync",
    mistake_category: "audio_lipsync",
  },
  {
    id: "originality_hook",
    label_zh: "创意辨识度与记忆点",
    label_en: "Originality & Iconic Hook",
    weight: 0.1,
    criteria:
      "Signature visual hooks, iconic silhouette/props, and creative differentiation beyond mechanical template copying.",
    highlight_category: "creative_hook",
    mistake_category: "general",
  },
];

export const HIGHLIGHT_SYNONYMS = [
  ["parallax", "foreground", "crystal", "bokeh", "depth", "视差", "前景", "虚化", "景深", "水晶"],
  ["transition", "wipe", "silk", "veil", "ribbon", "spiral", "diagonal", "转场", "丝绸", "飘带", "螺旋", "斜向"],
  ["reveal", "eye", "impasto", "paint", "sculpt", "suspense", "睁眼", "厚涂", "油画", "雕塑", "悬念", "露脸"],
  ["levitate", "anti-gravity", "float", "hover", "wing", "wings", "dolly", "反重力", "悬浮", "展翼", "翅膀", "后拉"],
  ["heel", "shoe", "ankle", "liquid", "ink", "ripple", "morph", "高跟鞋", "脚踝", "液态", "涟漪", "化形"],
  ["anime", "2d", "illustration", "white background", "watercolor", "二次元", "插画", "纯白底", "水彩"],
  ["bgm", "drop", "sync", "chime", "audio", "卡点", "音效", "配乐"],
];

export function getGlobalHighlightBookPath() {
  const cfg = loadAccountsConfig();
  return path.join(path.dirname(cfg.profilesRoot), GLOBAL_HIGHLIGHT_FILENAME);
}

export function getProjectHighlightBookPath(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  return path.join(projectDir, PROJECT_HIGHLIGHT_FILENAME);
}

export function getReferenceBenchmarkPath(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  return path.join(projectDir, REFERENCE_BENCHMARK_FILENAME);
}

export function getReviewsIndexPath(projectNameOrPath) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  return path.join(projectDir, REVIEWS_SUBDIR, REVIEWS_INDEX_FILENAME);
}

function emptyHighlightBook(scope) {
  return {
    schema_version: 1,
    book_name: "金镜集 (Muse Highlight Book)",
    scope,
    entries: [],
    updated_at: new Date().toISOString(),
  };
}

function readHighlightBook(filePath, scope) {
  if (!fs.existsSync(filePath)) return emptyHighlightBook(scope);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      schema_version: 1,
      book_name: parsed.book_name || "金镜集 (Muse Highlight Book)",
      scope: parsed.scope || scope,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      updated_at: parsed.updated_at || new Date().toISOString(),
    };
  } catch {
    return emptyHighlightBook(scope);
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
 * Record a proven high-scoring cinematic technique into the persistent Highlight Book (金镜集).
 */
export function recordHighlight({
  id,
  scope = "global",
  project = null,
  mediaKind = "video",
  category = "camera_transition",
  score = 9.0,
  tags = [],
  title = "",
  highlightObserved,
  whyItWorked = "",
  craftPattern,
  applicableScenes = "",
  sourceShot = "",
}) {
  if (!highlightObserved || !craftPattern) {
    throw new Error("Both highlightObserved and craftPattern are required to record a highlight.");
  }
  const resolvedScope = scope === "project" && project ? "project" : "global";
  const filePath =
    resolvedScope === "project" ? getProjectHighlightBookPath(project) : getGlobalHighlightBookPath();
  const book = readHighlightBook(filePath, resolvedScope);
  const now = new Date().toISOString();
  const normPattern = String(craftPattern).trim().toLowerCase();
  const normTags = normalizeTags(tags);
  const parsedScore = Number(score);
  const numericScore = Math.max(0, Math.min(10, Number.isFinite(parsedScore) ? parsedScore : 9.0));
  const safeId = id ? sanitizeFileSegment(id, "hl_craft") : null;

  const existingIdx = book.entries.findIndex(
    (e) => (safeId && e.id === safeId) || String(e.craft_pattern || "").trim().toLowerCase() === normPattern
  );

  let savedEntry;
  if (existingIdx >= 0) {
    const prev = book.entries[existingIdx];
    const prevScore = Number.isFinite(Number(prev.score)) ? Number(prev.score) : 0;
    savedEntry = {
      ...prev,
      title: title || prev.title,
      media_kind: mediaKind || prev.media_kind || "video",
      category: category || prev.category,
      score: Number(Math.max(prevScore, numericScore).toFixed(2)),
      tags: normalizeTags([...(prev.tags || []), ...normTags]),
      highlight_observed: highlightObserved || prev.highlight_observed,
      why_it_worked: whyItWorked || prev.why_it_worked,
      craft_pattern: String(craftPattern).trim(),
      applicable_scenes: applicableScenes || prev.applicable_scenes,
      source_shot: sourceShot || prev.source_shot,
      validations: (Number(prev.validations) || 1) + 1,
      active: true,
      synced_slots: sanitizeRecordMap(prev.synced_slots),
      updated_at: now,
    };
    book.entries[existingIdx] = savedEntry;
  } else {
    const usedIds = new Set(book.entries.map((e) => e.id));
    let generatedId = safeId;
    if (!generatedId) {
      const prefix = `hl_${sanitizeFileSegment(category, "craft")}_`;
      let seq = book.entries.length + 1;
      while (usedIds.has(`${prefix}${String(seq).padStart(3, "0")}`)) {
        seq += 1;
      }
      generatedId = `${prefix}${String(seq).padStart(3, "0")}`;
    }
    savedEntry = {
      id: generatedId,
      title: String(title || highlightObserved).slice(0, 80).trim(),
      scope: resolvedScope,
      media_kind: mediaKind,
      category,
      score: Number(numericScore.toFixed(2)),
      tags: normTags.length > 0 ? normTags : ["*"],
      highlight_observed: String(highlightObserved).trim(),
      why_it_worked: String(whyItWorked).trim(),
      craft_pattern: String(craftPattern).trim(),
      applicable_scenes: String(applicableScenes).trim(),
      source_shot: String(sourceShot).trim(),
      validations: 1,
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

export function listHighlights({ project = null, includeGlobal = true, mediaKind = null, activeOnly = true } = {}) {
  const results = [];
  if (includeGlobal) {
    const gPath = getGlobalHighlightBookPath();
    const gBook = readHighlightBook(gPath, "global");
    for (const e of gBook.entries) {
      results.push({ ...e, scope: "global", bookPath: gPath });
    }
  }
  if (project) {
    const pPath = getProjectHighlightBookPath(project);
    const pBook = readHighlightBook(pPath, "project");
    for (const e of pBook.entries) {
      results.push({ ...e, scope: "project", bookPath: pPath });
    }
  }
  return results
    .filter((e) => {
      if (activeOnly && e.active === false) return false;
      if (mediaKind && mediaKind !== "any" && e.media_kind !== "all" && e.media_kind !== mediaKind) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
}

function expandHighlightTerms(text) {
  const lower = String(text || "").toLowerCase();
  const matchedGroups = new Set();
  for (let i = 0; i < HIGHLIGHT_SYNONYMS.length; i += 1) {
    if (HIGHLIGHT_SYNONYMS[i].some((kw) => lower.includes(kw))) {
      matchedGroups.add(i);
    }
  }
  return { lower, matchedGroups };
}

/**
 * Select the highest-relevance proven positive techniques from the Highlight Book (金镜集)
 * and render a compact positive-craft block for outgoing Muse/video prompts.
 */
export function buildMuseHighlightBlock({
  prompt = "",
  mediaKind = "video",
  project = null,
  tags = [],
  maxRecipes = 3,
} = {}) {
  const candidates = listHighlights({ project, includeGlobal: true, mediaKind, activeOnly: true });
  if (candidates.length === 0) {
    return { blockText: "", appliedIds: [], appliedEntries: [] };
  }

  const queryStr = `${prompt} ${(tags || []).join(" ")}`;
  const { lower, matchedGroups } = expandHighlightTerms(queryStr);
  const explicitTags = new Set(normalizeTags(tags));

  const scored = candidates.map((entry) => {
    let score = (Number(entry.score) || 8.5) * 6;
    const entryTags = normalizeTags(entry.tags || []);
    const isWildcard = entryTags.includes("*");

    if (entry.scope === "project") score += 25;
    if (isWildcard) score += 20;
    score += Math.min(20, (Number(entry.validations) || 1) * 4);

    let keywordHits = 0;
    for (const tag of entryTags) {
      if (tag === "*") continue;
      if (explicitTags.has(tag) || lower.includes(tag)) {
        keywordHits += 1;
      } else {
        for (const groupIdx of matchedGroups) {
          if (HIGHLIGHT_SYNONYMS[groupIdx].includes(tag)) {
            keywordHits += 1;
            break;
          }
        }
      }
    }
    score += keywordHits * 45;

    return { entry, score, relevant: keywordHits > 0 || entry.scope === "project" || isWildcard };
  });

  const selected = scored
    .filter((item) => item.relevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxRecipes)
    .map((item) => item.entry);

  if (selected.length === 0) {
    return { blockText: "", appliedIds: [], appliedEntries: [] };
  }

  const lines = [
    "[MUSE GOLDEN CRAFT RECIPES — PROVEN HIGH-SCORING TECHNIQUES FROM HIGHLIGHT BOOK (金镜集); APPLY WHERE FITTING]",
    ...selected.map((e, i) => `${i + 1}. (${e.category}, ${e.score}/10) ${e.craft_pattern}`),
  ];

  return {
    blockText: lines.join("\n"),
    appliedIds: selected.map((e) => e.id),
    appliedEntries: selected,
  };
}

/**
 * Save or update the reference benchmark dossier when the user shares a reference video URL/file.
 */
export function saveReferenceBenchmark({
  project,
  sourceUrl = "",
  localPath = "",
  platform = "",
  title = "",
  author = "",
  durationSec = null,
  aspectRatio = "",
  visualStyle = "",
  bgmVibe = "",
  revealTiming = {},
  keyTechniques = [],
  shotTimeline = [],
  notes = "",
}) {
  if (!project) throw new Error("project is required to save a reference benchmark.");
  if (!sourceUrl && !localPath) {
    throw new Error("Either sourceUrl or localPath is required to save a reference benchmark.");
  }
  const filePath = getReferenceBenchmarkPath(project);
  const now = new Date().toISOString();
  const prev = fs.existsSync(filePath)
    ? (() => {
        try {
          return JSON.parse(fs.readFileSync(filePath, "utf8"));
        } catch {
          return null;
        }
      })()
    : null;

  const benchmark = {
    schema_version: 1,
    project_name: path.basename(resolveProjectDir(project)),
    source_url: sourceUrl || prev?.source_url || "",
    local_path: localPath || prev?.local_path || "",
    platform: platform || prev?.platform || "",
    title: title || prev?.title || "",
    author: author || prev?.author || "",
    duration_sec: durationSec !== null && durationSec !== undefined ? Number(durationSec) : prev?.duration_sec ?? null,
    aspect_ratio: aspectRatio || prev?.aspect_ratio || "",
    visual_style: visualStyle || prev?.visual_style || "",
    bgm_vibe: bgmVibe || prev?.bgm_vibe || "",
    reveal_timing:
      revealTiming && Object.keys(revealTiming).length > 0
        ? sanitizeRecordMap(revealTiming)
        : prev?.reveal_timing || {},
    key_techniques:
      Array.isArray(keyTechniques) && keyTechniques.length > 0
        ? keyTechniques.map((t) => String(t).trim()).filter(Boolean)
        : prev?.key_techniques || [],
    shot_timeline:
      Array.isArray(shotTimeline) && shotTimeline.length > 0 ? shotTimeline : prev?.shot_timeline || [],
    notes: notes || prev?.notes || "",
    created_at: prev?.created_at || now,
    updated_at: now,
  };

  writeJsonAtomic(filePath, benchmark);
  return { filePath, benchmark };
}

export function getReferenceBenchmark(project) {
  const filePath = getReferenceBenchmarkPath(project);
  if (!fs.existsSync(filePath)) return null;
  try {
    return { filePath, benchmark: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch {
    return null;
  }
}

function gradeTier(score) {
  if (score >= 9.0) return "S";
  if (score >= 8.2) return "A";
  if (score >= 7.2) return "B";
  if (score >= 6.0) return "C";
  return "D";
}

function escapeMarkdownTableCell(val) {
  return String(val ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function renderReviewMarkdown(review, benchmark) {
  const lines = [
    `# 视频专业评审报告 — ${review.target_id}`,
    "",
    `- **项目**: \`${review.project_name}\``,
    `- **评审对象**: \`${review.video_path || review.target_id}\` (${review.target_type})`,
    `- **综合加权评分**: **${review.overall_score} / 10.0** (评级: **${review.tier}**)`,
    `- **评审时间**: ${review.reviewed_at}`,
    "",
    "## 一、8 维专业评分表",
    "",
    "| 专业维度 | 权重 | 得分 | 简评 | 自动分流 |",
    "| :--- | :---: | :---: | :--- | :--- |",
  ];

  for (const d of review.dimensions) {
    const route =
      d.score >= 8.5 ? "金镜集候选 (>=8.5)" : d.score <= 6.5 ? "错题集候选 (<=6.5)" : "达标观察";
    lines.push(
      `| ${escapeMarkdownTableCell(`${d.label_zh} (${d.label_en})`)} | ${Math.round(d.weight * 100)}% | **${d.score.toFixed(1)}** | ${escapeMarkdownTableCell(d.comment || "-")} | ${route} |`
    );
  }

  lines.push("", "## 二、收入金镜集（Highlight Book）的亮点绝活", "");
  if (review.routed_highlights.length === 0) {
    lines.push("- 本次未录入新金镜条目。");
  } else {
    for (const h of review.routed_highlights) {
      lines.push(`- **[${h.id}] ${h.title || h.highlight_observed}** (${h.score}/10, scope: ${h.scope})`);
      lines.push(`  - 为什么有效：${h.why_it_worked || h.highlight_observed}`);
      lines.push(`  - 可复用镜头配方：\`${h.craft_pattern}\``);
    }
  }

  lines.push("", "## 三、收入错题集（Mistake Book）的缺陷与避坑规则", "");
  if (review.routed_mistakes.length === 0) {
    lines.push("- 本次未发现需入错题集的缺陷。");
  } else {
    for (const m of review.routed_mistakes) {
      lines.push(`- **[${m.id}] (${m.severity} | ${m.category})** ${m.defect_observed}`);
      lines.push(`  - 避坑规则：\`${m.muse_rule}\``);
      if (m.positive_replacement) lines.push(`  - 正向替代方案：${m.positive_replacement}`);
    }
  }

  if (benchmark || review.reference_comparison) {
    lines.push("", "## 四、参考视频对标复盘（Benchmark Comparison）", "");
    if (benchmark) {
      lines.push(`- **参考片**: ${benchmark.title || "(未命名)"} — ${benchmark.source_url || benchmark.local_path}`);
    }
    const cmp = review.reference_comparison;
    if (cmp) {
      if (cmp.summary) lines.push(`- **整体对标结论**: ${cmp.summary}`);
      if (Array.isArray(cmp.matched_or_surpassed) && cmp.matched_or_surpassed.length > 0) {
        lines.push("", "### 持平或超越参考片的亮点");
        for (const item of cmp.matched_or_surpassed) lines.push(`- ${item}`);
      }
      if (Array.isArray(cmp.gaps_vs_reference) && cmp.gaps_vs_reference.length > 0) {
        lines.push("", "### 不足与差距清单（待改进）");
        for (const g of cmp.gaps_vs_reference) {
          lines.push(
            `- **[${g.gap_severity || "medium"} | ${g.dimension || "general"}]** 参考片：${g.reference_behavior} ｜ 我方表现：${g.our_behavior} → **修复动作**：${g.fix_action}`
          );
        }
      } else {
        lines.push("", "### 不足与差距清单", "- 经逐维比对，当前版本在关键指标上未发现明显短板。");
      }
    } else {
      lines.push("- 提示：本项目已绑定参考片，但本次评分尚未填写对标差距分析。");
    }
  }

  if (review.verdict) {
    lines.push("", "## 五、导演总评与下一步指令", "", review.verdict);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Evaluate a generated video across the 8 professional dimensions, automatically route
 * high-scoring highlights into the Highlight Book (金镜集) and defects into the Mistake Book (错题集),
 * and perform mandatory gap analysis against any saved project reference benchmark.
 */
export function reviewVideoAndRoute({
  project,
  targetId,
  targetType = "final_master", // "shot" | "final_master" | "edit"
  videoPath = "",
  scores = {}, // map of dimension_id -> { score: number, comment?: string } or number
  highlights = [], // array of highlight payloads to route to Highlight Book
  defects = [], // array of defect payloads to route to Mistake Book
  referenceComparison = null, // { summary, matched_or_surpassed[], gaps_vs_reference[] }
  verdict = "",
  autoRouteHighlights = true,
  autoRouteMistakes = true,
  defaultHighlightScope = "global",
  defaultMistakeScope = "global",
}) {
  if (!project || !targetId) {
    throw new Error("Both project and targetId are required to review a video.");
  }

  const projectDir = resolveProjectDir(project);
  const projectName = path.basename(projectDir);
  const reviewsDir = path.join(projectDir, REVIEWS_SUBDIR);
  fs.mkdirSync(reviewsDir, { recursive: true });

  // Evaluate 8 rubric dimensions
  const evaluatedDimensions = [];
  let weightedSum = 0;
  let totalWeight = 0;
  const highScoringDims = [];
  const lowScoringDims = [];

  for (const dim of VIDEO_REVIEW_RUBRIC) {
    const raw = scores?.[dim.id];
    const numScore =
      typeof raw === "number"
        ? raw
        : raw && typeof raw === "object" && raw.score !== undefined
          ? Number(raw.score)
          : null;
    if (numScore === null || Number.isNaN(numScore)) continue;
    const clamped = Math.max(0, Math.min(10, Number(numScore)));
    const comment = raw && typeof raw === "object" ? String(raw.comment || "").trim() : "";

    evaluatedDimensions.push({
      id: dim.id,
      label_zh: dim.label_zh,
      label_en: dim.label_en,
      weight: dim.weight,
      score: Number(clamped.toFixed(2)),
      comment,
    });
    weightedSum += clamped * dim.weight;
    totalWeight += dim.weight;

    if (clamped >= 8.5) highScoringDims.push(dim.id);
    if (clamped <= 6.5) lowScoringDims.push(dim.id);
  }

  if (evaluatedDimensions.length === 0) {
    throw new Error(
      `At least one valid dimension score is required. Valid dimensions: ${VIDEO_REVIEW_RUBRIC.map((d) => d.id).join(", ")}`
    );
  }

  const overallScore = Number((weightedSum / totalWeight).toFixed(2));
  const tier = gradeTier(overallScore);

  // Route highlights to Highlight Book (金镜集)
  const routedHighlights = [];
  if (autoRouteHighlights && Array.isArray(highlights)) {
    for (const h of highlights) {
      if (!h?.highlight_observed || !h?.craft_pattern) continue;
      const saved = recordHighlight({
        id: h.id,
        scope: h.scope || defaultHighlightScope,
        project: projectDir,
        mediaKind: h.media_kind || "video",
        category: h.category || "camera_transition",
        score: h.score !== undefined ? h.score : Math.max(8.5, overallScore),
        tags: h.tags || [],
        title: h.title || "",
        highlightObserved: h.highlight_observed,
        whyItWorked: h.why_it_worked || "",
        craftPattern: h.craft_pattern,
        applicableScenes: h.applicable_scenes || "",
        sourceShot: h.source_shot || `${projectName}/${targetId}`,
      });
      routedHighlights.push(saved.entry);
    }
  }

  // Route defects to Mistake Book (错题集)
  const routedMistakes = [];
  if (autoRouteMistakes && Array.isArray(defects)) {
    for (const d of defects) {
      if (!d?.defect_observed || !d?.muse_rule) continue;
      const saved = recordMistake({
        id: d.id,
        scope: d.scope || defaultMistakeScope,
        project: projectDir,
        mediaKind: d.media_kind || "video",
        category: d.category || "action_staging",
        severity: d.severity || "high",
        tags: d.tags || [],
        defectObserved: d.defect_observed,
        rootCause: d.root_cause || "",
        museRule: d.muse_rule,
        positiveReplacement: d.positive_replacement || "",
        sourceShot: d.source_shot || `${projectName}/${targetId}`,
      });
      routedMistakes.push(saved.entry);
    }
  }

  // Warn when rubric thresholds were crossed without concrete structured entries to persist
  const routingWarnings = [];
  if (autoRouteHighlights && highScoringDims.length > 0 && routedHighlights.length === 0) {
    routingWarnings.push(
      `High-scoring dimensions (${highScoringDims.join(", ")}) >= 8.5 had no structured highlights[] payload to persist into Highlight Book.`
    );
  }
  if (autoRouteMistakes && lowScoringDims.length > 0 && routedMistakes.length === 0) {
    routingWarnings.push(
      `Low-scoring dimensions (${lowScoringDims.join(", ")}) <= 6.5 had no structured defects[] payload to persist into Mistake Book.`
    );
  }

  // Check project reference benchmark
  const refRecord = getReferenceBenchmark(projectDir);
  const benchmark = refRecord?.benchmark || null;
  let benchmarkWarning = null;
  if (benchmark && !referenceComparison) {
    benchmarkWarning = `Project "${projectName}" has a saved reference benchmark (${benchmark.source_url || benchmark.local_path}). Always include reference_comparison with gaps_vs_reference so deficiencies against the reference video are systematically captured.`;
  }

  const now = new Date().toISOString();
  const safeTarget = sanitizeFileSegment(targetId, "video");
  const reviewId = `rev_${safeTarget}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const reviewEntry = {
    review_id: reviewId,
    project_name: projectName,
    target_id: targetId,
    target_type: targetType,
    video_path: videoPath,
    overall_score: overallScore,
    tier,
    dimensions: evaluatedDimensions,
    high_scoring_dimensions: highScoringDims,
    low_scoring_dimensions: lowScoringDims,
    routed_highlights: routedHighlights,
    routed_mistakes: routedMistakes,
    routing_warnings: routingWarnings,
    reference_benchmark_url: benchmark?.source_url || benchmark?.local_path || null,
    reference_comparison: referenceComparison || null,
    verdict: String(verdict || "").trim(),
    reviewed_at: now,
  };

  // Persist immutable per-review markdown report + latest alias (atomic writes, never clobbering history)
  const mdContent = renderReviewMarkdown(reviewEntry, benchmark);
  const mdPath = path.join(reviewsDir, `${reviewId}.md`);
  const latestMdPath = path.join(reviewsDir, `${safeTarget}_review.md`);
  writeTextAtomic(mdPath, mdContent);
  writeTextAtomic(latestMdPath, mdContent);
  reviewEntry.report_markdown_path = mdPath;
  reviewEntry.latest_markdown_path = latestMdPath;

  const indexPath = getReviewsIndexPath(projectDir);
  const history = fs.existsSync(indexPath)
    ? (() => {
        try {
          return JSON.parse(fs.readFileSync(indexPath, "utf8"));
        } catch {
          return { schema_version: 1, project_name: projectName, reviews: [] };
        }
      })()
    : { schema_version: 1, project_name: projectName, reviews: [] };

  history.reviews = Array.isArray(history.reviews) ? history.reviews : [];
  history.reviews.push(reviewEntry);
  history.updated_at = now;
  writeJsonAtomic(indexPath, history);

  return {
    review: reviewEntry,
    indexPath,
    reportMarkdownPath: mdPath,
    latestMarkdownPath: latestMdPath,
    routedHighlightsCount: routedHighlights.length,
    routedMistakesCount: routedMistakes.length,
    routingWarnings,
    benchmarkPresent: Boolean(benchmark),
    benchmarkWarning,
    referenceSummary: benchmark
      ? {
          title: benchmark.title,
          source_url: benchmark.source_url,
          duration_sec: benchmark.duration_sec,
          key_techniques: benchmark.key_techniques,
          reveal_timing: benchmark.reveal_timing,
        }
      : null,
  };
}

export function listProjectReviews(project) {
  const indexPath = getReviewsIndexPath(project);
  const refRecord = getReferenceBenchmark(project);
  if (!fs.existsSync(indexPath)) {
    return {
      indexPath,
      count: 0,
      reviews: [],
      referenceBenchmark: refRecord?.benchmark || null,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const reviews = Array.isArray(parsed.reviews) ? parsed.reviews : [];
    return {
      indexPath,
      count: reviews.length,
      reviews,
      referenceBenchmark: refRecord?.benchmark || null,
    };
  } catch {
    return {
      indexPath,
      count: 0,
      reviews: [],
      referenceBenchmark: refRecord?.benchmark || null,
    };
  }
}
