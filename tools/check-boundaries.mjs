// 执法：依赖方向、深路径 import、any、内核禁令（docs/03 执法节）、
// studio→domain 只读跨层边白名单（docs/01/02）、package.json 依赖一致性。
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
  "providers-remotion": ["core", "engine"],
  recipes: ["core", "domain", "engine", "platform"],
  studio: ["core", "domain", "platform", "recipes"],
  cli: [
    "core",
    "domain",
    "engine",
    "platform",
    "providers-hyperframes",
    "providers-edge-tts",
    "providers-remotion",
    "recipes",
    "studio",
  ],
};
// studio 读可直达 domain 读模型，写经总线：值 import 只许读投影白名单，
// 类型 import 不限（类型不产生运行时写能力）。docs/02 登记，改白名单先改 docs。
const STUDIO_DOMAIN_READ_MODEL = new Set([
  "projectTimeline",
  "projectSubtitles",
  "projectScenes",
  "projectVariant",
  "listVariants",
  "resolveOpinions",
]);
const violations = [];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

// 解析 import 语句（含多行）：返回 {spec, typeOnly, names}
function parseImports(text) {
  const out = [];
  const pattern = /import\s+(type\s+)?(?:\{([^}]*)\}|[\w*]+(?:\s*,\s*\{([^}]*)\})?)?\s*from\s+"([^"]+)"/g;
  for (const match of text.matchAll(pattern)) {
    const typeOnly = match[1] !== undefined;
    const namesRaw = match[2] ?? match[3] ?? "";
    const names = namesRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((s) => {
        const typePrefixed = s.startsWith("type ");
        const name = s.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        return { name, typeOnly: typePrefixed };
      });
    out.push({ spec: match[4], typeOnly, names });
  }
  return out;
}

for (const [pkg, deps] of Object.entries(allowed)) {
  const srcDir = join(root, "packages", pkg, "src");
  for (const file of walk(srcDir).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(file, "utf8");
    const rel = file.slice(root.length);
    for (const imp of parseImports(text)) {
      const spec = imp.spec;
      if (!spec.startsWith("@aircreach/air-reel-")) continue;
      const target = spec.replace("@aircreach/air-reel-", "");
      if (target.includes("/")) {
        violations.push(`${rel}: 深路径 import ${spec}`);
        continue;
      }
      if (!deps.includes(target)) {
        violations.push(`${rel}: 跨层/非法依赖 ${pkg} -> ${target}`);
        continue;
      }
      if (pkg === "studio" && target === "domain" && !imp.typeOnly) {
        for (const { name, typeOnly } of imp.names) {
          if (!typeOnly && !STUDIO_DOMAIN_READ_MODEL.has(name)) {
            violations.push(
              `${rel}: studio→domain 只读白名单外的值 import: ${name}（写经总线，docs/02）`,
            );
          }
        }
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
  // package.json 声明依赖必须与允许图一致（防声明了却没执法、或偷偷加依赖）
  const pkgJson = JSON.parse(readFileSync(join(root, "packages", pkg, "package.json"), "utf8"));
  const declared = Object.keys(pkgJson.dependencies ?? {})
    .filter((d) => d.startsWith("@aircreach/air-reel-"))
    .map((d) => d.replace("@aircreach/air-reel-", ""));
  for (const dep of declared) {
    if (!deps.includes(dep)) {
      violations.push(`packages/${pkg}/package.json: 声明依赖 ${dep} 不在允许图内`);
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
console.log("边界检查通过：依赖方向/深路径/any/内核禁令/领域零IO/studio只读白名单");
