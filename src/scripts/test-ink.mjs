import {createServer} from 'node:http';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';

const root=fileURLToPath(new URL('../',import.meta.url));
const host=path.resolve(process.env.INK_WEB_DIST||root+'../offline-preview/ink');
const tmp=path.resolve(process.env.INK_TEST_OUTPUT||root+'../tmp/stage-check');
await mkdir(tmp,{recursive:true,mode:0o700});
const input=process.argv[2]||'pexels-1181519.jpg';
const image=await readFile(path.resolve(root,'../tmp/stage-fixtures',input));
const w=Number(process.argv[3]||480),h=Number(process.argv[4]||352);
const caseName=process.env.INK_CASE||'';
assert.ok(['','offline','bad-image','oversize','camera-retry','cancel','burst','permission'].includes(caseName));
const tag=path.basename(input).split('.')[0]+'-'+w+'x'+h+(caseName?'-'+caseName:'');
const archive=process.env.STAGE_TEST_AIX?path.resolve(process.env.STAGE_TEST_AIX):path.join(root,'52hz-stage.aix');
const entries=execFileSync('unzip',['-Z1',archive],{encoding:'utf8'}).trim().split('\n');
const files={};
for (const entry of entries.filter(n=>/\.(js|ink|json|svg)$/.test(n)&&!n.startsWith('META-INF/')))files[entry]=execFileSync('unzip',['-p',archive,entry],{encoding:'utf8',maxBuffer:5e6});
const name='pages/meet/index.ink';
if(process.env.STAGE_TEST_PORT) files["configuration.js"]=files["configuration.js"].replace(":8793",":"+process.env.STAGE_TEST_PORT);
if(caseName==='offline')files['configuration.js']=files['configuration.js'].replace(/http:\/\/[\d.]+:\d+/,'http://127.0.0.1:1');
// Observe the page from a memory-only test instance. No answer or vision result is injected.
files[name]=files[name].replace('this.mounted=true;',`this.mounted=true;
  this.observe=setInterval(()=>{if(this.dead){clearInterval(this.observe);return;}this.postMessage({phase:this.data.phase,title:this.data.title,tip:this.data.tip,caption:this.data.caption,mask:this.photo?.mask?.length,boxes:this.photo?.boxes,lock:this.photo?.lock,levels:this.call?.levels()});},125);`);
const server=createServer(async(req,res)=>{
  try{
   if(req.headers.host!=='localhost:5176')return res.writeHead(403).end();
   if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end('<!doctype html><meta charset="utf-8"><style>body,canvas{margin:0;background:black;display:block}</style><canvas width="'+w+'" height="'+h+'"></canvas>');
   if(req.url==='/favicon.ico')return res.writeHead(204).end();
   if(!req.url.startsWith('/ink/'))return res.writeHead(404).end();
   const item=path.resolve(host,req.url.slice(5));
   if(!item.startsWith(host+'/'))return res.writeHead(403).end();
   const file=await readFile(item);
   res.writeHead(200,{'Content-Type':item.endsWith('.wasm')?'application/wasm':'text/javascript'}).end(file);
  }catch{res.writeHead(404).end();}
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(5176,'127.0.0.1',resolve);});
let browser;
try {
 browser=await puppeteer.launch({channel:'chrome',headless:true,pipe:true,protocolTimeout:15000,defaultViewport:{width:w,height:h,deviceScaleFactor:1},args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-gpu']});
 const page=await browser.newPage(),messages=[],requests=[];
 const key=async code=>page.evaluate(k=>{window.v.focus();window.v.dispatchInput('keydown',k);window.v.dispatchInput('keyup',k);},code);
 const clean=s=>s.replace(/[A-Za-z0-9+=/_.-]{25,}/g,'[...]').slice(0,180);
 page.on('pageerror',e=>console.log('PAGE',clean(e.message)));
 page.on('console',m=>{if(['error','warning'].includes(m.type()))console.log(m.type(),clean(m.text()));});
 page.on('requestfailed',r=>console.log('failed',new URL(r.url()).host,r.failure()?.errorText));
 page.on('response',r=>{const url=new URL(r.url());if(r.request().method()==='POST'||(r.request().method()==='GET'&&url.pathname==='/api/ready'))requests.push({op:url.pathname.split('/').map(v=>v.length>25?'id':v).join('/'),status:r.status()});});
 await page.goto('http://localhost:5176/');
 const audio=process.env.TEST_SPEECH?await readFile(process.env.TEST_SPEECH):null;
 const nativeTest=!!audio&&process.env.TEST_NATIVE_SPEECH==='1';
 // In this desktop-only test the Mac supplies the host-side speech service.
 // The captions, generation requests, Ink player and session remain real.
 if(nativeTest)await page.exposeFunction('hostVoice',async line=>{
   assert.ok(typeof line==='string'&&line.length>0&&line.length<=100&&!line.startsWith('-'));
   const dir=await mkdtemp(path.join(tmp,'host-'));
   try{
     const file=path.join(dir,'test.wav');
     execFileSync('/usr/bin/say',['-v','Tingting','-o',file,'--file-format=WAVE','--data-format=LEI16@24000',line],{timeout:3500});
     const wav=await readFile(file);const offset=wav.indexOf('data');
     assert.ok(offset>0);
     return wav.subarray(offset+8,offset+8+wav.readUInt32LE(offset+4)).toString('base64');
   }finally{await rm(dir,{recursive:true,force:true});}
 });
 await page.evaluate(async({files,b64,type,w,h,sound,caseName})=>{
   const {createInkView}=await import('/ink/index.js');
   window.data=[];window.testTracks=[];window.shots=0;window.settings=[];
   let raw=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
   if(caseName==='oversize'){
      const padded=new Uint8Array(9000000);padded.set(raw);raw=padded;
   }
   if(caseName==='bad-image')raw=new Uint8Array(320);
   const getTestInput=async cs=>{
      if(cs.audio&&!cs.video&&sound){
        const audio=new AudioContext({sampleRate:48000});await audio.resume();
        const dest=audio.createMediaStreamDestination();
        const p=audio.createBufferSource();
        p.buffer=await audio.decodeAudioData(Uint8Array.from(atob(sound),c=>c.charCodeAt(0)).buffer);
        p.connect(dest);p.start();window.testTracks.push(...dest.stream.getTracks());return dest.stream;
      }
      throw Error('Physical devices are disabled for tests');
   };
   Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:getTestInput,configurable:true});
   window.spoken=[];window.direct=[];const cancelled=new Set();
   const speech=window.hostVoice?{
     async synthesize({text,synthesisId}){
       window.spoken.push(text);
       const pcm=Uint8Array.from(atob(await window.hostVoice(text)),c=>c.charCodeAt(0));
       const emit=(type,detail)=>view.hostCapabilitiesTarget.dispatchEvent(new CustomEvent(type,{detail:{synthesisId,...detail}}));
       setTimeout(()=>{
         if(cancelled.has(synthesisId))return;
         for(let i=0;i<pcm.length;i+=9600)
           emit('speech.synthesisChunk',{sequence:i/9600,audio:pcm.slice(i,i+9600),cues:[]});
         emit('speech.synthesisEnd',{durationMs:Math.round(pcm.length/48)});
       },120);
       return {synthesisId,mimeType:'audio/pcm',audioConfig:{format:'pcm',sampleRate:24000,channels:1,sampleFormat:'s16'},language:'zh-CN',subtitleGranularity:'none'};
     },
     speak({text}){window.direct.push(text);},
     abortSynthesis({synthesisId}){cancelled.add(synthesisId);}
   }:undefined;
   const view=await createInkView({canvas:document.querySelector('canvas'),width:w,height:h,themeName:'yodaos-sprite-greenonly',scriptExecution:{timeoutMs:10000},permissionChecks:true,permissionRequests:true,
       hostCapabilities:{speech,permissions:{request:({permissions})=>permissions.map(name=>({name,granted:caseName!=='permission'}))},media:{takePhoto:async opt=>{
         window.settings.push({quality:opt.quality,preview:opt.enableSystemPreview,mode:opt.mode});window.shots++;
         if(caseName==='camera-retry'&&window.shots===1)throw Error('native camera unavailable');
         if(caseName==='cancel'||caseName==='burst')await new Promise(r=>setTimeout(r,800));
         return {data:raw,mimeType:type};
       }}},onMessage:e=>window.data.push(e.data)});
   view.startRendering(); view.openBundle({appId:'stage-test',files,hostOptions:{initialTarget:'_blank',initialFocus:'focus'}});window.v=view;
 },{files,b64:image.toString('base64'),type:input.endsWith('.jpg')?'image/jpeg':'image/png',w,h,sound:audio?.toString('base64'),caseName});
 await wait(740);
 await page.screenshot({path:path.join(tmp,'home-'+w+'x'+h+'.png')});
 assert.equal(await page.evaluate(()=>window.shots),0);
 assert.equal(requests.length,0);
 if(process.env.TEST_LINK){
   await key('ArrowUp');
   await wait(750);
   const probe=await page.evaluate(()=>({last:window.data.at(-1),shots:window.shots}));
   assert.equal(probe.shots,0);
   assert.equal(probe.last.phase,'probe');
   assert.equal(probe.last.title,process.env.TEST_LINK);
   await page.screenshot({path:path.join(tmp,'probe-'+w+'x'+h+(caseName?'-'+caseName:'')+'.png')});
   await key('ArrowDown');await wait(440);
   assert.equal(await page.evaluate(()=>window.data.at(-1)?.phase),'ready');
   await page.evaluate(()=>window.data.splice(0));
 }
 const start=Date.now();await key('Enter');
 if(caseName==='burst'){await wait(65);await key('Enter');}
 if(caseName==='cancel'){await wait(550);await key('Enter');await wait(580);}
 let last='',done=false,voice=false,stop=false,started=0,remote=-100,retried=false;
 for(let i=0;i<(audio?425:105);i++){
   await wait(122);
   for(const item of await page.evaluate(()=>window.data.splice(0))){
     if(!item.phase)continue;
     if(item.levels)remote=Math.max(remote,item.levels.remote);
     const ident=item.phase+item.title+item.caption+item.tip;
     if(ident===last)continue;last=ident;
     const record={ms:Date.now()-start,...item};messages.push(record);console.log(JSON.stringify(record));
     if(caseName==='cancel'&&item.phase==='ready'&&messages.length>1)done=true;
     if(caseName==='camera-retry'&&!retried&&item.phase==='error'){
       retried=true;await wait(650);await key('Enter');continue;
     }
     if(['found','empty','error'].includes(item.phase)&&!done){
       await wait(210);await page.screenshot({path:path.join(tmp,tag+'.png')});done=true;
       if(audio&&item.phase==='found'){await wait(520);await key('Enter');voice=true;started=Date.now();}
     }
   }
   if(done&&!voice)break;
   if(voice&&Date.now()-started>42500&&!stop){await key('Enter');stop=true;}
   if(stop&&requests.some(r=>r.op.endsWith('/stop'))){await wait(450);break;}
 }
 const stats=await page.evaluate(()=>({tracks:window.testTracks.map(t=>[t.kind,t.readyState]),shots:window.shots,settings:window.settings}));
 if(nativeTest)Object.assign(stats,await page.evaluate(()=>({spoken:window.spoken,direct:window.direct})));
 console.log(JSON.stringify({stats,requests:requests.slice(-5),remote}));
 if(!done)await page.screenshot({path:path.join(tmp,tag+'.png')});
 await writeFile(path.join(tmp,tag+(voice?'-speech':'')+'.json'),JSON.stringify({messages,requests,stats,remote},null,2),{mode:0o600});
 const state=process.env.EXPECT||'found';
 assert.ok(messages.some(m=>m.phase===state),'Expected '+state);
 if(state==='found')assert.equal(messages.find(m=>m.phase==='found').boxes.length,1);
 assert.equal(stats.shots,caseName==='permission'?0:caseName==='camera-retry'?2:1);assert.ok(stats.tracks.every(t=>t[1]==='ended'));
 if(caseName==='camera-retry'){assert.ok(retried);assert.equal(stats.settings[1].preview,true);assert.equal(stats.settings[1].quality,'low');}
 if(['offline','cancel','permission'].includes(caseName))assert.ok(!requests.some(r=>r.op==='/api/match'));
 if(caseName==='cancel'){
   assert.ok(messages.some(m=>m.phase==='search'));
   assert.equal(messages.at(-1)?.phase,'ready');
 }
 if(process.env.EXPECT_TITLE)assert.equal(messages.at(-1)?.title,process.env.EXPECT_TITLE);
 if(audio){assert.ok(stop&&remote>-55);assert.ok(requests.some(r=>r.op.endsWith('/stop')&&r.status===200));}
 if(nativeTest){
   assert.ok(stats.spoken.length>=2,'Expected greeting and a generated reply');
   assert.deepEqual(stats.direct,[]);
   assert.ok(requests.some(r=>r.op==='/api/audio/progress'&&r.status===204),'Ink player did not advance');
   assert.ok(requests.some(r=>r.op==='/api/audio/heard'&&r.status===204),'No final user turn');
 }
 if(!audio&&caseName!=='cancel'){
   await key('ArrowDown');await wait(370);
   assert.equal(await page.evaluate(()=>window.data.at(-1)?.phase),'ready');
 }
 }finally{
   await browser?.close();
   server.closeAllConnections();
   await new Promise(resolve=>server.close(resolve));
 }
 // Chromium may leave a CDP keepalive timer during audio testing.
 process.exit(0);
