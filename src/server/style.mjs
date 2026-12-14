import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';

export function createStylist(){
  const local=s=>fileURLToPath(new URL('../'+s,import.meta.url));
  let child,closed=false,pending,ready;
  function boot(){
    if(closed)return Promise.reject(Error('model_closed'));
    if(child)return ready;
    const worker=spawn(local('.private/python/bin/python'),['-B',local('native/style.py')],{stdio:['pipe','pipe','inherit']});
    child=worker;
    const stream=createInterface({input:worker.stdout});
    ready=new Promise((resolve,reject)=>{
      const timeout=setTimeout(fail,30000);
      function fail(){
        if(child!==worker)return;
        child=null;clearTimeout(timeout);stream.close();worker.kill();
        reject(Error('model_unavailable'));pending?.finish(Error('model_unavailable'));
      }
      worker.on('error',fail);worker.on('exit',fail);worker.stdin.on('error',fail);
      stream.on('line',line=>{
        if(worker!==child)return;
        try{
          const msg=JSON.parse(line);
          if(msg.ready){clearTimeout(timeout);resolve(true);return;}
          if(!pending)return;
          if(!Array.isArray(msg.values)||msg.values.length!==pending.count||!msg.values.every(a=>Array.isArray(a)&&a.length===2&&a.every(Number.isFinite)))throw Error('model_unavailable');
          pending.finish(null,msg.values);
        }catch{fail();}
      });
    });
    return ready;
  }
  async function analyze(bytes,boxes,signal){
    if(!boxes.length)return [];
    await boot();
    signal?.throwIfAborted();
    if(pending)throw Error('model_busy');
    if(!child||closed)throw Error('model_closed');
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child?.kill();finish(Error('model_timeout'));},5500);
      const finish=(err,values)=>{
        if(pending?.finish!==finish)return;
        clearTimeout(timer);pending=null;
        if(err)reject(err);else resolve(values);
      };
      pending={finish,count:boxes.length,bytes};
      const meta=Buffer.from(JSON.stringify(boxes)),header=Buffer.alloc(8);
      header.writeUInt32BE(meta.length);header.writeUInt32BE(bytes.length,4);
      child.stdin.write(header);child.stdin.write(meta);child.stdin.write(bytes);
    });
  }
  function cancel(bytes){
    if(!pending||pending.bytes!==bytes)return;
    const worker=child;
    child=null;
    pending.finish(Error('model_cancelled'));
    worker?.kill();
  }
  function close(){closed=true;pending?.finish(Error('model_closed'));child?.stdin.end();child?.kill();}
  return {analyze,warmup:boot,cancel,close};
}
