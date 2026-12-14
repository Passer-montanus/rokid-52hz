// Vision mode 2 supplies person rectangles and a shared foreground, with no
// instance labels. Keep all comparison data local to this pair of frames.
const COLS = 192;
const ROWS = 108;
const STRIDE = COLS + 2; // empty border for the four neighbour checks
const offsets = [-1, 1, -STRIDE, STRIDE];
const index = (x, y) => (y + 1) * STRIDE + x + 1;
const overlap = (a, w, b, v) => Math.max(0, Math.min(a + w, b + v) - Math.max(a, b));

function validBox(box, length) {
  if (!Array.isArray(box) || box.length !== length) return false;
  const [x, y, w, h, confidence = 1] = box;
  return (
    [x, y, w, h, confidence].every(Number.isFinite) &&
    x >= 0 &&
    y >= 0 &&
    w > 0 &&
    h > 0 &&
    x + w <= 1.0001 &&
    y + h <= 1.0001 &&
    (length === 4 || (box[4] >= 0 && box[4] <= 1))
  );
}

function adjacent([x, y, w, h], [a, b, u, v], firstUpdate) {
  // A first match can be a head-and-shoulder crop. Compare the top edges
  // rather than requiring the full body's vertical centre to stay put.
  const dx = Math.abs(a + u / 2 - x - w / 2);
  return (
    u >= w * 0.6 &&
    u <= w * (firstUpdate ? 2.1 : 1.5) &&
    v >= h * 0.65 &&
    v <= h * (firstUpdate ? 3 : 1.5) &&
    dx <= Math.min(0.12, Math.max(w, u) * 0.45) &&
    Math.abs(y - b) <= Math.min(0.12, Math.min(h, v) * 0.4) &&
    overlap(x, w, a, u) >= Math.min(w, u) * 0.5 &&
    overlap(y, h, b, v) >= Math.min(h, v) * 0.55
  );
}

function foreground(mask, [x, y, w, h], neighbours = []) {
  if (!Array.isArray(mask) || mask.length !== ROWS) return null;
  const left = Math.round(x * COLS),
    right = Math.round((x + w) * COLS);
  const top = Math.round(y * ROWS),
    bottom = Math.round((y + h) * ROWS);
  const width = right - left,
    height = bottom - top;
  if (width < 5 || height < 10) return null;
  const cells = new Uint8Array(STRIDE * (ROWS + 2));
  const cx = (left + right) / 2;
  let seed = -1,
    distance = Infinity,
    total = 0;
  for (let r = 0; r < ROWS; r++) {
    const row = mask[r];
    if (!Array.isArray(row) || row.length > COLS || row.length % 2) return null;
    for (let i = 0; i < row.length; i += 2) {
      const a = row[i],
        b = row[i + 1];
      if (
        !Number.isInteger(a) ||
        !Number.isInteger(b) ||
        a < 0 ||
        b > COLS ||
        a >= b ||
        (i > 0 && a <= row[i - 1])
      )
        return null;
      if (r < top || r >= bottom) continue;
      const begin = Math.max(a, left),
        end = Math.min(b, right);
      if (end - begin < 2) continue;
      // Even disjoint rectangles can be joined by one foreground run. Do
      // not cut it at the rectangle edge and silently attribute it to us.
      const v = (r + 0.5) / ROWS;
      for (const [nx, ny, nw, nh] of neighbours) {
        if (v >= ny && v < ny + nh && a < (nx + 0.75 * nw) * COLS && b > (nx + 0.25 * nw) * COLS)
          return null;
      }
      for (let c = begin; c < end; c++) {
        const k = index(c, r);
        cells[k] = 1;
        total++;
        const d = Math.abs(c + 0.5 - cx) / width + Math.abs((r + 0.5 - top) / height - 0.35);
        if (d < distance) {
          seed = k;
          distance = d;
        }
      }
    }
  }
  // Follow only the component through the upper torso. A second sizeable
  // component in the same rectangle makes the silhouette ambiguous.
  if (distance > 0.28 || total < width * height * 0.15) return null;
  const queue = new Uint16Array(total);
  queue[0] = seed;
  cells[seed] = 2;
  let size = 1,
    first = bottom,
    last = top;
  for (let i = 0; i < size; i++) {
    const k = queue[i];
    const r = Math.floor(k / STRIDE) - 1;
    first = Math.min(first, r);
    last = Math.max(last, r);
    for (const step of offsets) {
      const next = k + step;
      if (cells[next] !== 1) continue;
      cells[next] = 2;
      queue[size++] = next;
    }
  }
  if (size < total * 0.8 || first > top + height * 0.25 || last + 1 < top + height * 0.65)
    return null;
  return { cells, size, fill: size / (width * height), cx, top, left, right, first, last };
}

function continuous(old, current) {
  // Overlap alone would accept an arbitrarily narrow strip of the old body.
  if (Math.min(old.fill, current.fill) < 0.45 * Math.max(old.fill, current.fill)) return false;
  const dx = Math.round(current.cx - old.cx),
    dy = current.top - old.top;
  let shared = 0;
  for (let y = old.first; y <= old.last; y++) {
    if (y + dy < current.first || y + dy > current.last) continue;
    for (let x = old.left; x < old.right; x++) {
      if (x + dx < current.left || x + dx >= current.right) continue;
      if (old.cells[index(x, y)] === 2 && current.cells[index(x + dx, y + dy)] === 2) shared++;
    }
  }
  return shared >= 0.45 * Math.min(old.size, current.size);
}

function scanlines({ cells, left, right, first, last }) {
  const mask = Array.from({ length: ROWS }, () => []);
  for (let y = first; y <= last; y++) {
    let start = -1;
    for (let x = left; x <= right; x++) {
      if (x < right && cells[index(x, y)] === 2) {
        if (start < 0) start = x;
      } else if (start >= 0) {
        if (x - start >= 2) mask[y].push(start, x);
        start = -1;
      }
    }
  }
  return mask;
}

export function trackWhale(previous, frame) {
  if (
    !previous ||
    !frame ||
    previous.lock !== 0 ||
    (previous.state !== undefined && !['found', 'tracking'].includes(previous.state)) ||
    !Array.isArray(previous.boxes) ||
    previous.boxes.length !== 1 ||
    !validBox(previous.boxes[0], 4)
  )
    return null;
  const { w, h, boxes } = frame;
  if (
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    w <= 0 ||
    h <= 0 ||
    w !== previous.w ||
    h !== previous.h ||
    !Array.isArray(boxes) ||
    !boxes.length ||
    boxes.length > 20
  )
    return null;
  const before = previous.boxes[0];
  let selected;
  for (const box of boxes) {
    if (!validBox(box, 5)) return null;
    if (!adjacent(before, box, previous.state === 'found')) continue;
    if (selected || box[4] < 0.55) return null;
    selected = box;
  }
  if (!selected) return null;
  const [x, y, width, height] = selected;
  const neighbours = boxes.filter((box) => box !== selected);
  for (const box of neighbours) {
    if (overlap(x, width, box[0], box[2]) > 0.0001 && overlap(y, height, box[1], box[3]) > 0.0001)
      return null;
  }
  const old = foreground(previous.mask, before);
  const current = foreground(frame.mask, selected, neighbours);
  if (!old || !current || !continuous(old, current)) return null;
  return { w, h, mask: scanlines(current), boxes: [[x, y, width, height]], lock: 0 };
}
