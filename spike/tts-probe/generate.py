#!/usr/bin/env python3
"""AirReel TTS 主时钟探针: 逐句生成配音 + WordBoundary 时间戳, 落盘出处 JSON。
用法: .venv/bin/python generate.py   (需网络: Microsoft Edge Read Aloud 端点)
确定性分级: 生成动作, 不承诺重跑一致; 产物冻结为素材靠哈希引用 (docs/00 0.9)。
"""
import asyncio, hashlib, json, os, pathlib, ssl, time
import aiohttp
import edge_tts
import edge_tts.communicate as _comm
# 环境怪癖: edge_tts.network 硬编码 certifi CA, 无视 SSL_CERT_FILE;
# 本机出口代理做 TLS 中间人 (CA 在 SSL_CERT_FILE), 不替换则 CERTIFICATE_VERIFY_FAILED。
# 一期 Provider 宿主须处理: 企业代理/自定义 CA 环境下 edge-tts 开箱即坏。
_comm.SSL_CTX = ssl.create_default_context()

VOICE = "zh-CN-XiaoxiaoNeural"
RATE = "+0%"
SENTENCES = [
    "AirReel 是通用视频平台，它把视频看作时间的函数，而非剪辑片段的堆叠。",
    "这里配音先行：先生成每句讲解，再用真实时长决定镜头停留多久。",
    "内核时间是整数 tick，每秒十二万格，标准帧率都能整除，对齐不漂移。",
    "每次修改都是一层意见，Agent 改动只是提案，可审查、可回滚。",
    "所有素材都带出处与许可，没有来源的内容不许进成片。",
    "预览与导出是同一函数的两次采样，看到的，就是得到的。",
]
OUT = pathlib.Path(__file__).parent / "audio"

async def synth(idx: int, text: str) -> dict:
    # 本机出口须走代理 (env https_proxy); 无代理环境下为 None 直连
    proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
    # aiohttp 默认 certifi 不认 SSL_CERT_FILE; 显式给系统 CA 上下文 (含出口代理 CA)
    connector = aiohttp.TCPConnector(ssl=ssl.create_default_context())
    comm = edge_tts.Communicate(text, VOICE, rate=RATE, boundary="WordBoundary",
                                proxy=proxy, connector=connector)
    audio, bounds = bytearray(), []
    t0 = time.monotonic()
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            audio += chunk["data"]
        elif chunk["type"] in ("WordBoundary", "SentenceBoundary"):
            # offset/duration 单位: 100ns (10_000_000 / 秒)
            bounds.append({"type": chunk["type"], "offset_100ns": chunk["offset"],
                           "duration_100ns": chunk["duration"], "text": chunk["text"]})
    wall = time.monotonic() - t0
    path = OUT / f"shot-{idx:02d}.mp3"
    path.write_bytes(bytes(audio))
    return {"shot": idx, "text": text, "file": path.name, "bytes": len(audio),
            "sha256": hashlib.sha256(bytes(audio)).hexdigest(),
            "wall_s": round(wall, 3), "boundaries": bounds}

async def main() -> None:
    OUT.mkdir(exist_ok=True)
    results = [await synth(i + 1, s) for i, s in enumerate(SENTENCES)]
    meta = {"provider": "edge-tts (Microsoft Edge Read Aloud endpoint, unofficial client)",
            "edge_tts_version": edge_tts.__version__, "voice": VOICE, "rate": RATE,
            "boundary": "WordBoundary", "determinism": "generative; freeze by hash",
            "shots": results}
    (OUT / "provenance.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    for r in results:
        last = r["boundaries"][-1] if r["boundaries"] else None
        end = (last["offset_100ns"] + last["duration_100ns"]) / 1e7 if last else -1
        print(f"shot {r['shot']}: {r['bytes']}B wall={r['wall_s']}s "
              f"boundaries={len(r['boundaries'])} last_end={end:.3f}s sha={r['sha256'][:12]}")

if __name__ == "__main__":
    asyncio.run(main())
