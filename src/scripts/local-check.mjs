import {createStylist} from '../server/style.mjs';
import {createDetector} from '../server/vision.mjs';
import {candidates,scoreCandidate,topOne} from '../server/matcher.mjs';
import {loadProfile} from '../server/profile.mjs';
import fs from 'node:fs';
import path from 'node:path';
const profile=loadProfile(),s=createStylist(),d=createDetector();
try{
 await Promise.all([d.warmup(),s.warmup()]);
 for(const name of process.argv.slice(2)){
  const t=Date.now(),bytes=fs.readFileSync(name);
  const f=await d.analyze(bytes),persons=candidates(f);
  const cues=await s.analyze(bytes,persons.map(p=>p.crop));
  const marks=persons.map((p,i)=>({score:scoreCandidate(p,cues[i],profile),pixels:p.pixels}));
  console.log(path.basename(name).slice(0,19),f.faces.length,persons.length,marks.map(m=>m.score??'-').join(','),topOne(marks)?.score??'empty',Date.now()-t+'ms');
 }
}finally{s.close();d.close();}
