import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {loadSpeechEnv} from '../server/speech.mjs';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
process.umask(0o077);
const pkg='52hz-stage.aix';
const cli='node_modules/.bin/aix';
const run=(command,args)=>execFileSync(command,args,{encoding:'utf8',maxBuffer:10_000_000});
const info=JSON.parse(fs.readFileSync('.private/settings.json','utf8'));
const installed=(await import('../agent/configuration.js')).default;
if(installed.url!=='http://'+info.host+':'+info.port||installed.authorization!=='Bearer '+info.token)throw Error('配置不同步，请重新运行 npm run configure');
const output=run(cli,['check','agent']);
console.log(output.trim().split('\n').slice(-5).join('\n'));
const tmp='.private/check.aix';
const staging=fs.mkdtempSync('.private/bundle-');
try{
  fs.mkdirSync('agent/.aix',{recursive:true});
  fs.symlinkSync(fs.realpathSync('agent/.aix'),staging+'/.aix','dir');
  for(const n of ['AGENTS.md','app.js','app.json','configuration.js','lib','pages','workers','package.json']){
    fs.cpSync('agent/'+n,staging+'/'+n,{recursive:true,filter:f=>!f.endsWith('.DS_Store')});
  }
  run(cli,['pack',staging,'-o',tmp,'-O']);
}finally{fs.rmSync(staging,{recursive:true,force:true});}
const names=run('unzip',['-Z1',tmp]).trim().split('\n');
if(names.some(s=>/(?:\.env|\.private|server\/|fixtures|\.log$|\.png$|\.jpg$)/i.test(s)))throw Error('包含非前端文件');
const env=loadSpeechEnv();
const keys=['AGORA_APP_CERTIFICATE','AGORA_APP_ID','MINIMAX_LLM_API_KEY','MINIMAX_TTS_API_KEY','BACKEND_API_TOKEN'].map(k=>env[k]).filter(s=>s?.length>10);
const full=run('unzip',['-p',tmp]);
if(keys.some(s=>full.includes(s)))throw Error('禁止打包服务端密钥');
if(!full.includes(info.token))throw Error('设备授权缺失');
const manifest=JSON.parse(run(cli,['show',tmp]));
if(manifest.agentName!=='52Hz'||manifest.permissions.length!==3)throw Error('清单校验失败');
fs.chmodSync(tmp,0o600);fs.renameSync(tmp,pkg);
console.log(manifest.agentName,manifest.nativeVersion,(fs.statSync(pkg).size/1024).toFixed(2)+' KB',names.length+' 项，服务端密钥检查通过');
