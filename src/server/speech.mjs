import {parseEnv} from 'node:util';
import {existsSync,readFileSync} from 'node:fs';
import {createAgoraAgentFactory} from './voice/agora.js';
import {createSessionService} from './voice/sessions.js';
import {createCaptionBrowser} from './voice/caption-browser.js';
import {bearerAuthorizer,createVoiceHandler} from './voice/http.js';

export function loadSpeechEnv(){
 const local=new URL('../.private/voice.env',import.meta.url);
 const path=process.env.STAGE_VOICE_ENV || (existsSync(local)?local:new URL('../../52hz/examples/server/.env.shengwang',import.meta.url));
 return parseEnv(readFileSync(path,'utf8'));
}
export function createSpeech(settings,origin,log,permitted){
 const env=loadSpeechEnv();
 const appId=env.AGORA_APP_ID,certificate=env.AGORA_APP_CERTIFICATE;
 const area=env.AGORA_AREA||'CN';
 const captions=createCaptionBrowser({executablePath:env.CAPTION_CHROME_PATH||undefined});
 const events=new Set(['session.created','session.starting','session.stopped','agent.started','session.stop_failed','agent.start_failed','captions.state']);
 const quiet=(event,info={})=>{if(events.has(event)) log(event,info.status||'');};
 const agent=createAgoraAgentFactory({appId,certificate,area,opener:true,modelEnv:env,enableRtm:true,enableInterruption:true,log:quiet});
 const service=createSessionService({appId,certificate,baseURL:env.AGORA_WHIP_BASE_URL,createAgent:agent,captionBrowser:captions,log:quiet,maxSessions:3,leaseMs:45000,maxDurationMs:90000});
 const auth=bearerAuthorizer(settings.token);
 const handler=createVoiceHandler({service,authorize:req=>{if(req.url==='/voice/sessions'&&!permitted())return null;return auth(req);},allowedOrigins:origin,log:quiet});
 return {
   handle(req,res){
     if(!/^\/voice\/sessions(?:\/[\da-f-]{36}\/(?:start|stop|renew|token|rtm-token|transcripts|captions)(?:\?after=\d+)?)?$/.test(req.url)){
       res.writeHead(404).end();return;
     }
     return handler(req,res);
   },
   sweep(){return service.sweep();},
   async close(){try{await service.close();}finally{await captions.close();}},
 };
}
