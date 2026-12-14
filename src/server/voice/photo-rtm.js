/** Resize the device photo in the relay browser to fit one RTM user message. */
export async function encodeForRtm(image, mimeType) {
  const source = new Image();
  source.src = `data:${mimeType};base64,${image}`;
  await source.decode();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  // The RTM payload has a 32 KiB ceiling, including the base64 text and its JSON envelope.
  for (const edge of [1280, 1024, 800, 640, 480, 320]) {
    const scale = Math.min(1, edge / Math.max(source.naturalWidth, source.naturalHeight));
    canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.8, 0.6, 0.42]) {
      const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
      if (data && data.length <= 31 * 1024) return data;
    }
  }
  throw new Error('PHOTO_TOO_LARGE');
}

/** Return only aggregate luminance and dimensions for one decoded image. */
export async function measurePhoto(encoded, mimeType, checkDark = false) {
  const photo = new Image();
  photo.src = `data:${mimeType};base64,${encoded}`;
  await photo.decode();
  const scale = Math.min(1, 128 / Math.max(photo.naturalWidth, photo.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(photo.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(photo.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const lumas = new Uint8Array(rgba.length / 4);
  let sum = 0,
    dark = 0;
  for (let i = 0; i < lumas.length; i++) {
    const offset = i * 4;
    const luma = Math.round(
      0.2126 * rgba[offset] + 0.7152 * rgba[offset + 1] + 0.0722 * rgba[offset + 2],
    );
    lumas[i] = luma;
    sum += luma;
    if (luma < 20) dark++;
  }
  lumas.sort();
  const sample = {
    width: photo.naturalWidth,
    height: photo.naturalHeight,
    mean: Math.round(sum / lumas.length),
    p95: lumas[Math.floor(0.95 * lumas.length)],
    nearBlackPct: Math.round((100 * dark) / lumas.length),
  };
  if (checkDark) {
    // The glasses returned mean=1, p95=1 on a 0–255 scale for the failed shots.
    const nearlyBlack = sample.mean <= 2 && sample.p95 <= 3 && sample.nearBlackPct >= 98;
    sample.dark = nearlyBlack && !hasBrightDetail(photo);
  }
  return sample;
}

// The thumbnail can miss a small sign. Look for even a small cluster of brighter
// pixels at the highest RTM output resolution before declaring the frame empty.
function hasBrightDetail(photo) {
  const scale = Math.min(1, 1280 / Math.max(photo.naturalWidth, photo.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(photo.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(photo.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const columns = Math.ceil(canvas.width / 8);
  const tiles = new Uint8Array(columns * Math.ceil(canvas.height / 8));
  const scatteredLimit = Math.max(16, Math.ceil(canvas.width * canvas.height * 0.001));
  let bright = 0;
  let offset = 0;
  for (let y = 0; y < canvas.height; y++) {
    const row = Math.floor(y / 8) * columns;
    for (let x = 0; x < canvas.width; x++, offset += 4) {
      const luma = 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2];
      if (luma < 32) continue;
      if (++tiles[row + Math.floor(x / 8)] >= 8 || ++bright >= scatteredLimit) return true;
    }
  }
  return false;
}

/** Reject only confidently empty frames on the newer native-camera path. */
export async function deliverPhoto(image, mimeType, sender, { report, checkDark = false } = {}) {
  let jpeg;
  try {
    jpeg = await encodeForRtm(image, mimeType);
  } catch {
    return 'invalid';
  }
  if (report || checkDark) {
    const samples = Promise.all([
      measurePhoto(image, mimeType, checkDark),
      measurePhoto(jpeg, 'image/jpeg', checkDark),
    ]);
    if (report) void samples.then(([source, sent]) => report(source, sent)).catch(() => {});
    if (checkDark) {
      // An unavailable measurement cannot establish darkness.
      const measured = await samples.catch(() => null);
      if (measured && measured.every((sample) => sample.dark)) return 'dark';
    }
  }
  return sender.publish(jpeg);
}

/** Resolve only after the agent acknowledges this photo in its conversation context. */
export function createPhotoSender(client, account, timeout = 12000) {
  let active;
  let closed = false;
  function onMessage(event) {
    if (!active || event.publisher !== account.agentUserId) return;
    if (event.channelType !== 'USER' && event.channelName !== account.channel) return;
    try {
      const data =
        typeof event.message === 'string' ? event.message : new TextDecoder().decode(event.message);
      const envelope = JSON.parse(data);
      if (
        envelope.module !== 'context' ||
        !['message.info', 'message.error'].includes(envelope.object)
      )
        return;
      const detail = JSON.parse(envelope.message);
      if (detail.uuid !== active.uuid) return;
      active.finish(envelope.object === 'message.info' ? 'received' : 'rejected');
    } catch {
      // Other RTM messages and malformed receipts do not acknowledge this image.
    }
  }
  client.addEventListener('message', onMessage);
  return {
    publish(image) {
      if (closed) return Promise.resolve('unavailable');
      if (active) return Promise.resolve('busy');
      const uuid = crypto.randomUUID();
      return new Promise((resolve) => {
        const finish = (result) => {
          if (active?.uuid !== uuid) return;
          clearTimeout(timer);
          active = undefined;
          resolve(result);
        };
        const timer = setTimeout(() => finish('timeout'), timeout);
        active = { uuid, finish };
        Promise.resolve()
          .then(() => {
            if (active?.uuid !== uuid) return;
            return client.publish(
              account.agentUserId,
              JSON.stringify({ uuid, image_url: '', image_base64: image }),
              { channelType: 'USER', customType: 'image.upload' },
            );
          })
          .catch(() => finish('unavailable'));
      });
    },
    close() {
      closed = true;
      active?.finish('unavailable');
      client.removeEventListener('message', onMessage);
    },
  };
}
