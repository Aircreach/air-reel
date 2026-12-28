// 执法：依赖方向、深路径 import、相对路径跨包逃逸、any、内核禁令
// （docs/03 执法节）、studio→domain 只读跨层边白名单（docs/01/02）、
// package.json 依赖一致性、包级循环依赖、平台零 Muse 字样（无豁免）。
// 无执法，模式清单会烂——禁令进脚本，不靠自觉。
// 用法：node tools/check-boundaries.mjs [root]（root 缺省仓库根；
// 负例自测以 fixture 目录为 root 调用，见 platform audit3 测试）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const root = process.argv[2]
  ? resolve(process.argv[2])
  : new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const allowed = {
  core: [],
  domain: ["core"],
  engine: ["core", "domain"],
  platform: ["core", "domain", "engine"],
  "providers-hyperframes": ["core", "engine"],
  "providers-edge-tts": ["core", "engine"],
  "providers-remotion": ["core", "engine"],
  "providers-ffmpeg": ["core", "engine"],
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
    "providers-ffmpeg",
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
// 包级实际依赖图（循环检测）：pkg -> Set(目标包)
const graph = new Map(Object.keys(allowed).map((pkg) => [pkg, new Set()]));

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/**
 * 解析全部模块引用（单/双引号全覆盖）：
 * - import ... from "x" / 'x'（含多行、type 前缀、命名清单）
 * - 副作用 import "x"
 * - export ... from "x"
 * - 动态 import("x") / import('x')
 * 返回 {spec, typeOnly, names, kind}
 */
function parseImports(text) {
  const out = [];
  const fromPattern =
    /\b(import|export)\s+(type\s+)?(?:\{([^}]*)\}|[\w*]+(?:\s*,\s*\{([^}]*)\})?)?\s*from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(fromPattern)) {
    const typeOnly = match[2] !== undefined;
    const namesRaw = match[3] ?? match[4] ?? "";
    const names = namesRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((s) => {
        const typePrefixed = s.startsWith("type ");
        const name = s.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        return { name, typeOnly: typePrefixed };
      });
    out.push({ spec: match[5], typeOnly, names, kind: match[1] });
  }
  for (const match of text.matchAll(/\bimport\s+["']([^"']+)["']/g)) {
    out.push({ spec: match[1], typeOnly: false, names: [], kind: "side-effect" });
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    out.push({ spec: match[1], typeOnly: false, names: [], kind: "dynamic" });
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*`([^`$]+)`\s*\)/g)) {
    out.push({ spec: match[1], typeOnly: false, names: [], kind: "dynamic" });
  }
  for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    out.push({ spec: match[1], typeOnly: false, names: [], kind: "require" });
  }
  return out;
}

const ANY_PATTERNS = [
  /:\s*any\b/, // x: any
  /<\s*any\s*[,>]/, // Promise<any> / Map<any, ...>
  /,\s*any\s*>/, // Record<string, any>
  /\bany\[\]/, // any[]
  /\bas any\b/,
  /\bas unknown as\b/, // 双重强转绕过类型
  /\(\s*any\s*\)/, // (any) 参数/断言
];

for (const [pkg, deps] of Object.entries(allowed)) {
  const pkgDir = join(root, "packages", pkg);
  const srcDir = join(pkgDir, "src");
  // composition tsx 同样扫描（remotion 浏览器包不许偷渡依赖/字样）。
  const files = [
    ...walk(srcDir).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx")),
    ...walk(join(pkgDir, "composition")).filter(
      (f) => f.endsWith(".ts") || f.endsWith(".tsx"),
    ),
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const rel = file.slice(root.length + 1);
    for (const imp of parseImports(text)) {
      const spec = imp.spec;
      if (spec.startsWith(".")) {
        // 相对路径跨包逃逸：解析后落入其他包目录即违规（深路径同罪）。
        const resolved = resolve(dirname(file), spec);
        const packagesRoot = join(root, "packages") + sep;
        if (resolved.startsWith(packagesRoot)) {
          const targetPkg = resolved.slice(packagesRoot.length).split(sep)[0];
          if (targetPkg !== pkg) {
            violations.push(
              `${rel}: 相对路径跨包逃逸 ${spec} -> ${targetPkg}（跨包只许公开包名）`,
            );
            if (graph.has(targetPkg)) graph.get(pkg).add(targetPkg);
          }
        } else if (!resolved.startsWith(pkgDir + sep) && resolved !== pkgDir) {
          violations.push(`${rel}: 相对路径逃逸出包目录 ${spec}`);
        }
        continue;
      }
      if (!spec.startsWith("@aircreach/air-reel-")) continue;
      const target = spec.replace("@aircreach/air-reel-", "");
      if (target.includes("/")) {
        violations.push(`${rel}: 深路径 import ${spec}`);
        continue;
      }
      if (graph.has(target)) graph.get(pkg).add(target);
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
    if (ANY_PATTERNS.some((pattern) => pattern.test(text))) {
      violations.push(`${rel}: 禁止 any / as unknown as`);
    }
    const nodeImport = /(?:from\s+|import\s*\(\s*|import\s+)["']node:/.test(text);
    if (pkg === "core" && !file.endsWith(".test.ts")) {
      if (/new Date|Date\.now|Math\.random|process\.env/.test(text) || nodeImport) {
        violations.push(`${rel}: 内核禁止 Date/未播种随机/环境/Node IO`);
      }
    }
    if (pkg === "domain" && !file.endsWith(".test.ts") && nodeImport) {
      violations.push(`${rel}: 领域层零 IO，禁止 node: import`);
    }
    // 平台零 Muse 字样：无 cli 豁免（组合根同样不许，适配层在仓外）。
    if (/Muse/i.test(text)) {
      violations.push(`${rel}: 平台代码不许出现 Muse 字样（docs/08 薄判据）`);
    }
  }
  // package.json 声明依赖必须与允许图一致（防声明了却没执法、或偷偷加依赖）
  const pkgJsonPath = join(pkgDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const declared = Object.keys(pkgJson.dependencies ?? {})
      .filter((d) => d.startsWith("@aircreach/air-reel-"))
      .map((d) => d.replace("@aircreach/air-reel-", ""));
    for (const dep of declared) {
      if (!deps.includes(dep)) {
        violations.push(`packages/${pkg}/package.json: 声明依赖 ${dep} 不在允许图内`);
      }
      if (graph.has(dep)) graph.get(pkg).add(dep);
    }
  }
}

// 包级循环依赖检测（实际 import + 声明依赖构成的图，DFS 找环并报路径）。
{
  const state = new Map(); // pkg -> "visiting" | "done"
  const stack = [];
  const visit = (pkg) => {
    state.set(pkg, "visiting");
    stack.push(pkg);
    for (const target of graph.get(pkg) ?? []) {
      if (state.get(target) === "visiting") {
        const cycle = [...stack.slice(stack.indexOf(target)), target].join(" -> ");
        violations.push(`包级循环依赖: ${cycle}`);
      } else if (!state.has(target)) {
        visit(target);
      }
    }
    stack.pop();
    state.set(pkg, "done");
  };
  for (const pkg of graph.keys()) {
    if (!state.has(pkg)) visit(pkg);
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
console.log(
  "边界检查通过：依赖方向/深路径/相对逃逸/any/内核禁令/领域零IO/studio只读白名单/循环依赖/零Muse字样",
);
