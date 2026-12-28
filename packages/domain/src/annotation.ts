// annotation：通用时间标注与连续性签名（ADR-032，docs/13）。
// 抽象：主导轨（音频/动作/对白）→结构化标注；接缝=两帧签名
// 距离判定。平台不沾题材词，舞蹈/漫剧/讲解共用同一机制。
import { err, ok, type Result } from "@aircreach/air-reel-core";
import type { BeatMap } from "./music-clock.js";
const bad=(m:string):Result<never>=>err({kind:"validation",message:m});
/** 参考输入角色：姿势/动作与人物/场景同级一等公民。 */
export type ReferenceInputRole="character"|"outfit"|"scene"|"prop"|"style"|"camera"|"pose"|"motion";
export const isReferenceInputRole=(v:unknown):v is ReferenceInputRole=>
 ["character","outfit","scene","prop","style","camera","pose","motion"].includes(v as string);
/** 接缝帧签名：位置/尺度/色温/运动相位（千分比/开尔文/相位‰）。 */
export interface ContinuityFrameSignature{
 readonly subjectXPermille:number; readonly subjectYPermille:number;
 readonly subjectHeightPermille:number; readonly colorTempK:number;
 readonly motionPhasePermille:number;
}
export interface ContinuityTolerance{
 readonly positionPermille:number; readonly scalePermille:number;
 readonly colorTempK:number; readonly phasePermille:number;
}
export const DEFAULT_CONTINUITY_TOLERANCE:ContinuityTolerance={
 positionPermille:60,scalePermille:60,colorTempK:400,phasePermille:180};
export function parseContinuityFrame(raw:unknown,where="continuityFrame"):Result<ContinuityFrameSignature>{
 if(typeof raw!=="object"||raw===null||Array.isArray(raw))return bad(`${where} 必须是帧签名对象`);
 const r=raw as Record<string,unknown>;const f=(k:string,min:number,max:number)=>{
  const v=r[k];return typeof v==="number"&&Number.isInteger(v)&&v>=min&&v<=max?v:null;};
 const x=f("subjectXPermille",0,1000),y=f("subjectYPermille",0,1000),
  h=f("subjectHeightPermille",100,1000),k=f("colorTempK",1000,12000),p=f("motionPhasePermille",0,1000);
 if(x===null||y===null||h===null||k===null||p===null)
  return bad(`${where} 须含 subjectX/Y/HeightPermille、colorTempK、motionPhasePermille 合法整数`);
 return ok({subjectXPermille:x,subjectYPermille:y,subjectHeightPermille:h,colorTempK:k,motionPhasePermille:p});
}
/** 相邻帧签名距离校验；超容差逐项报差值，不靠 poseId 文字对齐。 */
export function validateContinuityFrames(a:ContinuityFrameSignature,b:ContinuityFrameSignature,
 tol:ContinuityTolerance=DEFAULT_CONTINUITY_TOLERANCE,where="continuity"):Result<void>{
 const phaseDiff=Math.min(Math.abs(a.motionPhasePermille-b.motionPhasePermille),
  1000-Math.abs(a.motionPhasePermille-b.motionPhasePermille));
 const checks:[string,number,number][]=[
  ["位置X",Math.abs(a.subjectXPermille-b.subjectXPermille),tol.positionPermille],
  ["位置Y",Math.abs(a.subjectYPermille-b.subjectYPermille),tol.positionPermille],
  ["尺度",Math.abs(a.subjectHeightPermille-b.subjectHeightPermille),tol.scalePermille],
  ["色温K",Math.abs(a.colorTempK-b.colorTempK),tol.colorTempK],
  ["运动相位‰",phaseDiff,tol.phasePermille]];
 const over=checks.filter(([,d,t])=>d>t);
 if(over.length)return bad(`${where} 接缝签名超容差：${over.map(([n,d,t])=>`${n}差${d}>${t}`).join("、")}（画面/光线/相位未对齐，改锚帧或改切点，不硬切）`);
 return ok(undefined);
}
/**
 * 音频→beatMap 分析（纯函数，样本由调用方解码）：能量包络
 * onset 自相关估 BPM（60–180），强 onset 拍=重音、弱能量拍=
 * 呼吸，乐句按 16 拍切分。分析产物冻结声明，不再手填网格。
 */
export function analyzeAudioBeatMap(samples:readonly number[],sampleRate:number):Result<BeatMap&{confidencePermille:number}>{
 if(!Number.isInteger(sampleRate)||sampleRate<8000||samples.length<sampleRate*4)
  return bad("音频分析须 ≥4 秒样本与合法采样率");
 const hop=Math.floor(sampleRate/100); // 10ms 包络
 const env:number[]=[];
 for(let i=0;i+hop<=samples.length;i+=hop){
  let e=0;for(let j=0;j<hop;j++){const s=samples[i+j]??0;e+=s*s;}
  env.push(Math.sqrt(e/hop));
 }
 const onset=env.map((v,i)=>Math.max(0,v-(env[i-1]??0)));
 let bestLag=0,bestScore=-1;
 for(let bpm=60;bpm<=180;bpm++){
  const lag=Math.round(6000/bpm);let score=0,n=0;
  for(let i=lag;i<onset.length;i++){score+=(onset[i]??0)*(onset[i-lag]??0);n++;}
  score/=Math.max(1,n);score*=bpm>=80&&bpm<=160?1.25:0.8;
  if(score>bestScore*1.02){bestScore=score;bestLag=lag;}
 }
 const bpm=Math.round(6000/bestLag);
 const beatFrames=6000/bpm;const totalBeats=Math.floor(env.length/beatFrames);
 if(totalBeats<8)return bad("音频太短，乐句不足 8 拍");
 const strength:number[]=[];
 for(let beat=0;beat<totalBeats;beat++){
  const c=Math.round(beat*beatFrames);let s=0;
  for(let i=Math.max(0,c-2);i<Math.min(onset.length,c+3);i++)s=Math.max(s,onset[i]??0);
  strength.push(s);
 }
 const sorted=[...strength].sort((a,b)=>a-b);
 const strong=sorted[Math.floor(sorted.length*0.75)]??0;
 const weak=sorted[Math.floor(sorted.length*0.25)]??0;
 const phrases=[];
 for(let start=0;start<totalBeats;start+=16){
  const beats=Math.min(16,totalBeats-start);const accentBeats:number[]=[];const breathBeats:number[]=[];
  for(let b=start;b<start+beats;b++){
   if((strength[b]??0)>=strong&&strong>0)accentBeats.push(b);
   else if((strength[b]??0)<=weak)breathBeats.push(b);
  }
  if(!accentBeats.length)accentBeats.push(start);
  phrases.push({startBeat:start,beats,accentBeats,breathBeats});
 }
 const mean=onset.reduce((a,b)=>a+b,0)/Math.max(1,onset.length);
 const confidencePermille=Math.max(0,Math.min(1000,Math.round(bestScore/Math.max(1e-9,mean*mean)*100)));
 return ok({bpm,phrases,confidencePermille});
}
