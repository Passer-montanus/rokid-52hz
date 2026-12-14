import {preferences} from './profile.mjs';

const wearable=['heartRateBpm','sleepHours','edaUs','skinTempC','stress','spo2Pct','systolic','diastolic'];
const moments=['energy','warmth','weight'];
function pick(rows,columns){
  if(rows===undefined)return [];
  if(!Array.isArray(rows))throw Error('profile_format');
  return rows.map(row=>{
    const numeric={};
    for(const key of columns)if(Number.isFinite(row?.[key]))numeric[key]=row[key];
    return numeric;
  }).filter(item=>Object.keys(item).length>0);
}
// Retain only numeric summaries. Drop free text, media, names, IDs and timestamps.
export function summariesOnly(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('profile_format');
  const preference=input.preference??'feminine';
  if(!preferences.includes(preference))throw Error('profile_format');
  return {source:'provided',preference,windows:pick(input.windows,wearable),days:pick(input.days,wearable),
    moments:pick(input.moments,moments).filter(row=>row.energy!=null&&row.warmth!=null)};
}
