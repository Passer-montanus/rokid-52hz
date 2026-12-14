// Read just the encoded frame header. An EXIF rotation also rotates the aspect.
// A measured image rectangle is not a calibrated overlay in the wearer's field.
export function photoSize(bytes) {
  try {
    const d = new DataView(bytes);
    const u16 = (p, le = false) => d.getUint16(p, le);
    const u32 = (p, le = false) => d.getUint32(p, le);
    const size = (w, h) => (w && h && w <= 65535 && h <= 65535 ? { w, h } : null);
    if (u32(0) === 0x89504e47 && u32(12) === 0x49484452) return size(u32(16), u32(20));
    if (u16(0) !== 0xffd8) return null;
    let swap = false;
    for (let p = 2; p + 4 <= d.byteLength;) {
      if (d.getUint8(p++) !== 255) return null;
      const marker = d.getUint8(p++);
      if (marker === 0xda || marker === 0xd9) break;
      const len = u16(p);
      if (len < 2 || p + len > d.byteLength) return null;
      if (marker === 0xe1 && len >= 16 && u32(p + 2) === 0x45786966) {
        const t = p + 8,
          le = u16(t) === 0x4949;
        const dir = t + u32(t + 4, le),
          n = u16(dir, le);
        for (let i = 0; i < n && dir + 14 + 12 * i <= p + len; i++) {
          const row = dir + 2 + 12 * i;
          if (u16(row, le) === 0x112) swap = [5, 6, 7, 8].includes(u16(row + 8, le));
        }
      }
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        )
      ) {
        const w = u16(p + 5),
          h = u16(p + 3);
        return swap ? size(h, w) : size(w, h);
      }
      p += len;
    }
  } catch {
    /* Unknown encoding: omit the guide until the server provides w,h. */
  }
  return null;
}

export function viewport(width, height, frame) {
  const compact = height < 215;
  const top = compact ? 8 : 24,
    bottom = compact ? 42 : 72;
  const area = height - top - bottom;
  const scale = Math.min((width - 36) / frame.w, area / frame.h);
  const w = frame.w * scale,
    h = frame.h * scale;
  return { x: (width - w) / 2, y: top + (area - h) / 2, w, h };
}
export function mapBox(area, box) {
  return {
    x: area.x + area.w * box[0],
    y: area.y + area.h * box[1],
    w: box[2] * area.w,
    h: box[3] * area.h,
  };
}
