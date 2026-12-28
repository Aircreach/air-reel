import assert from "node:assert/strict";
import test from "node:test";
import { analyzeAudioBeatMap, validateContinuityFrames } from "./annotation.js";
test("continuity frame signature tolerance",()=>{
 const a={subjectXPermille:500,subjectYPermille:500,subjectHeightPermille:650,colorTempK:3800,motionPhasePermille:950};
 assert.ok(validateContinuityFrames(a,{...a,motionPhasePermille:50}).ok);
 assert.ok(!validateContinuityFrames(a,{...a,subjectXPermille:700}).ok);
});
test("audio beatmap analysis recovers tempo",()=>{
 const sr=16000,samples=new Array(sr*16).fill(0);
 for(let beat=0;beat<32;beat++){const at=Math.floor(beat*0.5*sr);for(let i=0;i<400;i++)samples[at+i]=Math.sin(i/10)*(beat%4===0?1:0.6);}
 const r=analyzeAudioBeatMap(samples,sr);assert.ok(r.ok);assert.ok(Math.abs(r.value.bpm-120)<=2);
 assert.ok(r.value.phrases[0]!.accentBeats.length>0);
});
