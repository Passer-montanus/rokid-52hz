import {outline} from './outline.mjs';
import { passes, personalScore } from './whale-signal.mjs';
const clamp=(n,a=0,b=1)=>Math.max(a,Math.min(b,n));
const clip=([x,y,w,h])=>{
 const a=clamp(x),b=clamp(y);
 return [a,b,clamp(x+w)-a,clamp(y+h)-b].map(n=>+n.toFixed(4));
};
function shoulders(face,frame,personal){
 const [x,y,w,h]=face.rect,cx=x+w/2,cy=y+h/2;
 const poses=[];
 for(const pose of frame.poses??[]){
   const left=pose.find(p=>p[0]===1),right=pose.find(p=>p[0]===2);
   if(!left||!right)continue;
   if (personal && (left[3] < .25 || right[3] < .25)) continue;
   const ax=(left[1]+right[1])/2,ay=(left[2]+right[2])/2;
   const d=Math.abs(ax-cx)/w + Math.abs(ay-(y+1.43*h))/h;
   const dx=Math.abs(left[1]-right[1]),dy=Math.abs(left[2]-right[2])*frame.h/frame.w;
   const span=Math.hypot(dx,dy)/w;
   if(d<1.17&&span>=1.05&&span<=4.9)poses.push({span,tilt:Math.atan2(dy,dx),d,pose});
 }
 if (poses.length) {
   poses.sort((a,b)=>a.d-b.d);
   if (personal && poses.length > 1 && poses[1].d - poses[0].d < .15)
     return { ambiguous: true };
   return {...poses[0],evidence:'pose'};
 }
 const widths=[];
 for(const f of [1.5,1.7,1.9,2.1]){
   const row=frame.mask?.[Math.floor((y+f*h)*frame.mask.length)]??[];
   for(let i=0;i<row.length;i+=2){
     const a=row[i]/192,b=row[i+1]/192;
     if(a>cx||b<cx) continue;
     const width=(b-a)/w;
     if(width>1.25&&width<=5.5)widths.push(width);
   }
 }
 if(widths.length>1){
   widths.sort((a,b)=>a-b);
   return {span:widths[Math.floor(widths.length/2)]*.82,tilt:null,evidence:'silhouette'};
 }
 return null;
}
export function candidates(frame) {
  return sceneCandidates(frame, false);
}
function sceneCandidates(frame, personal){
 const items=[];
 const usedPoses = new Set();
 for(const face of frame.faces??[]){
    if(face.pixels<30||face.confidence<.48)continue;
    if(!personal && (!Number.isFinite(face.jaw)||!Number.isFinite(face.length)||
      face.length<.30||face.length>1.5||face.jaw<.4||face.jaw>1.2||face.yaw>1.0)) continue;
    const [x,y,w,h]=face.rect,cx=x+w/2,cy=y+h/2;
    const body=shoulders(face,frame,personal);
    if(!body)continue;
    // Neither of two equally plausible poses can be used for learning.
    // A single pose cannot be assigned to two different heads either.
    if (personal && (body.ambiguous || usedPoses.has(body.pose))) return null;
    if (personal && body.pose) usedPoses.add(body.pose);
    const options=(frame.boxes??[]).filter(([bx,by,bw,bh,confidence])=>
      confidence>=.35&&cx>=bx-.02&&cx<=bx+bw+.02&&cy>=by-.03&&cy<=by+bh*.54&&bw>=w*1.12&&bh>=h*2.1);
    const score=([bx,by,bw,bh])=>Math.abs(cx-bx-bw/2)/bw+Math.abs(cy-by-bh*.16)/bh;
    options.sort((a,b)=>score(a)-score(b));
    let box=options[0];
    if(box&&box[2]>w*5.2)box=null;
    if(!box)box=[cx-w*1.63,y-.48*h,w*3.26,h*4.8];
    const l=Math.max(cx-w*2.35,Math.min(box[0],x-.18*w));
    const r=Math.min(cx+w*2.35,Math.max(box[0]+box[2],x+w*1.18));
    const u=Math.min(box[1],y-.32*h),b=Math.max(box[1]+box[3],y+h*2.3);
    const rect=clip([l,u,r-l,b-u]);
    if (personal) {
      if (rect[2] >= .04 && rect[3] >= .1) {
        // Two coarse scene cues only. No identity, facial ratios, style
        // classifier or inference of gender from a photograph.
        const features = {
          posture: body.tilt === null ? null : body.tilt < .15 ? 'level' : 'tilted',
          outline: body.span < 2.1 ? 'compact' : body.span < 2.9 ? 'medium' : 'broad',
        };
        items.push({ rect, head: face.rect, pixels: face.pixels, features });
      }
      continue;
    }
    const crop=clip([cx-w*1.4,y-.62*h,2.8*w,h*4.1]);
    if(rect[2]<.04||rect[3]<.1||crop[3]<.07)continue;
    items.push({rect,crop,head:face.rect,length:face.length,jaw:face.jaw,yaw:face.yaw??0,pixels:face.pixels,span:body.span,tilt:body.tilt,evidence:body.evidence});
 }
 return items.sort((a,b)=>b.pixels-a.pixels).slice(0,12);
}
export function compatible(delta,preference){
 if(!Number.isFinite(delta))return false;
 if(preference==='any')return true;
 if(preference==='feminine')return delta>.002;
 if(preference==='masculine')return delta<-.002;
 return false;
}
export function scoreCandidate(p,style,profile){
 if(!compatible(style[0],profile.preference)||!Number.isFinite(style[1]))return null;
 const target=profile.target;
 const relaxed=1/(1+Math.exp(-55*style[1]));
 const penalty =
  36*Math.abs(p.length-target.faceLength) + 54*Math.abs(p.jaw-target.jaw) +
  4.2*Math.abs(p.span-target.shoulderSpan) +
  (p.tilt===null?1.1:5*Math.abs(p.tilt-target.shoulderTilt)) +
  5*Math.abs(relaxed-target.relaxed) + 1.6*p.yaw + (p.pixels<48?1:0);
 return Math.round(clamp(100-penalty,0,100));
}
export function topOne(scores, threshold = 90) {
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 99)
    throw RangeError('invalid_threshold');
  let best = null;
  for (const entry of scores) {
    if (!passes(entry.score, threshold)) continue;
    if (
      !best ||
      entry.score > best.score ||
      (entry.score === best.score && entry.pixels > best.pixels)
    )
      best = entry;
  }
  return best;
}
// A valid, empty segmentation is different from a malformed model response.
// The whale animation needs real foreground inside the candidate's box.
function validRow(row) {
  return (
    Array.isArray(row) &&
    row.length <= 192 &&
    !row.includes(undefined) &&
    row.length % 2 === 0 &&
    row.every((x, i) => Number.isInteger(x) && x >= 0 && x <= 192 && (i === 0 || x > row[i - 1]))
  );
}
function hasForeground(mask, [x, y, w, h]) {
  const first = Math.max(0, Math.floor(y * mask.length));
  const end = Math.min(mask.length, Math.ceil((y + h) * mask.length));
  for (let i = first; i < end; i++) {
    const row = mask[i];
    for (let j = 0; j < row.length; j += 2) {
      if (row[j] < (x + w) * 192 && row[j + 1] > x * 192) return true;
    }
  }
  return false;
}

// A person's rectangle can intersect only the neighbour's foreground. Require
// support through the middle of the winning head, not just somewhere in the box.
function visibleCore({ box, mask }, rect) {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return false;
  const [x, y, width, height] = rect;
  const cx = x + width / 2;
  if (width <= 0 || height <= 0 || cx < box[0] || cx >= box[0] + box[2]) return false;
  const first = Math.max(0, Math.floor((y + 0.3 * height) * mask.length));
  const end = Math.min(mask.length, Math.ceil((y + 0.7 * height) * mask.length));
  if (end <= first) return false;
  let visible = 0;
  for (let r = first; r < end; r++) {
    const v = (r + 0.5) / mask.length;
    if (v < box[1] || v >= box[1] + box[3]) continue;
    const row = mask[r] ?? [];
    if (
      row.some(
        (a, i) =>
          i % 2 === 0 &&
          a <= cx * 192 &&
          cx * 192 < row[i + 1] &&
          row[i + 1] - a >= Math.max(2, width * 192 * 0.25),
      )
    )
      visible++;
  }
  return visible > (end - first) / 2;
}

// A turned neighbour can have a body rectangle without a detected face.
function coversTwoBodies(shape, boxes) {
  let count = 0;
  for (const [x, y, w, h, confidence] of boxes) {
    if (confidence < 0.35 || !visibleCore(shape, [x, y + h * 0.1, w, h * 0.5])) continue;
    if (++count > 1) return true;
  }
  return false;
}

// With no usable instance split, only disconnected foreground can establish
// separation. Follow overlapping runs from the winner, never a guessed cut
// between heads. Preserve the original scene when no other run enters the box.
function separateWinner(frame, best, shape) {
  if (!visibleCore(shape, best.head)) return null;
  const winner = frame.faces.findIndex((face) => face.rect === best.head);
  const others = frame.faces.filter((face, i) => i !== winner);
  const bodies = frame.boxes ?? [];
  if (!others.length && bodies.length < 2) return shape;
  const ambiguous = (region) =>
    others.some((face) => visibleCore(region, face.rect)) ||
    (bodies.length > frame.faces.length && coversTwoBodies(region, bodies));
  // outline returns the original mask on fallback, a separated grid on success.
  if (shape.mask !== frame.mask) {
    return ambiguous(shape) ? null : shape;
  }
  const [x, y, w, h] = best.head;
  const cx = (x + w / 2) * 192;
  const rows = shape.mask.map((row, r) => {
    const runs = [];
    for (let i = 0; i < row.length; i += 2) runs.push({ a: row[i], b: row[i + 1], r });
    return runs;
  });
  const start = rows[Math.floor((y + h / 2) * rows.length)]?.find(({ a, b }) => a <= cx && cx < b);
  if (!start) return null;
  const selected = new Set([start]);
  for (const { a, b, r } of selected) {
    for (const k of [r - 1, r + 1]) {
      for (const run of rows[k] ?? []) {
        if (run.a < b && run.b > a) selected.add(run);
      }
    }
  }
  const [left, top, width, height] = shape.box;
  let mixed = false;
  const mask = rows.map((runs, r) => {
    const v = (r + 0.5) / rows.length;
    const row = [];
    for (const run of runs) {
      if (selected.has(run)) row.push(run.a, run.b);
      else if (v >= top && v < top + height && run.a < (left + width) * 192 && run.b > left * 192)
        mixed = true;
    }
    return row;
  });
  const component = { box: [0, 0, 1, 1], mask };
  if (!visibleCore(component, best.head) || ambiguous(component)) return null;
  return mixed ? { box: shape.box, mask } : shape;
}

async function legacyScores(persons, stylist, bytes, profile, whale) {
  const cues = persons.length
    ? await stylist.analyze(
        bytes,
        persons.map((p) => p.crop),
      )
    : [];
  if (
    !Array.isArray(cues) ||
    cues.length !== persons.length ||
    (whale &&
      !cues.every(
        (pair) => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite),
      ))
  )
    throw Error('model_unavailable');
  return persons.map((p, i) => ({
    score: scoreCandidate(p, cues[i], profile),
    rect: p.rect,
    head: p.head,
    pixels: p.pixels,
  }));
}

// Native Vision emits 15 joint IDs (0–14), including the nose at 14.
const jointCount = 15;
function validGeometry(frame) {
  const unit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
  function rect(r, size) {
    return (
      Array.isArray(r) &&
      r.length === size &&
      !r.includes(undefined) &&
      r.every(unit) &&
      r[2] > 0 &&
      r[3] > 0 &&
      r[0] + r[2] <= 1.0001 &&
      r[1] + r[3] <= 1.0001
    );
  }
  const { faces, boxes = [], poses = [], instances } = frame;
  return (
    frame.mask.length === 108 &&
    !frame.mask.includes(undefined) &&
    (instances === undefined ||
      (Array.isArray(instances) &&
        instances.length === 108 &&
        !instances.includes(undefined) &&
        instances.every(validInstances))) &&
    faces.length <= 24 &&
    !faces.includes(undefined) &&
    faces.every(
      (f) => rect(f?.rect, 4) && unit(f.confidence) && Number.isFinite(f.pixels) && f.pixels >= 0,
    ) &&
    Array.isArray(boxes) &&
    boxes.length <= 20 &&
    !boxes.includes(undefined) &&
    boxes.every((b) => rect(b, 5)) &&
    Array.isArray(poses) &&
    poses.length <= 20 &&
    !poses.includes(undefined) &&
    poses.every(
      (pose) =>
        Array.isArray(pose) &&
        !pose.includes(undefined) &&
        pose.length <= jointCount &&
        pose.every(
          (p) =>
            Array.isArray(p) &&
            (p.length === 3 || p.length === 4) &&
            !p.includes(undefined) &&
            Number.isInteger(p[0]) &&
            p[0] >= 0 &&
            p[0] < jointCount &&
            p.slice(1).every(unit),
        ) &&
        new Set(pose.map((p) => p[0])).size === pose.length,
    )
  );
}

function validInstances(row) {
  if (!Array.isArray(row) || row.length % 3 !== 0 || row.length > 192 * 3) return false;
  let end = 0;
  for (let i = 0; i < row.length; i += 3) {
    const a = row[i],
      b = row[i + 1],
      label = row[i + 2];
    if (
      !Number.isInteger(a) ||
      a < end ||
      !Number.isInteger(b) ||
      b <= a ||
      b > 192 ||
      !Number.isInteger(label) ||
      label <= 0 ||
      label > 65535
    )
      return false;
    end = b;
  }
  return true;
}

// Legacy outline() may heuristically divide a shared instance. Learning must
// use independently labelled cores or actual disconnected foreground.
function distinctInstances({ faces, instances }) {
  if (!instances) return false;
  const used = new Set();
  for (const {
    rect: [x, y, w, h],
  } of faces) {
    const labels = new Set();
    const left = Math.floor((x + 0.25 * w) * 192);
    const right = Math.ceil((x + 0.75 * w) * 192);
    const top = Math.floor((y + 0.26 * h) * 108);
    const bottom = Math.ceil((y + 0.74 * h) * 108);
    for (let v = top; v <= bottom; v++) {
      const row = instances[v] ?? [];
      for (let i = 0; i < row.length; i += 3)
        if (row[i] <= right && row[i + 1] > left) labels.add(row[i + 2]);
    }
    if (labels.size !== 1) return false;
    const [label] = labels;
    if (used.has(label)) return false;
    used.add(label);
  }
  return true;
}

export async function matchPhoto({ detector, stylist, bytes, profile }) {
  const personal = profile.source === 'personal';
  const whale = profile.whale === true;
  const threshold = whale && profile.threshold !== undefined ? profile.threshold : 90;
  if (personal) {
    if (!whale || profile.ready !== true || !profile.signal || !profile.reference || !profile.votes)
      return {
        view: { state: 'empty' },
        diagnostic: { source: 'personal', detected: 0, evaluated: 0, passed: 0 },
      };
    profile = structuredClone(profile);
  }
  const frame = await detector.analyze(bytes);
  if (!Array.isArray(frame?.faces) || !Array.isArray(frame.mask) || !frame.mask.length)
    throw Error('model_unavailable');
  if (
    whale &&
    (!frame.mask.every(validRow) ||
      !Number.isInteger(frame.w) ||
      frame.w <= 0 ||
      !Number.isInteger(frame.h) ||
      frame.h <= 0 ||
      (personal && !validGeometry(frame)))
  )
    throw Error('model_unavailable');
  const detected = sceneCandidates(frame, personal);
  if (!detected)
    return {
      view: { state: 'empty', reason: 'ambiguous' },
      diagnostic: { source: 'personal', detected: frame.faces.length, evaluated: 0, passed: 0 },
    };
  // Never promote a runner-up when only the winner's foreground is missing.
  const persons = whale && !detected.some((p) => hasForeground(frame.mask, p.rect)) ? [] : detected;
  const scores = personal
    ? persons.map((p) => ({ ...p, score: personalScore(profile, p.features) }))
    : await legacyScores(persons, stylist, bytes, profile, whale);
  const best = topOne(scores, threshold);
  const tied =
    personal &&
    best &&
    scores.some((p) => p !== best && p.score === best.score && p.pixels === best.pixels);
  let shape = null;
  if (best && !tied) {
    shape =
      personal && frame.faces.length > 1 && !distinctInstances(frame)
        ? { box: best.rect, mask: frame.mask }
        : outline(frame, best);
  }
  if (whale && shape) shape = separateWinner(frame, best, shape);
  const view = shape
    ? { state: 'found', w: frame.w, h: frame.h, mask: shape.mask, boxes: [shape.box], lock: 0 }
    : { state: 'empty' };
  if (whale && best && !shape) view.reason = 'ambiguous';
  if (whale && shape) {
    view.score = best.score;
    view.appliedThreshold = threshold;
  }
  // Aggregate counts only. No score, settings, features or image in diagnostics.
  const diagnostic = {
    source: personal ? 'personal' : whale ? 'simulated' : profile.source,
    detected: frame.faces.length,
    evaluated: persons.length,
    passed: scores.filter((e) => passes(e.score, threshold)).length,
    modelMs: Number.isFinite(frame.ms) ? frame.ms : undefined,
  };
  return personal && shape ? { view, diagnostic, features: best.features } : { view, diagnostic };
}
