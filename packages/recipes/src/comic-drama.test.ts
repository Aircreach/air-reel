import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { err, ok, parseProjectId } from "@aircreach/air-reel-core";
import { projectCharacters, projectScenes } from "@aircreach/air-reel-domain";
import {
  defaultMapError,
  type SuspendedProviderContract,
} from "@aircreach/air-reel-engine";
import { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import {
  flattenComicDramaScript,
  parseComicDramaScript,
  runComicDramaRecipe,
  type ComicDramaScript,
  type GeneratedPorts,
} from "./index.js";

const clone = (v: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(v)) as Record<string, unknown>;

const script = (projectId: string): ComicDramaScript => ({
  projectId,
  title: "雨巷漫剧",
  seed: "comic-seed",
  variants: [{
    name: "square", width: 1080, height: 1080,
    subtitle: { bottomPermille: 120, sidePermille: 80, fontPermille: 30 },
  }],
  budget: { quotaUnits: 100 },
  characters: [
    {
      id: "lin", name: "小林", voice: "zh-CN-XiaoxiaoNeural",
      promptTemplate: "水彩漫剧风，短发少女红色围巾，{prompt}", negativePrompt: "多余手指，文字",
    },
    {
      id: "zhou", name: "老周", voice: "zh-CN-YunxiNeural", rate: "-5%",
      promptTemplate: "水彩漫剧风，灰发老者，{prompt}", negativePrompt: "年轻化",
    },
  ],
  episodes: [{
    id: "ep1", title: "第一集",
    acts: [{
      id: "act1", title: "雨巷相遇",
      shots: [
        {
          id: "shot1", title: "雨巷",
          visual: {
            kind: "generation", prompt: "小林撑伞走进雨巷，老周在巷口等她",
            mediaKind: "video", characterIds: ["lin", "zhou"], keyframe: true,
          },
          lines: [
            { speaker: "lin", text: "周伯，你怎么在这里？" },
            { speaker: "zhou", text: "等你很久了，伞拿好。" },
          ],
        },
        {
          id: "shot2", title: "特写",
          visual: {
            kind: "generation", prompt: "小林回头特写，雨滴滑落伞沿",
            mediaKind: "image", characterIds: ["lin"], keyframe: false,
          },
          lines: [{ speaker: "lin", text: "那我们走吧。" }],
        },
      ],
    }],
  }],
});

const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1920,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test" },
  },
  capabilities: [], determinism: "generative", fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};

test("漫剧剧本校验：未定义角色说台词/出镜、缺音色、重复 id、空镜头拒绝", () => {
  assert.ok(parseComicDramaScript(script("demo")).ok);
  const ghost = clone(script("demo"));
  const episodes = ghost["episodes"] as Record<string, unknown>[];
  const acts = (episodes[0] as Record<string, unknown>)["acts"] as Record<string, unknown>[];
  const shots = (acts[0] as Record<string, unknown>)["shots"] as Record<string, unknown>[];
  (shots[0] as Record<string, unknown>)["lines"] = [{ speaker: "ghost", text: "台词" }];
  const ghostResult = parseComicDramaScript(ghost);
  assert.equal(ghostResult.ok, false);
  if (!ghostResult.ok) assert.match(ghostResult.error.message, /未定义角色说台词/);

  const noVoice = clone(script("demo"));
  delete ((noVoice["characters"] as Record<string, unknown>[])[0] as Record<string, unknown>)["voice"];
  assert.equal(parseComicDramaScript(noVoice).ok, false);

  const dup = clone(script("demo"));
  (dup["characters"] as unknown[]).push((dup["characters"] as unknown[])[0]);
  assert.equal(parseComicDramaScript(dup).ok, false);

  const emptyShot = clone(script("demo"));
  const eActs = ((emptyShot["episodes"] as Record<string, unknown>[])[0] as Record<string, unknown>)["acts"] as Record<string, unknown>[];
  ((eActs[0] as Record<string, unknown>)["shots"] as Record<string, unknown>[])[0] = {
    id: "shot1", visual: { kind: "code" }, lines: [],
  };
  assert.equal(parseComicDramaScript(emptyShot).ok, false);
});

test("摊平：每句一场景、镜头生成组、说话人字幕、竖屏缺省", () => {
  const { generated, dialogue } = flattenComicDramaScript(script("demo"));
  assert.equal(generated.canvas?.width, 720);
  assert.equal(generated.canvas?.height, 1280);
  assert.equal(generated.scenes.length, 3);
  assert.equal(generated.scenes[0]?.id, "ep1.act1.shot1.1");
  assert.equal(generated.scenes[0]?.subtitle, "小林：周伯，你怎么在这里？");
  assert.equal(generated.scenes[1]?.speaker?.voice, "zh-CN-YunxiNeural");
  assert.equal(generated.scenes[0]?.generation?.groupId, "ep1.act1.shot1");
  assert.equal(generated.scenes[1]?.generation?.groupId, "ep1.act1.shot1");
  assert.deepEqual(
    dialogue.speakers.map((s) => [s.id, s.lines]),
    [["lin", 2], ["zhou", 1]],
  );
});

test("漫剧端到端（假端口）：多音色配音、生成组单履约、关键帧先批、双规格", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-comic-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const voices: (string | undefined)[] = [];
    const driven: string[] = [];
    const ports: GeneratedPorts = {
      narration: {
        id: "fake-tts", version: "test-1",
        caps: {
          mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1,
          rights: "commercial-confirmed",
          license: { class: "permissive", note: "test" },
        },
        capabilities: [], determinism: "seeded", fulfillment: "automatic-api",
        estimateCost: () => ({ currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 }),
        healthCheck: async () => ({ kind: "healthy" as const }),
        mapError: defaultMapError,
        execute: async (request) => {
          if (request.kind !== "narration") {
            return err({ kind: "validation", message: `fake-tts 只支持 narration，收到 ${request.kind}` });
          }
          voices.push(request.voice);
          return ok({
            kind: "narration" as const,
            bytes: new TextEncoder().encode(`audio:${request.voice}:${request.text}`),
            mediaType: "audio/mpeg",
            wordBoundaries: [{ text: request.text, offsetTicks: 0, durationTicks: 120000 }],
            attempts: 1,
            cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
            provenance: {
              source: "fake-tts", license: "test", rights: "commercial-confirmed" as const,
              generator: "fake-tts",
              params: { voice: request.voice ?? "" },
              cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
            },
          });
        },
      },
      render: async (_id, outputName, options) => ok({
        outputPath: join(root, outputName), qaPass: true,
        qaVerdicts: { pass: true, verdicts: [] },
        executed: ["concat", "qa"], cached: [],
        finalHash: "e".repeat(64), durationTicks: 1440000,
        providerId: "ffmpeg", sceneProviders: [], variant: options.variant,
      }),
      probeDurationSeconds: async () => ok(4),
      generationProviders: [fakeChat],
      fulfillmentDriver: async (request) => {
        driven.push(`${request.sceneId}:${request.stage}:${request.durationTicks}`);
        return ok({
          bytes: new TextEncoder().encode(`gen:${request.sceneId}:${request.stage}`),
          mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
          cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 500 },
        });
      },
      now: () => 3_000_000,
    };
    const report = await runComicDramaRecipe(
      store, bus, script("comic-demo"), ports, { author: "air", approver: "reviewer" });
    assert.ok(report.ok, report.ok ? "" : report.error.message);
    assert.equal(report.value.result.status, "completed");
    if (report.value.result.status !== "completed") return;
    // 多音色：每句按角色音色合成（小林/老周/小林）
    assert.deepEqual(voices, [
      "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-XiaoxiaoNeural",
    ]);
    // 生成组单履约：shot1 两句只发 keyframe+visual 各一单，时长=组总时长
    // （每句 4s 量化+1帧=484000 tick，两句组=968000）
    assert.deepEqual(driven, [
      "ep1.act1.shot1.1:keyframe:968000",
      "ep1.act1.shot1.1:visual:968000",
      "ep1.act1.shot2.1:visual:484000",
    ]);
    assert.deepEqual(report.value.result.renders.map((r) => r.variant), [null, "square"]);
    const projectId = parseProjectId("comic-demo");
    assert.ok(projectId.ok);
    const state = await bus.state(projectId.value);
    assert.ok(state.ok);
    const scenes = projectScenes(state.value);
    assert.ok(scenes.ok);
    // 同镜头两句共享同一生成素材，说话人结构化标注在场景上
    assert.equal(scenes.value[0]?.visualAsset, scenes.value[1]?.visualAsset);
    assert.equal(scenes.value[1]?.speaker?.name, "老周");
    const characters = projectCharacters(state.value);
    assert.ok(characters.ok);
    assert.equal(characters.value[0]?.voice, "zh-CN-XiaoxiaoNeural");
    const ledger = await store.readLedger(projectId.value);
    assert.ok(ledger.ok);
    assert.equal(ledger.value.filter((e) => e.actionKind === "narration").length, 3);
    assert.equal(
      ledger.value.filter((e) => e.actionKind.startsWith("generation-")).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
