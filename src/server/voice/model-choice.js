import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { readWhaleFile, saveWhaleFile } from '../whale-profile.mjs';
import { ServiceError } from './errors.js';
import { readBody } from './http.js';

export const assistants = Object.freeze(['gemini-live', 'minimax']);
const validate = (value) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  Object.hasOwn(value, 'selected') &&
  assistants.includes(value.selected);

// Keep each sender's selection under its own profile root. An invalid saved
// choice never silently redirects an utterance to a different provider.
export function modelChoice({ file, initial, providers }) {
  function inspectFile() {
    const dir = lstatSync(dirname(file));
    const owner = process.getuid?.();
    const saved = lstatSync(file, { throwIfNoEntry: false });
    if (
      !dir.isDirectory() ||
      (owner !== undefined && (dir.uid !== owner || (saved && saved.uid !== owner))) ||
      dir.mode & 0o077 ||
      (saved && (!saved.isFile() || saved.nlink !== 1 || saved.mode & 0o077 || saved.size > 512))
    )
      throw Error('invalid_preference_file');
    return Boolean(saved);
  }
  let selected = initial;
  if (file) {
    try {
      if (inspectFile())
        selected = readWhaleFile(file, (obj) => (validate(obj) ? obj.selected : null));
    } catch {
      selected = null;
    }
  }
  const view = () => ({
    selected: providers.has(selected) ? selected : null,
    available: assistants.filter((id) => providers.has(id)),
  });
  let ticket = 0,
    committed = 0;
  return {
    current: () => providers.get(selected),
    async handle(req, res, reply) {
      if (req.method === 'GET') return reply(200, view());
      if (req.method !== 'POST') return reply(405, { error: 'method' });
      const order = ++ticket;
      const data = await readBody(req, 256);
      if (res.destroyed || !req.complete) return;
      if (!validate(data)) throw new ServiceError(400, 'invalid_model');
      if (!providers.has(data.selected)) throw new ServiceError(409, 'model_unavailable');
      if (order < committed) throw new ServiceError(409, 'stale_operation');
      if (file) {
        try {
          inspectFile();
          saveWhaleFile(file, { selected: data.selected });
        } catch {
          throw new ServiceError(503, 'settings_unavailable');
        }
      }
      committed = order;
      selected = data.selected;
      reply(200, view());
    },
  };
}
