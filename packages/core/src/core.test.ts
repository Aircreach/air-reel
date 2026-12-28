import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalEncode,
  deriveSeed,
  frameRate,
  frameToTick,
  hashJson,
  interval,
  intervalIntersect,
  intervalSubtract,
  intervalUnion,
  invalidatedBy,
  keyframeSignal,
  linear,
  parseSeed,
  quantizeUpToFrame,
  samplesToTick,
  sampleCount,
  sampleRate,
  sha256Hex,
  tick,
  topologicalOrder,
  type Tick,
} from "./index.js";

// 确定性伪随机（属性测试可复现，不用未播种随机）
const prng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
};

test("sha256 已知向量", () => {
  const enc = new TextEncoder();
  assert.equal(
    sha256Hex(enc.encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    sha256Hex(enc.encode("")),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("标准帧率每帧 tick 整数", () => {
  for (const [num, den] of [[24, 1], [25, 1], [30, 1], [50, 1], [60, 1], [30000, 1001], [24000, 1001]] as const) {
    const rate = frameRate(num, den);
    assert.ok(rate.ok);
    assert.ok(Number.isInteger(frameToTick(1, rate.value)));
  }
  assert.equal(frameRate(7, 1).ok, false);
});

test("属性：区间交/并/差代数律", () => {
  const rand = prng(42);
  for (let i = 0; i < 500; i++) {
    const mk = () => {
      const a = Math.floor(rand() * 1000);
      const b = a + Math.floor(rand() * 1000);
      const r = interval(a as Tick, b as Tick);
      assert.ok(r.ok);
      return r.value;
    };
    const a = mk();
    const b = mk();
    // 交交换律
    assert.deepEqual(intervalIntersect(a, b), intervalIntersect(b, a));
    // 并交换律
    assert.deepEqual(intervalUnion(a, b), intervalUnion(b, a));
    // a\b 与 b 不交，且 (a\b) ∪ (a∩b) 长度 = |a|
    const diff = intervalSubtract(a, b);
    for (const d of diff) assert.equal(intervalIntersect(d, b), null);
    const inter = intervalIntersect(a, b);
    const total =
      diff.reduce((s, d) => s + (d.end - d.start), 0) + (inter ? inter.end - inter.start : 0);
    assert.equal(total, a.end - a.start);
  }
});

test("属性：规范编码与键序无关、拒绝浮点", () => {
  const rand = prng(7);
  for (let i = 0; i < 200; i++) {
    const entries = Array.from({ length: 6 }, (_, k) => [`k${k}`, Math.floor(rand() * 100)] as const);
    const a = Object.fromEntries(entries);
    const b = Object.fromEntries([...entries].reverse());
    assert.equal(canonicalEncode(a), canonicalEncode(b));
    assert.equal(hashJson(a), hashJson(b));
  }
  assert.throws(() => canonicalEncode({ x: 1.5 }));
});

test("音频量化：向上取整、误差有界", () => {
  const rate = sampleRate(48000);
  assert.ok(rate.ok);
  const rand = prng(9);
  for (let i = 0; i < 200; i++) {
    const samples = sampleCount(Math.floor(rand() * 48000 * 10));
    assert.ok(samples.ok);
    const q = samplesToTick(samples.value, rate.value);
    // tick 时刻不早于采样时刻，误差小于 1 tick 对应的采样数
    assert.ok(q.errorNumerator >= 0);
    assert.ok(q.errorNumerator < rate.value);
    assert.ok(q.tick * rate.value >= samples.value * 120000);
  }
});

test("量化到帧网格幂等", () => {
  const rate = frameRate(30, 1);
  assert.ok(rate.ok);
  const t = tick(123456);
  assert.ok(t.ok);
  const q = quantizeUpToFrame(t.value, rate.value);
  assert.equal(quantizeUpToFrame(q, rate.value), q);
  assert.ok(q >= t.value);
});

test("graph：拓扑与失效传播", () => {
  const nodes = [
    { id: "a", dependsOn: [] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["b"] },
    { id: "d", dependsOn: [] },
  ] as const;
  const order = topologicalOrder(nodes);
  assert.ok(order.ok);
  assert.ok(order.value.indexOf("a") < order.value.indexOf("b"));
  assert.ok(order.value.indexOf("b") < order.value.indexOf("c"));
  assert.deepEqual([...invalidatedBy(nodes, new Set(["a"]))].sort(), ["a", "b", "c"]);
  assert.equal(topologicalOrder([{ id: "x", dependsOn: ["x"] }]).ok, false);
});

test("signal：关键帧插值与钳制", () => {
  const s = keyframeSignal([
    { at: 0 as Tick, value: 0, easing: linear },
    { at: 120000 as Tick, value: 10, easing: linear },
  ]);
  assert.equal(s.sample(0 as Tick), 0);
  assert.equal(s.sample(60000 as Tick), 5);
  assert.equal(s.sample(999999 as Tick), 10);
});

test("种子派生确定性", () => {
  const parent = parseSeed("root-seed");
  assert.ok(parent.ok);
  assert.equal(deriveSeed(parent.value, "scene-1"), deriveSeed(parent.value, "scene-1"));
  assert.notEqual(deriveSeed(parent.value, "scene-1"), deriveSeed(parent.value, "scene-2"));
});
