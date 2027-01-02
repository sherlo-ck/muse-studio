import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  assertNoControlCharsInPath,
  assertSafeAttachmentFile,
  redactProxyUrl,
  resolveBinary,
} from "../src/config.mjs";
import {
  listHighlights,
  recordHighlight,
  reviewVideoAndRoute,
} from "../src/craft-review.mjs";
import { renderProject } from "../src/ffmpeg-render.mjs";
import { buildMuseMemorySyncPrompt, recordMistake } from "../src/mistake-book.mjs";
import {
  buildSeriesResumePacket,
  initProject,
  readCharacterBible,
  upsertCharacterBible,
  upsertShots,
} from "../src/project.mjs";
import {
  assertSafeRemoteMediaUrl,
  assertSafeRemoteMediaUrlAsync,
  assertValidApiBaseUrl,
  isPrivateIpAddress,
  normalizeProviderResult,
} from "../src/providers/base.mjs";
import { buildSlotPlanForShot } from "../src/providers/router.mjs";
import {
  buildSubtitlesFromManifest,
  inspectClipTechnicalHealth,
} from "../src/subtitle-engine.mjs";
import {
  deriveVoiceoverSidecarPaths,
  formatSrtTime,
  remuxAudioToVideo,
} from "../src/voiceover.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");

// Isolate test storage from ~/.muse-studio when running `npm test` directly
const testStudioRoot = fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-studio-"));
process.env.MUSE_STUDIO_PROJECTS_ROOT ||= path.join(testStudioRoot, "projects");
process.env.MUSE_STUDIO_PROFILES_ROOT ||= path.join(testStudioRoot, "profiles");
process.env.MUSE_STUDIO_LOGS_ROOT ||= path.join(testStudioRoot, "logs");
process.on("exit", () => {
  fs.rmSync(testStudioRoot, { recursive: true, force: true });
});

test("SSRF guard blocks IPv6-mapped IPv4, ::, fe80::/10, and DNS-resolved private IPs", async () => {
  const blockedEverywhere = [
    "https://[::ffff:127.0.0.1]/admin",
    "https://[::ffff:169.254.169.254]/latest/meta-data/",
    "https://[::ffff:10.0.0.1]/internal",
    "https://[::ffff:172.16.0.5]/internal",
    "https://[::ffff:192.168.1.1]/router",
    "https://[::]/",
    "https://[fe80::1]/",
    "https://[fe90::1]/",
    "https://[febf::1]/",
    "https://[fc00::1]/",
    "https://[fd12::1]/",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/",
    "https://metadata.google.internal/",
    "http://169.254.169.254/latest/meta-data/",
  ];
  for (const url of blockedEverywhere) {
    assert.throws(() => assertSafeRemoteMediaUrl(url), `Expected SSRF block for ${url}`);
    assert.throws(() => assertValidApiBaseUrl(url), `Expected API base URL block for ${url}`);
  }
  assert.throws(() => assertSafeRemoteMediaUrl("http://127.0.0.1:8080/secret.mp4"), /Blocked insecure/);
  assert.equal(assertValidApiBaseUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(assertValidApiBaseUrl("http://[::1]:8080/"), "http://[::1]:8080");

  assert.equal(isPrivateIpAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateIpAddress("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateIpAddress("8.8.8.8"), false);
  assert.equal(isPrivateIpAddress("2606:4700:4700::1111"), false);

  // DNS resolution SSRF defense (e.g. nip.io or rebinding)
  await assert.rejects(
    () =>
      assertSafeRemoteMediaUrlAsync("https://169.254.169.254.nip.io/video.mp4", {
        lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    /Blocked SSRF target/
  );
  await assert.rejects(
    () =>
      assertSafeRemoteMediaUrlAsync("https://rebind.example.com/video.mp4", {
        lookupFn: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
      }),
    /Blocked SSRF target/
  );
  const okUrl = await assertSafeRemoteMediaUrlAsync("https://cdn.example.com/clip.mp4", {
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(okUrl, "https://cdn.example.com/clip.mp4");
});

test("Attachment guard blocks non-media files and control-char paths; proxy redaction hides credentials", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-att-"));
  try {
    const secretFile = path.join(tmpDir, "id_rsa");
    const jsonFile = path.join(tmpDir, "accounts.json");
    const pngFile = path.join(tmpDir, "ref.png");
    fs.writeFileSync(secretFile, "PRIVATE KEY");
    fs.writeFileSync(jsonFile, "{}");
    fs.writeFileSync(pngFile, "PNGDATA");

    assert.throws(() => assertSafeAttachmentFile(secretFile), /unsupported extension/i);
    assert.throws(() => assertSafeAttachmentFile(jsonFile), /unsupported extension/i);
    assert.equal(assertSafeAttachmentFile(pngFile), path.resolve(pngFile));
    assert.throws(() => assertNoControlCharsInPath("/tmp/a\nb.mp4"), /control characters/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(redactProxyUrl("http://alice:supersecret@127.0.0.1:7890"), "http://***:***@127.0.0.1:7890");
  assert.equal(redactProxyUrl("socks5://127.0.0.1:7890"), "socks5://127.0.0.1:7890");
});

test("normalizeProviderResult preserves appliedHighlightIds and buildSlotPlanForShot skips exhausted primary", () => {
  const res = normalizeProviderResult({
    slotId: "muse1",
    provider: "muse-web",
    appliedMistakeIds: ["mb_001"],
    appliedHighlightIds: ["hl_001"],
  });
  assert.deepEqual(res.appliedHighlightIds, ["hl_001"]);
  assert.deepEqual(res.appliedMistakeIds, ["mb_001"]);

  const plan = buildSlotPlanForShot({
    shot: { shot_id: "shot_01" },
    primarySlot: "muse1",
    standbySlot: "muse3",
    maxBusyRetries: 2,
    exhaustedSlots: new Set(["muse1"]),
  });
  assert.deepEqual(plan, ["muse3"]);
});

test("voiceover formatSrtTime handles 999.6ms rollover and deriveVoiceoverSidecarPaths handles dot-dirs", () => {
  assert.equal(formatSrtTime(5.9996), "00:00:06,000");
  assert.equal(formatSrtTime(59.9996), "00:01:00,000");
  assert.equal(formatSrtTime(3599.9996), "01:00:00,000");

  const sidecars = deriveVoiceoverSidecarPaths("/Users/sherlock/.muse-studio/projects/ep1/voice_out");
  assert.equal(sidecars.tsJsonPath, "/Users/sherlock/.muse-studio/projects/ep1/voice_out.timestamps.json");
  assert.equal(sidecars.srtOutPath, "/Users/sherlock/.muse-studio/projects/ep1/voice_out.srt");

  const wavSidecars = deriveVoiceoverSidecarPaths("/tmp/voice_out.wav");
  assert.equal(wavSidecars.tsJsonPath, "/tmp/voice_out.timestamps.json");
  assert.equal(wavSidecars.srtOutPath, "/tmp/voice_out.srt");
});

test("project upsertCharacterBible preserves voice_profile & non-undefined fields; resume packet includes voice_profile", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-proj-"));
  try {
    const init = initProject({ name: tmpDir, aspectRatio: "16:9" });
    assert.equal(init.bible.project_name, path.basename(tmpDir));

    await upsertCharacterBible(tmpDir, {
      character: {
        id: "hero",
        name: "Lin",
        voice_profile: { reference_audio: "/tmp/lin.wav", default_control: "calm" },
      },
    });
    await upsertCharacterBible(tmpDir, {
      character: {
        id: "hero",
        name: undefined,
        voice_profile: { default_control: "excited" },
      },
    });

    const bible = readCharacterBible(tmpDir);
    const hero = bible.characters.find((c) => c.id === "hero");
    assert.equal(hero.name, "Lin");
    assert.equal(hero.voice_profile.reference_audio, "/tmp/lin.wav");
    assert.equal(hero.voice_profile.default_control, "excited");

    const packet = buildSeriesResumePacket(tmpDir);
    assert.equal(packet.characters[0].voice_profile.reference_audio, "/tmp/lin.wav");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("craft-review & mistake-book preserve score=0, prevent ID collisions, escape markdown tables, and keep review history", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-review-"));
  try {
    initProject({ name: tmpDir });

    const hlZero = recordHighlight({
      id: "hl_camera_transition_002",
      scope: "project",
      project: tmpDir,
      category: "camera_transition",
      score: 0,
      highlightObserved: "Explicit zero score test",
      craftPattern: "pattern A",
    });
    assert.equal(hlZero.entry.score, 0);

    // Next auto-generated entry must NOT collide with hl_camera_transition_002
    const hlAuto = recordHighlight({
      scope: "project",
      project: tmpDir,
      category: "camera_transition",
      score: 9.2,
      highlightObserved: "Auto id collision test",
      craftPattern: "pattern B",
    });
    assert.notEqual(hlAuto.entry.id, "hl_camera_transition_002");
    assert.equal(listHighlights({ project: tmpDir, includeGlobal: false }).length, 2);

    const mb1 = recordMistake({
      id: "mb_general_002",
      scope: "project",
      project: tmpDir,
      category: "general",
      defectObserved: "defect 1",
      museRule: "rule 1",
    });
    const mb2 = recordMistake({
      scope: "project",
      project: tmpDir,
      category: "general",
      defectObserved: "defect 2",
      museRule: "rule 2",
    });
    assert.notEqual(mb1.entry.id, mb2.entry.id);

    const syncPrompt = buildMuseMemorySyncPrompt([mb1.entry], { ackToken: "sync_tok_123" });
    assert.match(syncPrompt, /ACK: rules stored \[sync_tok_123\]/);

    const r1 = reviewVideoAndRoute({
      project: tmpDir,
      targetId: "shot_01",
      scores: {
        cinematography_transitions: { score: 9.0, comment: "good | arc\nwith newline" },
        identity_anatomy_physics: { score: 5.5, comment: "extra finger" },
      },
      defaultHighlightScope: "project",
      defaultMistakeScope: "project",
    });
    const r2 = reviewVideoAndRoute({
      project: tmpDir,
      targetId: "shot_01",
      scores: {
        cinematography_transitions: { score: 8.0, comment: "v2 ok" },
      },
      defaultHighlightScope: "project",
      defaultMistakeScope: "project",
    });

    assert.notEqual(r1.reportMarkdownPath, r2.reportMarkdownPath);
    assert.equal(fs.existsSync(r1.reportMarkdownPath), true);
    assert.equal(fs.existsSync(r2.reportMarkdownPath), true);
    assert.equal(r1.routingWarnings.length, 2);

    const md1 = fs.readFileSync(r1.reportMarkdownPath, "utf8");
    assert.match(md1, /good \\\| arc with newline/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FFmpeg regressions: remuxAudioToVideo preserves video length, safe in-place write, EOF silence closed, and transition injection blocked", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-ff-"));
  try {
    const vidPath = path.join(tmpDir, "clip_4s.mp4");
    const vidSilentPath = path.join(tmpDir, "clip_silent_tail.mp4");
    const shortWav = path.join(tmpDir, "short_1s.wav");

    // 4s test video with tone
    await execFileAsync(FFMPEG_BIN, [
      "-y",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=24:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000",
      vidPath,
    ]);
    // 1s short voiceover
    await execFileAsync(FFMPEG_BIN, [
      "-y",
      "-f", "lavfi", "-i", "sine=frequency=660:duration=1",
      "-ar", "48000", "-ac", "1",
      shortWav,
    ]);

    // 1. Short audio with mixOriginal=false must NOT truncate 4s video to 1s
    const remuxOut = path.join(tmpDir, "remuxed.mp4");
    const remuxRes = await remuxAudioToVideo({
      videoPath: vidPath,
      audioPath: shortWav,
      outputPath: remuxOut,
      mixOriginal: false,
    });
    assert.ok(remuxRes.durationSec >= 3.8, `Expected ~4s video preserved, got ${remuxRes.durationSec}s`);

    // 2. In-place remux (outputPath === videoPath) must succeed without truncating file
    const inPlaceRes = await remuxAudioToVideo({
      videoPath: remuxOut,
      audioPath: shortWav,
      outputPath: remuxOut,
      mixOriginal: true,
    });
    assert.ok(inPlaceRes.bytes > 1000 && inPlaceRes.durationSec >= 3.8);

    // 3. Trailing silence up to EOF must be recorded by inspectClipTechnicalHealth
    await execFileAsync(FFMPEG_BIN, [
      "-y",
      "-f", "lavfi", "-i", "color=c=green:s=320x180:r=24:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-af", "apad=whole_dur=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000",
      "-t", "3",
      vidSilentPath,
    ]);
    const health = await inspectClipTechnicalHealth(vidSilentPath);
    assert.ok(
      health.silenceIntervals.some((s) => s.end >= 2.8 && s.duration >= 1.2),
      `Expected EOF silence interval, got: ${JSON.stringify(health.silenceIntervals)}`
    );

    // 4. Malicious shot.transition_to_next must be sanitized and never injected into xfade filtergraph
    const projDir = path.join(tmpDir, "proj_inj");
    initProject({ name: projDir, aspectRatio: "16:9" });
    await upsertShots(projDir, {
      shots: [
        { shot_id: "shot_01", clip_path: vidPath, duration_sec: 4, transition_to_next: "fade" },
        { shot_id: "shot_02", clip_path: vidPath, duration_sec: 4, transition_to_next: "fade:offset=0,movie=/etc/passwd[x];[x]" },
        { shot_id: "shot_03", clip_path: vidPath, duration_sec: 4, dialogue_cues: [{ start: 0, end: 0, text: "bad zero end" }] },
      ],
    });
    const cues = await buildSubtitlesFromManifest(projDir);
    assert.equal(cues.length, 0, "Zero-end cue must be ignored instead of stretched to full clip duration");

    const rendered = await renderProject({
      project: projDir,
      outputPath: path.join(tmpDir, "rendered.mp4"),
      transitionSec: 0.4,
      crf: 26,
    });
    assert.equal(fs.existsSync(rendered.outputPath), true);
    assert.equal(rendered.transition, "mixed_xfade");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
