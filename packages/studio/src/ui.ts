// studio UI：服务端渲染 HTML + 原生 JS 增强（ADR-011，零框架零构建）。
// SSR 使状态呈现可被无头浏览器截图/快照直接验证；交互经工具面写总线，
// 部分接受以命令为粒度（复选框），与总线语义对齐。
import type { JsonValue } from "@aircreach/air-reel-core";

type Obj = Record<string, JsonValue>;
const obj = (v: JsonValue | undefined): Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: JsonValue | undefined): readonly JsonValue[] => (Array.isArray(v) ? v : []);
const str = (v: JsonValue | undefined): string => (typeof v === "string" ? v : "");
const num = (v: JsonValue | undefined): number => (typeof v === "number" ? v : 0);
export const escapeHtml = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const mediaUrl = (path: string): string => `/media?path=${encodeURIComponent(path)}`;
const seconds = (ticks: number): string => (ticks / 120000).toFixed(2);

function stateBanners(board: Obj): string {
  return arr(board["states"])
    .map((raw) => {
      const s = obj(raw);
      const kind = str(s["kind"]);
      const progress =
        kind === "rendering"
          ? `<div class="progress"><div style="width:${num(s["total"]) > 0 ? Math.round((num(s["done"]) / num(s["total"])) * 100) : 0}%"></div></div>
             <span>${num(s["done"])}/${num(s["total"])} 动作</span>
             <button data-action="cancel" data-job="${escapeHtml(str(s["jobId"]))}">取消渲染</button>`
          : "";
      return `<section class="banner banner-${escapeHtml(kind)}" data-state="${escapeHtml(kind)}">
        <strong>${escapeHtml(str(s["message"]))}</strong>
        <span class="out">${escapeHtml(str(s["action"]))}</span>${progress}</section>`;
    })
    .join("\n");
}

function sceneCards(board: Obj): string {
  const scenes = arr(board["scenes"]);
  if (scenes.length === 0) {
    return `<p class="empty">暂无分镜。用下方讲解配方脚本生成，或经提案添加结构意见层。</p>`;
  }
  return `<div class="cards">${scenes
    .map((raw, i) => {
      const s = obj(raw);
      return `<article class="card">
        <header><span class="idx">${i + 1}</span><h3>${escapeHtml(str(s["title"]))}</h3>
        <span class="badge">${escapeHtml(str(s["visualKind"]))}</span></header>
        <p class="subtitle">${escapeHtml(str(s["subtitle"]))}</p>
        <p class="narration">${escapeHtml(str(s["narration"]))}</p>
        <footer>${seconds(num(s["durationTicks"]))}s · tick ${num(s["startTick"])}–${num(s["endTick"])}
        ${s["narrationAsset"] ? `· 配音 ${escapeHtml(str(s["narrationAsset"]).slice(0, 8))}…` : "· 无配音"}</footer>
      </article>`;
    })
    .join("\n")}</div>`;
}

function variantTabs(board: Obj, projectId: string): string {
  const current = board["variant"];
  const names: readonly (string | null)[] = [null, ...arr(board["variants"]).map((v) => str(v))];
  const canvas = obj(board["canvas"]);
  const safe = obj(board["subtitleSafeArea"]);
  const tabs = names
    .map((name) => {
      const active = (current === null && name === null) || current === name;
      const href = `/?project=${encodeURIComponent(projectId)}${name ? `&variant=${encodeURIComponent(name)}` : ""}`;
      return `<a class="tab${active ? " active" : ""}" href="${href}">${name ?? "基础规格"}</a>`;
    })
    .join("");
  return `<section class="panel"><h2>规格派生</h2><nav class="tabs">${tabs}</nav>
    <p>画布 ${num(canvas["width"])}×${num(canvas["height"])} · 字幕安全区
    底 ${num(safe["bottomPermille"])}‰ / 侧 ${num(safe["sidePermille"])}‰ / 字号 ${num(safe["fontPermille"])}‰（千分比意见）</p>
    <div class="safearea" style="aspect-ratio:${num(canvas["width"])}/${num(canvas["height"])}">
      <div class="safezone" style="left:${num(safe["sidePermille"]) / 10}%;right:${num(safe["sidePermille"]) / 10}%;bottom:${num(safe["bottomPermille"]) / 10}%">字幕安全区</div>
    </div></section>`;
}

function proposalPanels(board: Obj): string {
  const proposals = arr(board["proposals"]);
  if (proposals.length === 0) {
    return `<section class="panel"><h2>提案 diff</h2><p class="empty">暂无待审提案。Agent 改动永远是提案，在这里逐条审查。</p></section>`;
  }
  return proposals
    .map((raw) => {
      const diff = obj(raw);
      const proposal = obj(diff["proposal"]);
      const pid = str(proposal["id"]);
      const status = str(proposal["status"]);
      const conflict = diff["conflict"];
      const commands = arr(diff["commands"])
        .map((craw) => {
          const c = obj(craw);
          const body = obj(c["body"]);
          const detail =
            str(body["kind"]) === "add-layer"
              ? `加意见层 ${str(body["layerId"])}（强度 ${num(body["strength"])}，键 ${arr(body["opinionKeys"]).map((k) => str(k)).join(", ")}）`
              : `撤意见层 ${str(body["layerId"])}`;
          return `<li><label><input type="checkbox" class="cmd-check" data-proposal="${escapeHtml(pid)}"
            value="${escapeHtml(str(c["id"]))}" checked>
            <code>${escapeHtml(str(c["id"]))}</code> ${escapeHtml(detail)}</label>
            <span class="reason">${escapeHtml(str(c["author"]))}：${escapeHtml(str(c["reason"]))}</span></li>`;
        })
        .join("\n");
      const before = obj(diff["before"]);
      const after = diff["after"] === null ? null : obj(diff["after"]);
      const sheet = (side: Obj | null, label: string): string => {
        if (!side) return `<figure><figcaption>${label}</figcaption><p class="empty">模拟冲突，无改后状态</p></figure>`;
        const path = str(side["contactSheetPath"]);
        const sceneList = arr(side["scenes"])
          .map((s) => `<li>${escapeHtml(str(obj(s)["title"]))}</li>`)
          .join("");
        return `<figure><figcaption>${label}（${arr(side["scenes"]).length} 镜头）</figcaption>
          ${path ? `<img alt="${label}联系表" src="${mediaUrl(path)}">` : `<p class="empty">尚无联系表</p>`}
          <ol class="scene-list">${sceneList}</ol></figure>`;
      };
      const canApprove = status === "proposed" || status === "partially-applied";
      const canApply = status === "approved";
      return `<section class="panel proposal" data-proposal="${escapeHtml(pid)}">
        <h2>提案 ${escapeHtml(pid)} <span class="badge">${escapeHtml(status)}</span></h2>
        <p>作者 ${escapeHtml(str(proposal["author"]))} · baseRevision ${num(proposal["baseRevision"])}
        · hash <code>${escapeHtml(str(proposal["hash"]).slice(0, 12))}…</code>
        ${proposal["invalidReason"] ? `· 失效原因：${escapeHtml(str(proposal["invalidReason"]))}` : ""}</p>
        ${typeof conflict === "string" ? `<p class="banner banner-proposal-conflict">冲突：${escapeHtml(conflict)}</p>` : ""}
        <ul class="commands">${commands}</ul>
        <div class="sheets">${sheet(before, "改前")}${sheet(after, "改后")}</div>
        <div class="actions">
          <button data-action="approve" data-proposal="${escapeHtml(pid)}" data-hash="${escapeHtml(str(proposal["hash"]))}" ${canApprove ? "" : "disabled"}>审批（绑定哈希）</button>
          <button data-action="apply-selected" data-proposal="${escapeHtml(pid)}" ${canApply ? "" : "disabled"}>部分接受所选</button>
          <button data-action="apply-all" data-proposal="${escapeHtml(pid)}" ${canApply ? "" : "disabled"}>全部应用</button>
          <button data-action="preview-proposal" data-proposal="${escapeHtml(pid)}">生成改后联系表</button>
          <button data-action="reject" data-proposal="${escapeHtml(pid)}" ${canApprove ? "" : "disabled"}>拒绝</button>
        </div>
        ${canApply ? "" : `<p class="hint">应用前须先审批；部分接受以命令为粒度，剩余自动重验。</p>`}
      </section>`;
    })
    .join("\n");
}

function costPanel(board: Obj): string {
  const cost = obj(board["cost"]);
  const ledger = obj(cost["ledger"]);
  const actual = obj(ledger["totalActual"]);
  const estimate = obj(ledger["totalEstimate"]);
  const deviation = obj(ledger["deviationPermille"]);
  const range = obj(cost["nextRenderRange"]);
  const low = obj(range["low"]);
  const high = obj(range["high"]);
  const budget = cost["budget"] === null ? null : obj(cost["budget"]);
  const permille = (v: JsonValue | undefined): string =>
    typeof v === "number" ? `${(v / 10).toFixed(1)}%` : "无预估依据";
  return `<section class="panel"><h2>成本（账本）</h2>
    <table>
      <tr><th>维度</th><th>预估</th><th>实际</th><th>偏差</th></tr>
      <tr><td>货币（分）</td><td>${num(estimate["currencyMinor"])}</td><td>${num(actual["currencyMinor"])}</td><td>${permille(deviation["currencyMinor"])}</td></tr>
      <tr><td>配额（单位）</td><td>${num(estimate["quotaUnits"])}</td><td>${num(actual["quotaUnits"])}</td><td>${permille(deviation["quotaUnits"])}</td></tr>
      <tr><td>墙钟（ms）</td><td>${num(estimate["wallClockMs"])}</td><td>${num(actual["wallClockMs"])}</td><td>${permille(deviation["wallClockMs"])}</td></tr>
    </table>
    <p>账本 ${num(ledger["entryCount"])} 条 · 素材 ${num(cost["assetCount"])} 个 ·
    下次渲染墙钟区间 ${num(low["wallClockMs"])}–${num(high["wallClockMs"])} ms
    （来源：${escapeHtml(str(range["source"]))}，${escapeHtml(str(range["detail"]))}）</p>
    ${budget ? `<p class="${budget["overBudget"] === true ? "over" : ""}">预算：${budget["overBudget"] === true ? `超预算（${arr(budget["exceededDimensions"]).map((d) => str(d)).join(", ")}）` : "未超预算"}</p>` : `<p>未设预算意见</p>`}
  </section>`;
}

function qaPanel(board: Obj): string {
  const qa = board["qa"] === null ? null : obj(board["qa"]);
  if (!qa) return `<section class="panel"><h2>QA</h2><p class="empty">尚无渲染 QA，先渲染。</p></section>`;
  const verdicts = arr(obj(qa["verdicts"])["verdicts"] ?? qa["verdicts"]);
  const rows = verdicts
    .map((raw) => {
      const v = obj(raw);
      return `<tr class="${v["pass"] === true ? "pass" : "fail"}"><td>${escapeHtml(str(v["checkId"]))}</td>
        <td>${v["pass"] === true ? "通过" : "不通过"}</td><td>${escapeHtml(str(v["measured"]))}</td>
        <td>${escapeHtml(str(v["threshold"]))}</td><td>${escapeHtml(str(v["detail"]))}</td></tr>`;
    })
    .join("\n");
  return `<section class="panel"><h2>QA ${qa["qaPass"] === true ? "全过" : "不通过"}</h2>
    <table><tr><th>检查</th><th>结论</th><th>实测</th><th>阈值</th><th>说明</th></tr>${rows}</table></section>`;
}

function jobsPanel(board: Obj): string {
  const jobs = arr(board["jobs"]);
  if (jobs.length === 0) return "";
  const rows = [...jobs]
    .reverse()
    .slice(0, 8)
    .map((raw) => {
      const j = obj(raw);
      const progress = obj(j["progress"]);
      return `<li><code>${escapeHtml(str(j["id"]))}</code> ${escapeHtml(str(j["kind"]))}
        <span class="badge">${escapeHtml(str(j["status"]))}</span>
        ${j["variant"] ? `规格 ${escapeHtml(str(j["variant"]))}` : ""}
        ${j["providerId"] ? `通道 ${escapeHtml(str(j["providerId"]))}` : ""}
        ${j["status"] === "running" ? `${num(progress["done"])}/${num(progress["total"])} ${escapeHtml(str(progress["current"]))}` : ""}
        ${j["detail"] ? `<span class="reason">${escapeHtml(str(j["detail"]))}</span>` : ""}
        ${j["contactSheetPath"] ? `<img class="thumb" alt="联系表" src="${mediaUrl(str(j["contactSheetPath"]))}">` : ""}
      </li>`;
    })
    .join("\n");
  return `<section class="panel"><h2>任务</h2><ul class="jobs">${rows}</ul></section>`;
}

const CLIENT_JS = `
const projectId = document.body.dataset.project;
const revision = Number(document.body.dataset.revision || 0);
const variant = document.body.dataset.variant || null;
const key = () => "studio-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
async function tool(name, input) {
  const res = await fetch("/api/projects/" + encodeURIComponent(projectId) + "/tools/" + name, {
    method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({projectId, idempotencyKey: key(), expectedRevision: revision, ...input}),
  });
  const data = await res.json();
  if (!data.ok) { alert(name + " 失败: " + (data.error && data.error.message)); return null; }
  return data.result;
}
document.addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-action]");
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;
  btn.disabled = true;
  try {
    if (action === "approve") await tool("approve", {proposalId: btn.dataset.proposal, expectedHash: btn.dataset.hash});
    else if (action === "reject") await tool("reject", {proposalId: btn.dataset.proposal});
    else if (action === "apply-all") await tool("apply", {proposalId: btn.dataset.proposal});
    else if (action === "apply-selected") {
      const ids = [...document.querySelectorAll('.cmd-check[data-proposal="' + btn.dataset.proposal + '"]:checked')].map((el) => el.value);
      if (ids.length === 0) { alert("至少选择一条命令"); return; }
      await tool("apply", {proposalId: btn.dataset.proposal, acceptedCommandIds: ids});
    } else if (action === "preview-proposal") {
      await tool("render", {proposalId: btn.dataset.proposal, outputName: "preview-" + btn.dataset.proposal + ".mp4", ...(variant ? {variant} : {})});
    } else if (action === "cancel") await tool("cancel", {jobId: btn.dataset.job});
    else if (action === "render") {
      const providerId = document.getElementById("provider").value;
      const licenseRequirement = document.getElementById("license").value;
      await tool("render", {
        outputName: (variant ? variant + "-" : "") + "studio-render.mp4",
        ...(variant ? {variant} : {}),
        ...(providerId ? {providerId} : {}),
        licenseRequirement,
      });
    } else if (action === "recipe") {
      const text = document.getElementById("recipe-script").value;
      let script;
      try { script = JSON.parse(text); } catch (e) { alert("脚本 JSON 不合法: " + e.message); return; }
      const res = await fetch("/api/recipe", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({script})});
      const data = await res.json();
      if (!data.ok) { alert("配方启动失败: " + (data.error && data.error.message)); return; }
      alert("配方已启动: " + data.result.jobId + "（项目 " + data.result.projectId + "）");
    }
    location.reload();
  } finally { btn.disabled = false; }
});
// 有运行中任务时轮询，完成后刷新呈现
if (document.querySelector('[data-state="rendering"], [data-state="generating"]')) {
  setTimeout(() => location.reload(), 3000);
}
`;

const CSS = `
body{font-family:system-ui,sans-serif;margin:0;background:#0e1220;color:#e8ecf6}
header.top{padding:16px 24px;border-bottom:1px solid #26304d;display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}
header.top a{color:#6ee7ff} main{padding:20px 24px;max-width:1280px;margin:0 auto}
.panel{background:#161d33;border:1px solid #26304d;border-radius:12px;padding:16px;margin:16px 0}
.banner{border-radius:10px;padding:12px 16px;margin:10px 0;background:#1c2745;display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.banner .out{color:#9fb2d8}.banner-provider-failed,.banner-qa-failed,.banner-over-budget,.banner-proposal-conflict{background:#4a1f2b}
.banner-empty-project{background:#3d3418}.banner-ready{background:#173d2a}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px}
.card{background:#161d33;border:1px solid #26304d;border-radius:12px;padding:14px}
.card header{display:flex;gap:8px;align-items:center}.card h3{margin:0;font-size:17px}
.idx{background:#6ee7ff;color:#0b1020;border-radius:50%;width:24px;height:24px;display:grid;place-items:center;font-weight:700}
.badge{background:#26304d;border-radius:999px;padding:2px 10px;font-size:12px}
.subtitle{font-size:15px}.narration{color:#9fb2d8}.card footer{color:#7d8fb3;font-size:12px}
.tabs{display:flex;gap:8px;margin-bottom:8px}.tab{color:#9fb2d8;text-decoration:none;border:1px solid #26304d;padding:4px 14px;border-radius:999px}
.tab.active{background:#6ee7ff;color:#0b1020;font-weight:700}
.safearea{position:relative;background:#0b1020;border:1px dashed #3a4a75;border-radius:8px;max-height:320px;margin:0 auto}
.safezone{position:absolute;height:44px;background:rgba(110,231,255,.18);border:1px solid #6ee7ff;border-radius:6px;display:grid;place-items:center;font-size:12px}
.sheets{display:grid;grid-template-columns:1fr 1fr;gap:16px}.sheets img{width:100%;border-radius:8px}
.scene-list{color:#9fb2d8}.commands li{margin:6px 0}.reason{color:#9fb2d8;margin-left:8px}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
button{background:#6ee7ff;color:#0b1020;border:0;border-radius:8px;padding:8px 16px;font-weight:600;cursor:pointer}
button:disabled{background:#3a4a75;color:#9fb2d8;cursor:not-allowed}
table{border-collapse:collapse}td,th{border:1px solid #26304d;padding:6px 12px;text-align:left}
tr.fail td{color:#ff9db0}.over{color:#ff9db0;font-weight:700}.empty,.hint{color:#9fb2d8}
.progress{width:220px;height:10px;background:#26304d;border-radius:5px;overflow:hidden}
.progress div{height:100%;background:#6ee7ff}
.thumb{width:220px;display:block;margin-top:6px;border-radius:6px}
textarea{width:100%;min-height:160px;background:#0b1020;color:#e8ecf6;border:1px solid #26304d;border-radius:8px}
select{background:#0b1020;color:#e8ecf6;border:1px solid #26304d;border-radius:6px;padding:6px}
`;

/**
 * 通道 option 由注入的注册表数据生成（board.channels，组合根派生，
 * ADR-016）：ui 不硬编码具体 Provider，呈现与旧硬编码一致。
 */
function channelOptions(board: Obj): string {
  return arr(board["channels"])
    .map((raw) => {
      const channel = obj(raw);
      const id = str(channel["id"]);
      if (id === "") return "";
      const label = str(channel["label"]) || id;
      const note = str(channel["licenseNote"]);
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)}${note ? `（${escapeHtml(note)}）` : ""}</option>`;
    })
    .join("\n           ");
}

export function renderStudioPage(input: {
  readonly projects: readonly string[];
  readonly projectId: string | null;
  readonly board: Obj | null;
  readonly error?: string;
}): string {
  const { projects, projectId, board } = input;
  const projectLinks = projects
    .map(
      (p) =>
        `<a href="/?project=${encodeURIComponent(p)}">${escapeHtml(p)}</a>`,
    )
    .join(" · ");
  const body = !board
    ? `<main><section class="panel"><h2>AirReel Studio</h2>
       <p>${input.error ? escapeHtml(input.error) : "选择项目，或用讲解配方创建新项目。"}</p>
       ${recipeForm()}</section></main>`
    : `<main>
       ${stateBanners(board)}
       <section class="panel"><h2>Storyboard · ${escapeHtml(str(board["title"]))}</h2>
       <p>项目 <code>${escapeHtml(str(board["project"]))}</code> · revision ${num(board["revision"])}
       · 总时长 ${seconds(num(board["totalDurationTicks"]))}s
       ${board["latestContactSheetPath"] ? `· 最新联系表见任务面板` : ""}</p>
       ${sceneCards(board)}</section>
       ${variantTabs(board, projectId ?? "")}
       <section class="panel"><h2>渲染</h2>
         <label>通道 <select id="provider">
           <option value="">协商自动（最便宜）</option>
           ${channelOptions(board)}
         </select></label>
         <label>许可要求 <select id="license">
           <option value="any">any</option>
           <option value="permissive-only">permissive-only（排除受限许可）</option>
         </select></label>
         <button data-action="render">渲染当前规格</button>
         <p class="hint">项目 runtime 锁定与指定通道冲突时拒绝，不静默切换。</p>
       </section>
       ${proposalPanels(board)}
       ${costPanel(board)}
       ${qaPanel(board)}
       ${jobsPanel(board)}
       <section class="panel"><h2>讲解配方</h2>${recipeForm()}</section>
     </main>`;
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AirReel Studio</title><style>${CSS}</style></head>
<body data-project="${escapeHtml(projectId ?? "")}" data-revision="${board ? num(board["revision"]) : 0}"
  data-variant="${board && typeof board["variant"] === "string" ? escapeHtml(board["variant"]) : ""}">
<header class="top"><strong>AirReel Studio</strong><span>Storyboard + 提案 diff</span>
<nav>${projectLinks || "（暂无项目）"}</nav></header>
${body}
<script>${CLIENT_JS}</script>
</body></html>`;
}

function recipeForm(): string {
  const sample = JSON.stringify(
    {
      projectId: "my-explainer",
      title: "讲解标题",
      seed: "seed-1",
      scenes: [
        { id: "scene-1", title: "开场", subtitle: "字幕", narration: "配音文本。" },
      ],
    },
    null,
    2,
  );
  return `<p>脚本 JSON（脚本→分镜→配音→渲染→QA 一条命令，与 CLI recipe 同一配方）：</p>
    <textarea id="recipe-script">${escapeHtml(sample)}</textarea>
    <div class="actions"><button data-action="recipe">运行讲解配方</button></div>`;
}
