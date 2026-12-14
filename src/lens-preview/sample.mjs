// A short test chime in memory. It is labelled as synthetic, never as speech
// by the user, and is not played automatically on either side.
export function exampleClip(count = 1600, rate = 8000) {
  const bytes = new ArrayBuffer(44 + count * 2),
    v = new DataView(bytes);
  const word = (n, t) => [...t].forEach((x, i) => v.setUint8(n + i, x.charCodeAt(0)));
  const u16 = (n, x) => v.setUint16(n, x, true),
    u32 = (n, x) => v.setUint32(n, x, true);
  word(0, 'RIFF');
  u32(4, bytes.byteLength - 8);
  word(8, 'WAVEfmt ');
  u32(16, 16);
  u16(20, 1);
  u16(22, 1);
  u32(24, rate);
  u32(28, rate * 2);
  u16(32, 2);
  u16(34, 16);
  word(36, 'data');
  u32(40, count * 2);
  for (let i = 0; i < count; i++)
    v.setInt16(
      44 + 2 * i,
      Math.round(2600 * Math.sin((2 * Math.PI * 440 * i) / rate) * Math.sin((Math.PI * i) / count)),
      true,
    );
  return bytes;
}
