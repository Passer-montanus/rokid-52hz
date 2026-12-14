import {watch} from 'node:fs';
import {open,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const time=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const stamp=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (.+)$/;
const routeNames={'check':'手机浏览器访问','api/ready':'调试包检查连接','api/match':'发送照片'};
const speechSteps=new Map([
  ['audio.native','眼镜已选择 Rokid 语音播报'],
  ['audio.rtc','正在使用声网远端音轨'],
  ['audio.incoming','设备检测到远端音频信号'],
  ['audio.heard','声网已识别佩戴者说的话'],
  ['audio.answer','眼镜收到可播报的助手回复'],
  ['audio.player','已调用 Rokid 播放器'],
  ['audio.progress','Rokid 播放器进度已前进，音量请以佩戴者听到的为准'],
  ['audio.submitted','已请求系统直接播报，声音待确认']
]);

// Only read the two aggregate counts already logged by the matcher. Never
// echo the source line or a response body into the presentation window.
function emptyHint(data){
  const count=key=>Number(new RegExp('\\b'+key+': (\\d+)\\b').exec(data)?.[1]);
  const faces=count('detected'),evaluated=count('evaluated');
  if(faces===0)return '没检测到脸。请靠近或避开反光，保持正对。';
  if(faces>0&&evaluated===0)return '检测到脸，轮廓或肩部信息不足。请让脸和双肩同时入镜。';
  if(evaluated>0)return '识别已完成，没有人符合当前匹配条件。';
  return '';
}

export function linkEvents(source){
  const events=[];
  let result='',started=false,hint='';
  for(const line of source.split(/\n(?=\d{4}-\d\d-\d\dT)/)){
    const m=stamp.exec(line.replace(/\n/g,' '));
    if(!m)continue;
    const date=new Date(m[1]);const data=m[2];
    const emit=message=>events.push({at:date.getTime(),text:time.format(date)+'  '+message});
    if(data.startsWith('stage.ready')){
      started=false;result='';hint='';
      continue;
    }
    const route=/route: '(check|api\/ready|api\/match)'/.exec(data)?.[1];
    if(data.startsWith('device.request')&&route==='api/match'){
      started=true;result='';hint='';
      emit('收到照片上传请求，等待识别');
    }
    if(started&&data.startsWith('scan.')){
      result=data.split(' ')[0];
      hint=result==='scan.empty'?emptyHint(data):'';
    }
    if(data.startsWith('device.response')&&route){
      const code=Number(/status: (\d+)/.exec(data)?.[1]);
      if(code===204)continue;
      if(code!==200){
        const reason={401:'调试包授权不匹配',403:'请求来源被拒绝',413:'图片过大',415:'图片类型异常',422:'图片解码失败',429:'服务忙',499:'设备已中断',503:'模型未就绪',504:'识别超时'}[code]||'连接异常';
        emit(routeNames[route]+'失败，'+reason+' ('+code+')');
      }else if(route==='check')emit('手机浏览器已连到 Mac，仍需检查眼镜');
      else if(route==='api/ready')emit('局域网设备已通过调试包的连接检查');
      else if(result==='scan.found')emit('已向设备返回「找到 Ta」和一个高亮框');
      else if(result==='scan.empty')emit('已向设备返回「仍需独自遨游」'+(hint?' · '+hint:''));
      else emit('已向设备返回照片处理结果');
      if(route==='api/match'){result='';started=false;hint='';}
    }
    if(data.startsWith('agent.started'))emit('声网对话已启动');
    const speech=speechSteps.get(data.trim());
    if(speech)emit(speech);
    if(data.startsWith('session.stopped'))emit('声网会话已结束');
    if(data.startsWith('agent.start_failed'))emit('声网对话未启动');
  }
  return events;
}

async function view(){
  const path=new URL('../.private/stage.log',import.meta.url);
  const settings=JSON.parse(await readFile(new URL('../.private/settings.json',import.meta.url)));
  const log=await open(path,'r');
  let seen=0;
  async function refresh(initial=false){
    const info=await log.stat();
    const size=Math.min(info.size,256*1024);
    const buffer=Buffer.alloc(size);
    await log.read(buffer,0,size,info.size-size);
    const data=buffer.toString('utf8');
    const events=linkEvents(data.slice(0,data.lastIndexOf('\n')+1));
    const recent=events.filter(item=>item.at>=Date.now()-15*60*1000);
    if(initial&&!recent.length)console.log('过去 15 分钟没有来自其他设备的连接记录。');
    for(const event of recent.slice(initial?-8:0)){
      if(event.at>seen)console.log(event.text);
    }
    seen=Math.max(seen,events.at(-1)?.at||0);
  }
  console.log('\n52Hz  ·  北京时间  ·  在心形首页滑一下镜腿测连接，轻点一次拍照。');
  console.log('手机网络检查  http://'+settings.host+':'+settings.port+'/check\n');
  await refresh(true);
  if(process.argv.includes('--once')){await log.close();return;}
  console.log('等待新请求。按 Ctrl+C 关闭这个窗口的查看功能，后台服务继续运行。');
  let job=Promise.resolve();
  const watcher=watch(path,()=>{job=job.then(()=>refresh()).catch(()=>console.error('暂时无法读取连接记录。'));});
  process.once('SIGINT',async()=>{watcher.close();await job;await log.close();});
}
if(resolve(process.argv[1])===fileURLToPath(import.meta.url))await view();
