import {readRing} from './ring.js';

export function demoInput(){
 // Published de-identified example, divided into ten one-minute windows.
 // Blood pressure, rest, SpO2 and the event summaries below are separate demo inputs.
 const windows=Array.from({length:10},(_,k)=>{
   const readings=Array.from({length:60},(_,i)=>readRing(60*k+i));
   const mean=key=>readings.reduce((a,r)=>a+r[key],0)/readings.length;
   return {heartRateBpm:mean('heartRateBpm'),edaUs:mean('edaUs'),skinTempC:mean('skinTempC')};
 });
 return {
   source:'demo',preference:'feminine',windows,
   days:[
    {sleepHours:7.1,systolic:113,diastolic:75,spo2Pct:98,stress:36},
    {sleepHours:6.6,systolic:115,diastolic:76,spo2Pct:99,stress:51},
    {sleepHours:7.6,systolic:116,diastolic:72,spo2Pct:98,stress:29},
    {sleepHours:7.8,systolic:117,diastolic:75,spo2Pct:98,stress:34},
    {sleepHours:7.2,systolic:114,diastolic:72,spo2Pct:97,stress:28},
    {sleepHours:6.9,systolic:115,diastolic:71,spo2Pct:98,stress:42},
    {sleepHours:7.9,systolic:114,diastolic:75,spo2Pct:99,stress:26}
   ],
   moments:[
     {medium:'audio-summary',summary:'散场后与朋友聊天，语速轻快，几次笑出声。',energy:.72,warmth:.86,weight:.9},
     {medium:'video-summary',summary:'傍晚独自看海，安静地留了一会儿。',energy:.32,warmth:.68,weight:.82},
     {medium:'audio-summary',summary:'聊到过去的旅行，声音放松。',energy:.45,warmth:.76,weight:.75}
   ]
 };
}
