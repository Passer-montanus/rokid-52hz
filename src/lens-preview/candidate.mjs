import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { drawingBundle } from './build.mjs';
import { rehearsal, virtualClock } from './rehearsal.mjs';

const here = new URL('./', import.meta.url);
export async function buildCandidate() {
  const [bundle, shell, controls] = await Promise.all([
    drawingBundle({ senderOnly: true }),
    readFile(new URL('candidate-shell.html', here), 'utf8'),
    readFile(new URL('candidate-ui.js', here), 'utf8'),
  ]);
  const js = [bundle, virtualClock.toString(), rehearsal.toString(), controls].join('\n');
  return shell.replace('/* INLINE */', () => js.replace(/<\/script/gi, '<\\/script'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const output = new URL('candidate.html', here);
  await writeFile(output, await buildCandidate());
  console.log(fileURLToPath(output));
}
