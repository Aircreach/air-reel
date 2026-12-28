// 执法：依赖方向、深路径 import、any、内核禁令（docs/03 执法节）。
// 无执法，模式清单会烂——禁令进脚本，不靠自觉。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const allowed = {
  core: [],
  domain: ["core"],
  engine: ["core", "domain"],
  platform: ["core", "domain", "engine"],
  "providers-hyperframes": ["core", "engine"],
  "providers-edge-tts": ["core", "engine"],
  cli: ["core", "domain", "engine", "platform", "providers-hyperframes", "providers-edge-tts"],
};
const violations = [];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

for (const [pkg, deps] of Object.entries(allowed)) {
  const srcDir = join(root, "packages", pkg, "src");
  for (const file of walk(srcDir).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(file, "utf8");
    const rel = file.slice(root.length);
    for (const match of text.matchAll(/from\s+"([^"]+)"/g)) {
      const spec = match[1];
      if (spec.startsWith("@aircreach/air-reel-")) {
        const target = spec.replace("@aircreach/air-reel-", "");
        if (target.includes("/")) violations.push(`${rel}: 深路径 import ${spec}`);
        else if (!deps.includes(target)) violations.push(`${rel}: 跨层/非法依赖 ${pkg} -> ${target}`);
      }
    }
    if (/:\s*any\b|<any>|\bas any\b/.test(text)) violations.push(`${rel}: 禁止 any`);
    if (pkg === "core" && !file.endsWith(".test.ts")) {
      if (/new Date|Date\.now|Math\.random|process\.env|from "node:/.test(text)) {
        violations.push(`${rel}: 内核禁止 Date/未播种随机/环境/Node IO`);
      }
    }
    if (pkg === "domain" && !file.endsWith(".test.ts") && /from "node:/.test(text)) {
      violations.push(`${rel}: 领域层零 IO，禁止 node: import`);
    }
    if (/Muse/i.test(text) && pkg !== "cli") {
      violations.push(`${rel}: 平台代码不许出现 Muse 字样（docs/08 薄判据）`);
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
console.log("边界检查通过：依赖方向/深路径/any/内核禁令/领域零IO");
