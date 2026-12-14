import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {basename} from 'node:path';
const files = process.argv.slice(2);
if (!files.length) throw Error('Provide image paths.');
const child = spawn(new URL('../.private/people', import.meta.url).pathname, [], {stdio:['pipe','pipe','inherit']});
const feed = createInterface({input:child.stdout})[Symbol.asyncIterator]();
try {
 for (const file of files) {
   const bytes = readFileSync(file);
   const header = Buffer.alloc(5); header.writeUInt32BE(bytes.length); header[4]=7;
   child.stdin.write(header);child.stdin.write(bytes);
   const reply = JSON.parse((await feed.next()).value);
   console.log(basename(file),JSON.stringify({size:[reply.w,reply.h],faces:reply.faces?.map(f=>[...f.rect,f.length??0,f.jaw??0,f.yaw??0,f.pixels].map(x=>+x.toFixed(2))), b:reply.boxes?.map(b=>b.map(v=>+v.toFixed(2))).slice(0,6),joints:reply.poses?.map(p=>p.length),mask:reply.mask?.filter(r=>r.length>0).length,ms:reply.ms,error:reply.error}));
 }
} finally { child.stdin.end(); }
