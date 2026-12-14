// Synthetic detector input. These fixed markers are never decoded as a photo.
// The same generator runs in the Mac browser and the virtual Ink configuration.
export const movingScenes = {
  moving: '连续移动',
  approaching: '靠近并交叉',
  obscured: '中途遮挡',
  leaving: '走出画面',
  turning: '转头移出视野',
  ambiguous: '首帧人群遮挡',
  stalled: '跟随卡顿',
  denied: '拒绝动态授权',
};
export const crowdScenes = {
  near: '两人靠近',
  crossing: '两人交叉',
  swapped: '交叉后换位',
  covered: '前后遮挡',
  departed: '一人离开',
  turned: '一人转头',
};
const scenes = [
  'group',
  'empty',
  'timeout',
  'threshold',
  'margin',
  ...Object.keys(crowdScenes),
  ...Object.keys(movingScenes),
];
export const dynamic = (scene) => Object.prototype.hasOwnProperty.call(movingScenes, scene);
// JPEG-style SOF for the production lens's header-only aspect ratio reader.
const marker = [
  255, 216, 255, 239, 0, 12, 74, 73, 78, 71, 89, 85, 45, 0, 0, 0, 255, 192, 0, 11, 8, 2, 28, 3, 192,
  1, 1, 17, 0, 255, 217,
];

export function syntheticShot(scene, seq = 0) {
  const index = scenes.indexOf(scene);
  if (index < 0 || !Number.isInteger(seq) || seq < 0 || seq > 1023 || (seq && !dynamic(scene)))
    throw Error('invalid_scene');
  const bytes = Uint8Array.from(marker);
  bytes[13] = seq >> 8;
  bytes[14] = seq & 255;
  bytes[15] = index;
  return bytes;
}
export function decodeShot(bytes) {
  const scene = scenes[bytes?.[15]];
  const seq = bytes?.[13] * 256 + bytes?.[14];
  if (
    bytes?.length !== marker.length ||
    !scene ||
    seq > 1023 ||
    (seq && !dynamic(scene)) ||
    !marker.every((b, i) => (i >= 13 && i <= 15) || bytes[i] === b)
  )
    throw Error('bad_frame');
  return { scene, seq };
}
export const sceneOf = (bytes) => decodeShot(bytes).scene;

export function syntheticSource(scene, signal, { onFrame = () => {}, onStop = () => {} } = {}) {
  if (!dynamic(scene)) return null;
  if (signal.aborted) throw Error('cancelled');
  if (scene === 'denied') throw Error('permission');
  let seq = 0,
    closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', stop);
    onStop();
  }
  signal.addEventListener('abort', stop, { once: true });
  return {
    async next(request) {
      if (closed || signal.aborted || request.aborted) throw Error('cancelled');
      const buffer = syntheticShot(scene, seq).buffer;
      onFrame(seq++);
      return buffer;
    },
    stop,
  };
}
