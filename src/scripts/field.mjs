import {access,readFile,writeFile,open,stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawn} from 'node:child_process';
import {networkInterfaces} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {loadProfile} from '../server/profile.mjs';
import {loadSpeechEnv} from '../server/speech.mjs';
import {guideModels} from '../server/voice/guide-models.js';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {connect} from 'node:net';

process.chdir(fileURLToPath(new URL('../',import.meta.url)));
process.umask(0o077);
const check=(value,message)=>{if(!value)throw new Error(message);};
const settings=JSON.parse(await readFile('.private/settings.json','utf8'));
const url='http://'+settings.host+':'+settings.port;
const auth={Authorization:'Bearer '+settings.token};
const address=()=>Object.values(networkInterfaces()).flat().filter(n=>!n.internal&&n.family==='IPv4').map(n=>n.address);
const command=process.argv[2]??'check';
const logPath='.private/stage.log',pidPath='.private/stage.pid';

async function checkFiles(){
  check(address().includes(settings.host),'Mac 热点地址已变。若能恢复原热点请先恢复。否则用 npm run configure -- 新IPv4，重新打包并同步。');
  for(const item of ['.private/settings.json','agent/configuration.js','52hz-stage.aix']){
    const f=await stat(item);check(f.isFile()&&!(f.mode&0o077),'私有调试文件的权限应为 600');
  }
  const agent=await import('../agent/configuration.js');
  check(agent.default.url===url&&agent.default.authorization===auth.Authorization,'服务与眼镜地址不一致。');
  const pkg='52hz-stage.aix';
  const list=execFileSync('unzip',['-Z1',pkg],{encoding:'utf8'}).trim().split('\n');
  check(!list.some(f=>f.includes('.env')||f.startsWith('server/')||f.startsWith('.private/')||f.includes('.DS_Store')),'请重新打包，发现多余文件。');
  const config=execFileSync('unzip',['-p',pkg,'configuration.js'],{encoding:'utf8'});
  check(config.includes(auth.Authorization)&&config.includes(url),'本地 AIX 与当前服务不一致，请重新打包并同步。');
  const manifest=JSON.parse(execFileSync('node_modules/.bin/aix',['show',pkg],{encoding:'utf8'}));
  check(manifest.agentName==='52Hz'&&manifest.permissions.length===3,'AIX 清单不正确。');
  for(const path of ['.private/people','.private/python/bin/python','server/voice/opener-prompt.js'])await access(path);
  const hashes=(await readFile('native/model-checksums.txt','utf8')).trim().split('\n');
  await Promise.all(hashes.map(async line=>{
    const [expected,file]=line.trim().split(/\s+/);
    const hash=createHash('sha256');
    for await(const chunk of createReadStream('.private/models/'+file))hash.update(chunk);
    check(hash.digest('hex')===expected,'模型文件不完整。');
  }));
  const env=loadSpeechEnv();
  check([env.AGORA_APP_ID,env.AGORA_APP_CERTIFICATE].every(s=>/^[a-f0-9]{32}$/i.test(s)),'声网项目凭证缺失。');
  guideModels(env);
  const profile=loadProfile();
  console.log('本地包 '+manifest.agentName+' '+manifest.nativeVersion+' · 调试地址 '+url);
  console.log('视觉模型和声网配置检查通过。数据源'+(profile.source==='demo'?'为演示样本。':'为手动导入的摘要。'));
}
async function online(){
 try{
  const res=await fetch(url+'/api/ready',{headers:auth,signal:AbortSignal.timeout(1100)});
  if(!res.ok)return false;
  const data=await res.json();
  return data.stage==='52hz'&&data.vision&&data.voice&&data.rule==='hz-rule-1';
 }catch{return false;}
}
async function busy(){
 return await new Promise(resolve=>{
    const sock=connect({host:settings.host,port:settings.port});
    const done=r=>{sock.destroy();resolve(r);};
    sock.setTimeout(1200,()=>done(true));sock.once('error',()=>done(false));sock.once('connect',()=>done(true));
 });
}
async function start(){
 if(await online())return;
 check(!await busy(),'该地址已由其他程序使用，或已有进程正在预热。请稍后再试。');
 const log=await open(logPath,'a',0o600);
 const proc=spawn(process.execPath,['server/main.mjs'],{detached:true,stdio:['ignore',log.fd,log.fd]});
 await log.close();proc.unref();
 await writeFile(pidPath,String(proc.pid)+'\n',{mode:0o600});
 console.log('正在预热本机模型…');
 for(let i=0;i<110;i++){
    if(await online())return;
    if(proc.exitCode!==null)break;
    await delay(230);
 }
 throw Error('服务没有就绪，请检查本机 .private/stage.log。');
}
async function stop(){
 const pid=Number(await readFile(pidPath,'utf8').catch(()=>''));
 check(Number.isSafeInteger(pid)&&pid>1,'没有找到本启动器记录的进程，未停止其他服务。');
 const commandLine=execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'});
 const cwd=execFileSync('lsof',['-a','-p',String(pid),'-d','cwd','-Fn'],{encoding:'utf8'});
 check(commandLine.trim().endsWith(' server/main.mjs')&&cwd.split('\n').includes('n'+process.cwd()),'进程不属于本项目，未操作。');
 process.kill(pid,'SIGTERM');
 for(let i=0;i<80;i++){await delay(200);try{process.kill(pid,0);}catch{console.log('52Hz 服务已停止。');return;}}
 throw Error('声网会话可能仍在关闭，请检查本机日志。');
}
try {
 if(command==='stop')await stop();
 else {
   check(['start','check'].includes(command),'可用 start、check、stop。');
   await checkFiles();
   if(command==='start')await start();
   check(await online(),'服务没有运行，请双击「启动或检查 52Hz.command」。');
   const denied=await fetch(url+'/api/ready',{signal:AbortSignal.timeout(2000)});
   check(denied.status===401,'未授权访问检查未通过。');
   console.log('服务已就绪。未调用相机、麦克风或付费语音会话。');
 }
}catch(e){console.error('52Hz · '+(e.code?'请检查依赖和本机配置 ('+e.code+')':e.message));process.exitCode=1;}
