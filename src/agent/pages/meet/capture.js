import wx from 'wx';

const err = (name) => new Error(name);
const cap = 8 * 1024 * 1024;
function ensureActive(signal) {
  if (signal.aborted) throw err('cancelled');
}
async function cameraError(e) {
  if (
    ['NotAllowedError', 'SecurityError'].includes(e?.name) ||
    /permission denied|not allowed|permission.*denied|权限/i.test(e?.message || '')
  )
    return err('permission');
  if (['image', 'large', 'cancelled', 'followUnavailable'].includes(e?.message)) return e;
  try {
    const nav = typeof navigator === 'undefined' ? globalThis.navigator : navigator;
    const status = await nav?.permissions?.query?.({ name: 'camera' });
    if (status?.state === 'denied') return err('permission');
  } catch {}
  return err('camera');
}
async function smallPhoto(blob, signal) {
  ensureActive(signal);
  if (!blob?.size) throw err('image');
  if (
    blob.size > 360000 &&
    typeof createImageBitmap === 'function' &&
    typeof createImageBlob === 'function'
  ) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob, { resizeWidth: 1120, resizeQuality: 'medium' });
      ensureActive(signal);
      const compressed = await createImageBlob(bitmap, { type: 'image/jpeg', quality: 0.82 });
      if (compressed.size > 0 && compressed.size < blob.size) blob = compressed;
    } catch {
      ensureActive(signal);
    } finally {
      bitmap?.close();
    }
  }
  if (blob.size > cap) throw err('large');
  const bytes = await blob.arrayBuffer();
  ensureActive(signal);
  return bytes;
}

// Run the camera call on the same stack as the wearer's tap. A different
// camera path may be tried ONLY on a separate tap following a camera error.
export async function captureStill(signal, alternate = false) {
  ensureActive(signal);
  let blob;
  try {
    const camera = wx.media?.createCameraContext?.();
    if (!camera?.takePhoto) throw err('camera');
    const settings = alternate
      ? { mode: 'wide', quality: 'low', enableSystemPreview: true }
      : { mode: 'default', quality: 'normal', enableSystemPreview: false };
    const shot = await camera.takePhoto(settings);
    ensureActive(signal);
    if (!shot?.data?.byteLength) throw err('image');
    const src = shot.data;
    const bytes = ArrayBuffer.isView(src)
      ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
      : new Uint8Array(src);
    if (
      bytes.length <= 360000 ||
      typeof createImageBitmap !== 'function' ||
      typeof createImageBlob !== 'function'
    ) {
      if (bytes.length > cap) throw err('large');
      return bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    }
    blob = new Blob([bytes], { type: shot.mimeType || 'image/jpeg' });
  } catch (e) {
    throw await cameraError(e);
  }
  return smallPhoto(blob, signal);
}

// Capability checks run on the originating user gesture. A missing adapter
// synchronously returns null so the still camera can use that same gesture.
// A rejected permission is an error and is never retried with another API.
export function openFollow(signal) {
  ensureActive(signal);
  const devices =
    typeof navigator === 'undefined' ? globalThis.navigator?.mediaDevices : navigator.mediaDevices;
  const Capture = typeof ImageCapture === 'function' ? ImageCapture : globalThis.ImageCapture;
  const encode =
    typeof createImageBlob === 'function' ? createImageBlob : globalThis.createImageBlob;
  if (
    typeof devices?.getUserMedia !== 'function' ||
    typeof Capture !== 'function' ||
    typeof Capture.prototype?.grabFrame !== 'function' ||
    typeof encode !== 'function'
  )
    return null;
  return acquire();

  async function acquire() {
    let stream,
      track,
      camera,
      bitmap,
      busy = false,
      closed = false;
    function releaseBitmap() {
      const value = bitmap;
      bitmap = null;
      try {
        value?.close();
      } catch {}
    }
    function stop() {
      closed = true;
      signal.removeEventListener?.('abort', stop);
      track?.removeEventListener?.('ended', stop);
      releaseBitmap();
      // If permission completes after an abort, the late stream must also close.
      const source = stream;
      stream = null;
      camera = null;
      if (source)
        for (const item of source.getTracks()) {
          try {
            item.stop();
          } catch {}
        }
    }
    function guard(nextSignal) {
      if (closed || signal.aborted || nextSignal?.aborted) throw err('cancelled');
      if (track?.readyState === 'ended') throw err('camera');
    }
    async function next(nextSignal) {
      guard(nextSignal);
      if (busy) throw err('busy');
      busy = true;
      if (nextSignal !== signal) nextSignal?.addEventListener('abort', stop, { once: true });
      try {
        bitmap = await camera.grabFrame();
        guard(nextSignal);
        const blob = await encode(bitmap, { type: 'image/jpeg', quality: 0.76 });
        releaseBitmap();
        guard(nextSignal);
        if (!blob?.size || blob.size > cap) throw err(blob?.size ? 'large' : 'image');
        const bytes = await blob.arrayBuffer();
        if (closed || signal.aborted || nextSignal?.aborted || track?.readyState === 'ended') {
          if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
          guard(nextSignal);
        }
        if (!bytes?.byteLength || bytes.byteLength > cap)
          throw err(bytes?.byteLength ? 'large' : 'image');
        return bytes;
      } catch (e) {
        stop();
        if (e?.name === 'NotSupportedError') throw err('followUnavailable');
        throw await cameraError(e);
      } finally {
        releaseBitmap();
        busy = false;
        if (nextSignal !== signal) nextSignal?.removeEventListener('abort', stop);
      }
    }
    signal.addEventListener('abort', stop, { once: true });
    try {
      stream = await devices.getUserMedia({
        video: { width: 960, height: 540, frameRate: 5 },
        audio: false,
      });
      guard();
      track = stream.getVideoTracks()[0];
      if (!track || stream.getAudioTracks?.().length) {
        stop();
        throw err('camera');
      }
      camera = new Capture(track);
      track.addEventListener?.('ended', stop, { once: true });
      guard();
      return { next, stop };
    } catch (e) {
      stop();
      if (signal.aborted) throw err('cancelled');
      if (['NotSupportedError', 'OverconstrainedError', 'NotFoundError'].includes(e?.name)) {
        // Never open a second camera automatically after acquiring any track.
        if (track) throw err('followUnavailable');
        return null;
      }
      throw await cameraError(e);
    }
  }
}
