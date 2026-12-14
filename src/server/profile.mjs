import {readFileSync} from 'node:fs';
import {demoInput} from './demo-input.mjs';
export const preferences=['feminine','masculine','any'];
const clamp=(v,a=0,b=1)=>Math.min(b,Math.max(a,v));
const unit=(v,lo,hi)=>clamp((v-lo)/(hi-lo));
const valid=(v,lo,hi)=>Number.isFinite(v)&&v>=lo&&v<=hi;
const clean=(v)=>Math.round(v*1000)/1000;
function robust(rows,key,min,max){
 const seq=rows.map(x=>x?.[key]).filter(x=>valid(x,min,max)).sort((a,b)=>a-b);
 if(!seq.length)return null;
 const trim=Math.floor(seq.length*.1);
 const core=seq.slice(trim,seq.length-trim);
 return core.reduce((sum,x)=>sum+x,0)/core.length;
}
function combine(values,def=.5){
 let n=0,w=0;
 for(const [v,k] of values)if(Number.isFinite(v)){n+=clamp(v)*k;w+=k;}
 return w?n/w:def;
}
// This is a versioned design rule for a prototype. Its scales are chosen for
// the demo, not reference ranges and not a validated predictor of attraction.
export function formProfile(input){
 const {windows=[],days=[],moments=[],preference='feminine'}=input??{};
 if(!preferences.includes(preference)||![windows,days,moments].every(Array.isArray))throw Error('profile_format');
 const rows=[...windows,...days];
 let observed=0;
 const field=(key,min,max,lo,hi,invert=false)=>{
   const x=robust(rows,key,min,max);if(x==null)return null;
   observed++;
   const normalized=unit(x,lo,hi);
   return invert?1-normalized:normalized;
 };
 const pulse=field('heartRateBpm',1,300,50,108);
 const rest=field('sleepHours',0,24,4,10);
 const arousal=field('edaUs',0,150,.15,1.1);
 const temperature=field('skinTempC',0,50,20,38);
 const load=field('stress',0,100,0,100);
 const oxygen=field('spo2Pct',0,100,90,100);
 const high=field('systolic',1,350,85,155);
 const low=field('diastolic',1,250,50,105);
 if(!observed)throw Error('empty_profile');
 const physiology=combine([[pulse,.3],[rest,.16],[arousal,.13],[temperature,.04],[load,.15],[oxygen,.08],[high,.07],[low,.07]]);
 const events=moments.filter(m=>m&&valid(m.energy,0,1)&&valid(m.warmth,0,1)&&valid(m.weight??1,.01,1));
 const aggregate=key=>combine(events.map(e=>[e[key],e.weight??1]));
 const energy=aggregate('energy'),warmth=aggregate('warmth');
 const fused=events.length?.6*physiology+.24*energy+.16*warmth:physiology;
 return {
   source:input.source==='demo'?'demo':'provided',
   version:'hz-rule-1',preference,threshold:90,index:Math.round(fused*100),
   coverage:{wearableWindows:windows.length,days:days.length,events:events.length,channels:observed},
   signals:{physiology:clean(physiology),energy:clean(energy),warmth:clean(warmth)},
   target:{
     faceLength:clean(.54+.29*fused),
     jaw:clean(.74+.14*warmth),
     shoulderSpan:clean(1.7+1.61*physiology),
     shoulderTilt:clean(.02+.19*energy),
     relaxed:clean(.18+.64*(1-energy))
   }
 };
}
function readPrivate(name){
 try{return JSON.parse(readFileSync(new URL('../.private/'+name,import.meta.url),'utf8'));}
 catch(e){if(e.code==='ENOENT')return undefined;throw e;}
}
export function loadProfile(){
 const source=readPrivate('profile.json')??demoInput();
 const settings=readPrivate('preference.json');
 if(settings)source.preference=settings.preference;
 return formProfile(source);
}
