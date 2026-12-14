// A little baleen whale drawn on a 32-cell grid. The flukes, near flipper,
// eyes and spout have their own beats. Rows are run-length painted at integer
// coordinates so the small, single-green lens never has resampled edges.
export const GREEN = '#40ff5e';
export const tint = (a) => 'rgba(64,255,94,' + Math.max(0, Math.min(1, a)) + ')';
const inks = { '#': GREEN, '+': '#31ba46', '-': '#1b6929', '~': '#0d3616', x: '#000000' };
export function bitmap(rows) {
  const runs = [];
  rows.forEach((row, y) => {
    for (let i = 0, j; i < row.length; i = j) {
      j = i + 1;
      while (row[j] === row[i]) j++;
      if (inks[row[i]]) runs.push([i, y, j - i, inks[row[i]]]);
    }
  });
  return runs;
}
export function print(ctx, runs, x, y, unit = 1, overlap = 0) {
  for (const [a, b, width, ink] of runs) {
    ctx.fillStyle = ink;
    ctx.fillRect(x + a * unit, y + b * unit, width * unit + overlap, unit + overlap);
  }
}
const body = bitmap([
  '..........#########',
  '.......####+++++++####',
  '.....###+++####++++++##',
  '....##+++##+++++++++++##',
  '...##++++++++++++++++++#',
  '..##+++++++++++++++++++##',
  '.##+++++++++++++++++++++#',
  '##++++++++++++++++++++++#',
  '++++++++++++++++++++++++#',
  '+++++++++++++++++++++++##',
  '##+++++++++++++++++xxxxx#',
  '.###+++++++---##########',
  '...##++----########---#',
  '....##############--##',
  '........############',
]);
const tails = [
  bitmap([
    '##.....##',
    '###...###',
    '.###.###',
    '..#####',
    '...###',
    '...##',
    '...###',
    '....####',
    '.....####',
    '.......###',
  ]),
  bitmap([
    '##',
    '####..##',
    '.######',
    '..####',
    '...##',
    '...###',
    '....####',
    '.....####',
    '.......###',
  ]),
  bitmap([
    '.....###',
    '###.###',
    '######',
    '..###',
    '...###',
    '....####',
    '.....####',
    '.......###',
  ]),
];
const fins = [
  bitmap(['xxx+', 'x+++#', 'x++++#', 'xx+++##', '.xx+++#', '...xx##']),
  bitmap(['xxx+', 'x++###', 'x+++++#', 'xx+++++#', '..xxxx##']),
  bitmap(['xx+++', 'x++++###', 'x+++++++#', '.xxxxxx##']),
];
const eyes = [
  bitmap(['.xx.', 'xxxx', 'x#xx', 'xxxx', '.xx.']),
  bitmap(['.xx.', 'x..x']),
  bitmap(['xxxx']),
  bitmap(['x.x', 'xxx', '.x.']),
];
export const heart = bitmap(['.##.##.', '#######', '#######', '.#####.', '..###..', '...#...']);
const spouts = [
  bitmap(['.##...##', '...#.#', '....#', '....#']),
  bitmap(['..#....#', '........', '...#.#', '....#']),
  bitmap(['..#...#', '.......', '.......', '....#']),
];
// Side view, on the whale's own grid. The far earpad passes behind the brow.
// The near pad sits between the flukes and eye, with one dark pixel of trim.
const farPad = bitmap([
  '..++',
  '..+#',
  '.x###',
  '.x#++#',
  '..x++#',
  '..x++#',
  '...x+#',
  '...x+#',
  '...x#',
]);
const band = bitmap([
  '.....#########',
  '...###+++++++###',
  '..##+xxxxxxxxx+##',
  '.##+x.........x+##',
  '.#+x...........x+#',
  'x##x............x#',
  'x##x',
  'x++x',
  'x##x',
]);
const nearPad = bitmap([
  '...xxx##xx',
  '..x#######x',
  '.x#+xxxxx+#x',
  'x#xx##x##xx#x',
  'x#x#######x#x',
  'x#xx#####xx#x',
  'x#+xx###xx+#x',
  'x#+xxx#xxx+#x',
  '.x#+xxxxx+#x',
  '..x#######x',
  '...xxxxxxx',
]);
export function heartAt(ctx, x, y, u = 2) {
  print(ctx, heart, Math.round(x - u * 3.5), Math.round(y - u * 3), u);
}
export function whale(
  ctx,
  x,
  y,
  unit,
  time,
  { joy = 0, flip = false, spout = false, angle = 0, alpha = 1, sing = 0, headset = false } = {},
) {
  const beat = time * (1 + joy * 0.85);
  const pose = [0, 1, 2, 1][Math.floor(beat / 165) % 4];
  const blink = beat % 3360 > 3200;
  const eye = blink ? 2 : joy > 0.86 ? 3 : joy > 0.43 ? 1 : 0;
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  if (angle) ctx.rotate(angle);
  if (flip) ctx.scale(-1, 1);
  ctx.globalAlpha = alpha;
  const ox = -17 * unit,
    oy = -7 * unit;
  // A subpixel overlap removes seams only on rotated splash frames.
  function part(pixels, col, row) {
    print(ctx, pixels, ox + col * unit, oy + row * unit, unit, angle ? 0.88 : 0);
  }
  part(tails[pose], 0, 1 + pose);
  if (headset) part(farPad, 29, -1);
  part(body, 7, 0);
  if (headset) {
    part(band, 14, -4);
    part(nearPad, 9, 0);
  }
  part(fins[pose], 15, 10);
  part(eyes[eye], 23, eye === 0 ? 4 : eye === 2 ? 7 : 6);
  ctx.fillStyle = GREEN;
  ctx.fillRect(21 * unit + ox, oy + 9 * unit, 3 * unit, unit);
  if (joy > 0.43) {
    ctx.fillStyle = '#000000';
    ctx.fillRect(26 * unit + ox, oy + 9 * unit, unit, unit);
  }
  if (sing > 0.06) {
    // Lower lip follows the pitch of the head, in the whale's own coordinates.
    const gap = Math.round(unit * 1.22 * sing);
    ctx.fillStyle = '#000';
    ctx.fillRect(26 * unit + ox, oy + 10 * unit, 5 * unit, unit + gap);
    ctx.fillStyle = GREEN;
    ctx.fillRect(27 * unit + ox, oy + 11 * unit + gap, 4 * unit, unit);
  }
  if (spout) {
    const moment = beat % 3100;
    if (moment < 1430) {
      const rise = moment / 1430;
      part(spouts[Math.min(2, Math.floor(rise * 3))], 15, -4 - Math.round(rise * 2));
      if (moment > 280 && moment < 1240) {
        const u = Math.max(1, Math.round(unit * 0.61));
        heartAt(ctx, ox + 19 * unit, oy - (6 + Math.round(rise * 3)) * unit, u);
      }
    }
  }
  ctx.restore();
}

const symbols = {
  caution: [
    '.....#.....',
    '....###....',
    '...##.##...',
    '...#.#.#...',
    '..##.#.##..',
    '..#..#..#..',
    '.##.....##.',
    '.#...#...#.',
    '##.......##',
    '###########',
  ],
  envelope: [
    '.#############.',
    '##...........##',
    '#.##.......##.#',
    '#...##...##...#',
    '#.....###.....#',
    '#...##...##...#',
    '#.##.......##.#',
    '##...........##',
    '.#############.',
  ],
  headphones: [
    '.....#####.....',
    '...###...###...',
    '..##.......##..',
    '.##.........##.',
    '.#...........#.',
    '##...........##',
    '####.......####',
    '####.......####',
    '####.......####',
    '####.......####',
    '.###.......###.',
  ],
  up: ['...#...', '..###..', '.##.##.', '##...##'],
  down: ['##...##', '.##.##.', '..###..', '...#...'],
  tide: ['.....#.', '....###', '.##....', '##.##.#', '.....#.', '.##....', '#..####'],
  trend: ['......#', '.....##', '..#...#', '.#.#.#.', '#...#..', '.......', '#######'],
  gear: ['...#...', '.#####.', '.##.##.', '##...##', '.##.##.', '.#####.', '...#...'],
  id: ['..###..', '..###..', '..###..', '.......', '.#####.', '#######', '#######'],
  heart: ['.##.##.', '#######', '#######', '.#####.', '..###..', '...#...'],
  sliders: ['..#....', '#######', '..#....', '....#..', '#######', '....#..'],
  link: ['.#####.', '#.....#', '..###..', '.#...#.', '...#...'],
  send: ['#######', '#.....#', '##...##', '#.#.#.#', '#..#..#', '#.....#', '#######'],
  voice: ['...#...', '.#.#...', '.#.#.#.', '#######', '.#.#.#.', '...#.#.', '...#...'],
  ask: ['.#####.', '#.....#', '#.#.#.#', '#.....#', '#######', '..##...', '..#....'],
  arrow: ['#....', '##...', '.##..', '..##.', '.##..', '##...', '#....'],
  sun: ['...#...', '...#...', '..###..', '#######', '..###..', '...#...', '...#...'],
  check: ['......#', '.....##', '....##.', '#..##..', '.###...', '..#....'],
  dot: ['.###.', '#####', '#####', '#####', '.###.'],
};
export function icon(ctx, name, x, y, u = 2, alpha = 1) {
  const rows = symbols[name];
  const left = Math.round(x - (rows[0].length * u) / 2),
    top = Math.round(y - (rows.length * u) / 2);
  ctx.fillStyle = tint(alpha);
  rows.forEach((line, i) => {
    for (let j = 0; j < line.length; j++)
      if (line[j] === '#') ctx.fillRect(left + j * u, top + i * u, u, u);
  });
}

const digitMap = Object.fromEntries(
  Object.entries({
    0: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    2: ['####.', '....#', '....#', '.###.', '#....', '#....', '#####'],
    3: ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
    4: ['#...#', '#...#', '#...#', '#####', '....#', '....#', '....#'],
    5: ['#####', '#....', '#....', '####.', '....#', '....#', '####.'],
    6: ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
    7: ['#####', '....#', '...#.', '..#..', '..#..', '.#...', '.#...'],
    8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
    9: ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
    '.': ['.', '.', '.', '.', '.', '.', '#'],
  }).map(([key, rows]) => [key, bitmap(rows)]),
);
export function pixels(ctx, str, x, y, u) {
  for (const c of str) {
    print(ctx, digitMap[c], x, y, u);
    x += (c === '.' ? 2 : 6) * u;
  }
  return x - u;
}
