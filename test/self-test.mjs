import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const STUDIO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

async function generateSyntheticClip(outFile, color, freq) {
  await execFileAsync("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=720x1280:d=1.5:r=24`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=1.5`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    outFile,
  ]);
}

async function run() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "muse-studio-selftest-"));
  const projectsRoot = path.join(tmpBase, "projects");
  const profilesRoot = path.join(tmpBase, "profiles");
  const logsRoot = path.join(tmpBase, "logs");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(STUDIO_ROOT, "src", "mcp-server.mjs")],
    env: {
      ...process.env,
      MUSE_STUDIO_PROJECTS_ROOT: projectsRoot,
      MUSE_STUDIO_PROFILES_ROOT: profilesRoot,
      MUSE_STUDIO_LOGS_ROOT: logsRoot,
    },
  });

  const client = new Client({ name: "muse-studio-selftest", version: "1.0.0" });
  await client.connect(transport);

  try {
    // 1. Verify MCP tool discovery
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    const expected = [
      "muse1_character",
      "muse2_video",
      "muse3_edit",
      "muse_dispatch",
      "studio_add_slot",
      "studio_check_session",
      "studio_configure_slot",
      "studio_extract_last_frame",
      "studio_get_project",
      "studio_init_project",
      "studio_remove_slot",
      "studio_render",
      "studio_status",
      "studio_update_bible",
      "studio_update_manifest",
    ];
    for (const toolName of expected) {
      assert.ok(names.includes(toolName), `Missing MCP tool: ${toolName}`);
    }
    console.log(`[PASS] MCP handshake & ${names.length} tools verified.`);

    // 2. Verify studio_status & dynamic unlimited slot add/remove
    const statusRes = await client.callTool({ name: "studio_status", arguments: {} });
    const statusData = JSON.parse(statusRes.content[0].text);
    assert.equal(statusData.slots.length, 3);
    assert.deepEqual(
      statusData.slots.map((s) => s.slotId),
      ["muse1", "muse2", "muse3"]
    );
    await client.callTool({
      name: "studio_add_slot",
      arguments: {
        slot: "muse4",
        email: "extra@example.com",
        role: "video_generation",
        label: "视频副产线",
      },
    });
    const statusAfterAdd = JSON.parse((await client.callTool({ name: "studio_status", arguments: {} })).content[0].text);
    assert.equal(statusAfterAdd.slots.length, 4);
    assert.ok(statusAfterAdd.slots.some((s) => s.slotId === "muse4"));
    await client.callTool({ name: "studio_remove_slot", arguments: { slot: "muse4" } });
    const statusAfterDel = JSON.parse((await client.callTool({ name: "studio_status", arguments: {} })).content[0].text);
    assert.equal(statusAfterDel.slots.length, 3);
    console.log("[PASS] Dynamic unlimited slot add/remove verified.");

    // 2b. Security & validation regression checks (prototype keys, invalid proxy scheme)
    const protoRes = await client.callTool({
      name: "studio_add_slot",
      arguments: { slot: "__proto__", email: "bad@example.com" },
    });
    assert.equal(protoRes.isError, true, "Expected __proto__ slotId to be rejected");

    const ctorRes = await client.callTool({
      name: "studio_configure_slot",
      arguments: { slot: "constructor", email: "bad@example.com" },
    });
    assert.equal(ctorRes.isError, true, "Expected constructor slotId to be rejected");

    const badProxyRes = await client.callTool({
      name: "studio_configure_slot",
      arguments: { slot: "muse1", proxy: "file:///etc/passwd" },
    });
    assert.equal(badProxyRes.isError, true, "Expected non-HTTP/SOCKS proxy scheme to be rejected");
    console.log("[PASS] Security validation (prototype keys + proxy scheme allowlist) verified.");

    // 3. Initialize project + update character bible
    const initRes = await client.callTool({
      name: "studio_init_project",
      arguments: {
        name: "cyber-night-test",
        title: "Cyberpunk Night Market",
        aspect_ratio: "9:16",
        target_fps: 30,
        synopsis: "Automated self-test project",
      },
    });
    const initData = JSON.parse(initRes.content[0].text);
    assert.ok(fs.existsSync(initData.biblePath));
    assert.ok(fs.existsSync(initData.manifestPath));

    await client.callTool({
      name: "studio_update_bible",
      arguments: {
        project: "cyber-night-test",
        style_guardrails: "16mm film grain, neon rain, photorealistic",
        character: {
          id: "hero_lin",
          name: "Lin",
          appearance: "Young woman, short black hair",
          wardrobe: "Olive rain jacket",
          reference_images: ["/tmp/front.png"],
        },
      },
    });
    await client.callTool({
      name: "studio_update_bible",
      arguments: {
        project: "cyber-night-test",
        character: {
          id: "hero_lin",
          reference_images: ["/tmp/side.png", "/tmp/front.png"],
        },
      },
    });
    const projState = JSON.parse(
      (await client.callTool({ name: "studio_get_project", arguments: { project: "cyber-night-test" } })).content[0].text
    );
    assert.deepEqual(projState.bible.characters[0].reference_images, ["/tmp/front.png", "/tmp/side.png"]);
    console.log("[PASS] Project init & character-bible reference deduplicated merge verified.");

    // 3b. Concurrent manifest writes must never clobber each other
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        client.callTool({
          name: "studio_update_manifest",
          arguments: {
            project: "cyber-night-test",
            shots: [{ shot_id: `concurrent_${idx + 1}`, order_index: idx + 10, status: "pending" }],
          },
        })
      )
    );
    const afterConcurrent = JSON.parse(
      (await client.callTool({ name: "studio_get_project", arguments: { project: "cyber-night-test" } })).content[0].text
    );
    assert.equal(afterConcurrent.manifest.shots.length, 8, "Concurrent manifest writes lost shots");
    console.log("[PASS] 8 concurrent manifest writes preserved with zero data loss.");

    // 4. Generate 2 synthetic 720p vertical clips, test extract_last_frame + manifest + studio_render
    const clip1 = path.join(initData.projectDir, "assets", "clips", "shot_01.mp4");
    const clip2 = path.join(initData.projectDir, "assets", "clips", "shot_02.mp4");
    await generateSyntheticClip(clip1, "0x102040", 440);
    await generateSyntheticClip(clip2, "0x401020", 520);

    const frameRes = await client.callTool({
      name: "studio_extract_last_frame",
      arguments: {
        video_path: clip1,
        output_image_path: path.join(initData.projectDir, "assets", "frames", "shot_01_last.png"),
      },
    });
    const frameData = JSON.parse(frameRes.content[0].text);
    assert.ok(fs.existsSync(frameData.framePath));
    assert.ok(frameData.bytes > 1000);
    console.log(`[PASS] studio_extract_last_frame extracted ${frameData.bytes} bytes PNG.`);

    await client.callTool({
      name: "studio_update_manifest",
      arguments: {
        project: "cyber-night-test",
        shots: [
          { shot_id: "shot_01", order_index: 1, clip_path: clip1, last_frame_path: frameData.framePath, status: "done" },
          { shot_id: "shot_02", order_index: 2, clip_path: clip2, status: "done" },
        ],
      },
    });

    const renderRes = await client.callTool({
      name: "studio_render",
      arguments: {
        project: "cyber-night-test",
        aspect_ratio: "9:16",
        fps: 30,
      },
    });
    const renderData = JSON.parse(renderRes.content[0].text);
    assert.ok(fs.existsSync(renderData.outputPath));
    assert.equal(renderData.resolution, "1080x1920");
    assert.equal(renderData.clipCount, 2);
    assert.ok(renderData.durationSec >= 2.8, `Expected >=2.8s duration, got ${renderData.durationSec}`);
    console.log(
      `[PASS] studio_render concatenated 2 clips -> ${renderData.resolution}, ${renderData.durationSec}s, ${renderData.bytes} bytes.`
    );

    console.log("\nALL MUSE STUDIO SELF-TESTS PASSED.");
  } finally {
    await client.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
