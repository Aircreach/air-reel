// service 拆分结构执法（ADR-016）：消灭的错误类别 = 上帝模块回潮——
// 业务逻辑悄悄长回 service.ts 门面、职责模块被合并/删除、兄弟模块
// 互相 import 成环、共享状态（任务登记/幂等）复制出第二份。
// 行为正确性由既有 service/generation/audit 等测试证明，本文件只执法结构。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AirReelService } from "./service.js";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const readSrc = (rel: string): string => readFileSync(join(srcDir, rel), "utf8");
const MODULES = ["shared", "queries", "proposals", "render-jobs", "generation", "recipes"] as const;

test("结构：service.ts 只剩门面组装（行数上限，逻辑回潮即红）", () => {
  const facade = readSrc("service.ts");
  const lines = facade.split("\n").length;
  // 当前 241 行；上限留转发新方法的余量，业务实现长回门面必然超限。
  assert.ok(lines <= 300, `service.ts ${lines} 行 > 300：业务逻辑疑似回潮门面`);
  // 门面不持有共享状态、不实现幂等/revision 校验。
  for (const banned of ["controllers", "jobPromises", "renderActive", "withProjectLock", "readIdempotency"]) {
    assert.ok(!facade.includes(banned), `service.ts 不许出现 ${banned}（共享状态/语义归模块）`);
  }
});

test("结构：六职责模块齐全且兄弟互不 import（只经 shared 与构造注入）", () => {
  for (const name of MODULES) {
    const source = readSrc(join("service", `${name}.ts`));
    assert.ok(source.length > 0, `service/${name}.ts 存在`);
    // 文件头职责/禁止声明（docs/02 同级）。
    assert.ok(source.startsWith(`// service/${name}`), `service/${name}.ts 文件头职责声明`);
    assert.ok(source.includes("禁止"), `service/${name}.ts 文件头禁止声明`);
    const siblingImports = [...source.matchAll(/from\s+"\.\/([\w-]+)\.js"/g)]
      .map((m) => m[1])
      .filter((dep) => dep !== "shared");
    assert.deepEqual(siblingImports, [], `service/${name}.ts 不许 import 兄弟模块: ${siblingImports}`);
  }
});

test("结构：共享状态与幂等语义唯一持有者（不复制第二份）", () => {
  const all = [
    ["service.ts", readSrc("service.ts")],
    ...MODULES.map((name) => [`service/${name}.ts`, readSrc(join("service", `${name}.ts`))] as const),
  ] as const;
  const ownersOf = (needle: string): string[] =>
    all.filter(([, source]) => source.includes(needle)).map(([file]) => file);
  // 任务登记/并发槽只在 render-jobs。
  for (const needle of ["new Map<string, AbortController>()", "renderWaiters", "acquireRenderSlot"]) {
    assert.deepEqual(ownersOf(needle), ["service/render-jobs.ts"], needle);
  }
  // 幂等执行与 revision 校验只在 shared 的 ServiceContext 实现一份。
  assert.deepEqual(ownersOf("async idempotent("), ["service/shared.ts"]);
  assert.deepEqual(ownersOf("async checkRevision("), ["service/shared.ts"]);
  assert.deepEqual(ownersOf("class ServiceContext"), ["service/shared.ts"]);
});

test("结构：门面方法齐全（公开工具面不因拆分缺项）", () => {
  const methods = [
    "status", "preview", "timeline", "transcript", "qa", "costReport", "proposalDiff",
    "createProject", "propose", "approve", "apply", "reject", "editPropose",
    "render", "cancel", "waitJob",
    "sweepFulfillments", "fulfillments", "requestGeneration", "deliverFulfillment",
    "rejectFulfillment", "cancelFulfillment", "keyframePropose", "runRecipe",
  ] as const;
  for (const method of methods) {
    assert.equal(
      typeof Reflect.get(AirReelService.prototype, method),
      "function",
      `AirReelService.${method} 存在`,
    );
  }
});
