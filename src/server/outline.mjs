// AIUI expects normalized boxes and 192×108 scanline spans. Preserve the rest of
// the scene at low contrast and separate touching shoulders by a thin gap.
const cols=192,rows=108;
const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
function labelsFor(frame) {
 const cells=new Uint16Array(cols*rows);
 if(frame.instances?.length!==rows)return null;
 for(let y=0;y<rows;y++) {
   const spans=frame.instances[y];
   for(let j=0;j+2<spans.length;j+=3){
     const a=clamp(spans[j],0,cols),b=clamp(spans[j+1],0,cols);
     cells.fill(spans[j+2],y*cols+a,y*cols+b);
   }
 }
 return cells;
}
const middle=([x,y,w,h])=>[(x+w*.5)*cols,(y+h*.5)*rows,w*cols,h*rows];
function instanceAt(grid,head) {
 const [x,y,w,h]=middle(head), votes=new Map();
 for(let j=Math.floor(y-h*.24);j<=Math.ceil(y+h*.24);j++) {
   for(let i=Math.floor(x-w*.25);i<=Math.ceil(x+w*.25);i++) {
     const k=grid[j*cols+i];if(!k)continue;
     votes.set(k,(votes.get(k)||0)+1);
   }
 }
 return [...votes].sort((a,b)=>b[1]-a[1])[0]?.[0]??0;
}
function buildRows(cells) {
 const result=[];
 for(let y=0;y<rows;y++) {
   const row=[];let start=-1;
   for(let x=0;x<=cols;x++){
     const i=y*cols+x;
     const on=x<cols&&cells[i]&&!(x>0&&cells[i-1]&&cells[i-1]!==cells[i])&&!(y>0&&cells[i-cols]&&cells[i-cols]!==cells[i]);
     if(on&&start===-1)start=x;
     if(!on&&start>=0){if(x-start>=2)row.push(start,x);start=-1;}
   }
   result.push(row);
 }
 return result;
}
export function outline(frame,person){
 const fallback={box:person.rect,mask:frame.mask};
 if((frame.faces?.length??0)<2)return fallback;
 const grid=labelsFor(frame);
 if(!grid||!person.head)return fallback;
 // Intersect with the independent foreground mask. Instance detection on its
 // own may label bright window edges and small isolated pieces of background.
 for(let y=0;y<rows;y++){
   const spans=frame.mask[y]||[];
   const visible=new Uint8Array(cols);
   for(let k=0;k<spans.length;k+=2)visible.fill(1,spans[k],spans[k+1]);
   for(let x=0;x<cols;x++)if(!visible[x])grid[y*cols+x]=0;
 }
 const label=instanceAt(grid,person.head);
 if(!label)return fallback;
 const [ax,ay,aw,ah]=middle(person.head);
 const [left,top,width,height]=person.rect;
 const otherHeads=(frame.faces??[]).filter(f=>f.rect!==person.head&&instanceAt(grid,f.rect)===label).map(f=>middle(f.rect));
 // Split merged labels using the measured head locations. Do not invent contours.
 const x0=Math.max(0,Math.round(Math.max(left*cols-aw*.24,ax-aw*1.56)));
 const x1=Math.min(cols,Math.round(Math.min((left+width)*cols+aw*.24,ax+aw*1.56)));
 const y0=Math.max(0,Math.round(Math.max(top*rows-ah*.25,ay-ah*1.13)));
 const y1=Math.min(rows,Math.round((top+height)*rows+ah*.15));
 let selected=0,minX=cols,minY=rows,maxX=0,maxY=0;
 const chosen=new Uint8Array(cols*rows);
 for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
   const i=y*cols+x;
   if(grid[i]!==label)continue;
   // Restrict a shared instance to the side of the correct head.
   const nearer=otherHeads.some(([bx,by])=>Math.hypot(x-bx,.7*Math.max(0,by-y))+.25<Math.hypot(x-ax,.7*Math.max(0,ay-y)));
   if(nearer)continue;
   chosen[i]=1;selected++;
   minX=Math.min(minX,x);maxX=Math.max(maxX,x);
   minY=Math.min(minY,y);maxY=Math.max(maxY,y);
 }
 if(selected<aw*ah*.72||maxX-minX<aw*.75||maxY-minY<ah*1.2)return fallback;
 // Existing lenses brighten every span inside the returned box. Remove other
 // instances from that small region, leaving the neighboring bodies visible.
 const gap=2;
 for(let y=Math.max(0,minY-gap);y<=Math.min(rows-1,maxY+gap);y++){
   for(let x=Math.max(0,minX-gap);x<=Math.min(cols-1,maxX+gap);x++){
     const i=y*cols+x;if(!chosen[i])grid[i]=0;
   }
 }
 const box=[minX/cols,minY/rows,(maxX+1-minX)/cols,(maxY+1-minY)/rows].map(v=>+v.toFixed(4));
 return {box,mask:buildRows(grid)};
}
