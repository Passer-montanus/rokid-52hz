import {writeFileSync,renameSync} from 'node:fs';
import {loadProfile,preferences} from '../server/profile.mjs';
const value=process.argv[2];
if(value){
 if(!preferences.includes(value))throw Error('有效选项 feminine、masculine、any');
 const dst=new URL('../.private/preference.json',import.meta.url);
 const tmp=new URL(dst.href+'.tmp-'+process.pid);
 writeFileSync(tmp,JSON.stringify({preference:value})+'\n',{mode:0o600,flag:'wx'});renameSync(tmp,dst);
}
console.log(JSON.stringify(loadProfile(),null,2));
