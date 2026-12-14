import {readFileSync} from 'node:fs';
import {createDetector} from './vision.mjs';
import {createStylist} from './style.mjs';
import {loadProfile} from './profile.mjs';
import {makeService} from './service.mjs';

const settings=JSON.parse(readFileSync(new URL('../.private/settings.json',import.meta.url)));
const detector=createDetector();
const log=(name,context)=>console.log(new Date().toISOString(),name,context??'');
const stylist=createStylist();
let app;
try{
 const [vision]=await Promise.all([detector.warmup(),stylist.warmup()]);
 log('vision.ready',{...vision,profile:loadProfile().version});
 app=makeService({settings,detector,stylist,log});
 await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(settings.port,settings.host,resolve);});
 log('stage.ready',settings.host+':'+settings.port);
 for(const signal of ['SIGTERM','SIGINT']){
   process.once(signal,async()=>{
     const exit=setTimeout(()=>process.exit(1),15000);
     try {
       await app.close();
       log('stage.stopped');
       clearTimeout(exit);
       // After a voice call Chrome may leave keepalive handles behind. Give
       // streams a turn to drain, then exit even if the SDK retains a timer.
       setTimeout(()=>process.exit(0),250).unref();
     }
     catch{console.error('请检查声网会话是否已关闭。');process.exitCode=1;}
   });
 }
}catch(e){detector.close();stylist.close();console.error('启动失败',e.code||e.message.slice(0,80));process.exit(1);}
