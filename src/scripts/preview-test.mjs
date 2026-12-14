import {readFileSync} from 'node:fs';
import {makeService} from '../server/service.mjs';
import {createStylist} from '../server/style.mjs';
import {createDetector} from '../server/vision.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const settings=JSON.parse(readFileSync('.private/settings.json'));settings.port=18793;
const binary=process.env.STAGE_BINARY||'.private/people';
const detector=createDetector(binary),stylist=createStylist();
const app=makeService({detector,stylist,settings,log:console.log});
try{
 await Promise.all([detector.warmup(),stylist.warmup()]);
 app.server.listen(settings.port,settings.host);await once(app.server,'listening');
 for(const entry of process.argv.slice(2)){
   const [file,expect='found',w='480',h='352']=entry.split(',');
   const child=spawn(process.execPath,['scripts/test-ink.mjs',file,w,h],{stdio:'inherit',env:{...process.env,STAGE_TEST_PORT:String(settings.port),EXPECT:expect}});
   const [exit]=await once(child,'exit');if(exit!==0)throw Error('Ink run failed '+file);
 }
}finally{await app.close();}
// The SDK can retain timers after the caption browser exits. Leave only once
// every assertion, child and the explicit cloud session shutdown has completed.
process.exit(0);
