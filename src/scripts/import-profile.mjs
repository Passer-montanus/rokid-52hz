import {readFileSync,writeFileSync,renameSync,mkdirSync,statSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {formProfile,loadProfile} from '../server/profile.mjs';
import {summariesOnly} from '../server/import.mjs';

const path=fileURLToPath(new URL('../.private/profile.json',import.meta.url));
const input=process.argv[2];
const temp=path+'.tmp-'+process.pid;
try {
 if(input==='--demo'){
    rmSync(path,{force:true});
 }else if(input){
    const stat=statSync(input);
    if(!stat.isFile()||stat.size>2*1024*1024)throw Error('input_size');
    const data=summariesOnly(JSON.parse(readFileSync(input,'utf8')));
    formProfile(data);
    mkdirSync(new URL('../.private/',import.meta.url),{recursive:true,mode:0o700});
    writeFileSync(temp,JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
    renameSync(temp,path);
 }
 const {source,coverage,preference,version}=loadProfile();
 console.log({source,coverage,preference,version});
}catch{
 console.error('导入失败。请提供不超过 2 MB、含有效体征数值的 JSON 摘要文件。');
 process.exitCode=1;
}
