import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ServiceError } from './voice/errors.js';
import { validId } from './encounter-wire.mjs';
import { IMAGE_LIMIT, imageType } from './jingyu-frames.mjs';
import { validPlace } from './jingyu-nearby.mjs';

// A single atomic rename commits metadata and original bytes together. A fixed
// header lets listing read only metadata, even for a history of large photos.
const HEADER = 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const unavailable = () => new ServiceError(503, 'memory_unavailable');
const missing = () => new ServiceError(404, 'snapshot_unavailable');

function guarded(work) {
  try {
    return work();
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw unavailable();
  }
}
function syncDirectory(path) {
  const handle = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
function readExactly(fd, bytes) {
  let count = 0;
  while (count < bytes.length) {
    const length = readSync(fd, bytes, count, bytes.length - count);
    if (!length) throw unavailable();
    count += length;
  }
}
function metadata(value, expected, length, stageWearable) {
  const { id, route, at, place, score, appliedThreshold, hasSnapshot, feedback } = value;
  const includesBytes = length > 0;
  if (
    id !== expected ||
    !validId(id) ||
    !['personal', 'nearby'].includes(route) ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !(place === null || validPlace(place)) ||
    (stageWearable && place !== null) ||
    (feedback !== undefined &&
      (!stageWearable || route !== 'personal' || !['like', 'dislike'].includes(feedback))) ||
    !Number.isInteger(score) ||
    !Number.isInteger(appliedThreshold) ||
    appliedThreshold < 0 ||
    score <= appliedThreshold ||
    score > 100 ||
    hasSnapshot !== (route === 'personal') ||
    hasSnapshot !== includesBytes ||
    length < 0 ||
    length > IMAGE_LIMIT
  )
    throw unavailable();
  return {
    id,
    route,
    at,
    place,
    score,
    appliedThreshold,
    hasSnapshot,
    ...(feedback && { feedback }),
  };
}

export function createMemories(directory, { stageWearable = false } = {}) {
  let recovered = false;
  function files(create = false) {
    if (!directory) {
      if (create) throw unavailable();
      return false;
    }
    if (create && mkdirSync(directory, { recursive: true, mode: 0o700 }))
      syncDirectory(dirname(directory));
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory() || info.mode & 0o077) throw unavailable();
    if (!recovered) {
      // A process interrupted before rename may leave one incomplete private file.
      for (const name of readdirSync(directory)) {
        if (name.endsWith('.pending') && validId(name.slice(0, -8)))
          unlinkSync(join(directory, name));
      }
      recovered = true;
    }
    return true;
  }
  function path(id, extension = '.jym') {
    if (!validId(id)) throw new ServiceError(400, 'invalid_memory');
    return join(directory, id + extension);
  }
  function save(item, snapshot) {
    return guarded(() => {
      const data = metadata(item, item.id, snapshot?.length ?? 0, stageWearable);
      if (snapshot && !imageType(snapshot)) throw unavailable();
      const bytes = Buffer.from(
        JSON.stringify({
          version: 1,
          ...data,
          sha256: snapshot ? digest(snapshot) : null,
        }),
      );
      if (bytes.length > HEADER || !files(true)) throw unavailable();
      const header = Buffer.alloc(HEADER, 32);
      bytes.copy(header);
      const pending = path(item.id, '.pending');
      const fd = openSync(pending, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, header);
          if (snapshot) writeFileSync(fd, snapshot);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(pending, path(item.id));
        syncDirectory(directory);
      } catch (error) {
        try {
          unlinkSync(pending);
        } catch {}
        throw error;
      }
    });
  }
  function read(id, photo) {
    let fd;
    try {
      fd = openSync(path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT' && photo) throw missing();
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077) throw unavailable();
      const header = Buffer.alloc(HEADER);
      readExactly(fd, header);
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(header));
      if (value.version !== 1) throw unavailable();
      const item = metadata(value, id, info.size - HEADER, stageWearable);
      if (!photo) return item;
      if (!item.hasSnapshot) throw missing();
      const bytes = Buffer.alloc(info.size - HEADER);
      try {
        readExactly(fd, bytes);
        const type = imageType(bytes);
        if (!type || digest(bytes) !== value.sha256) throw unavailable();
        return { type, bytes, item };
      } catch (error) {
        bytes.fill(0);
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }
  return {
    save,
    // A private annotation belongs to the saved item. It never updates the
    // profile, feeds the matcher, or resurrects a deleted image from a round.
    ...(stageWearable && {
      mark(id, feedback) {
        return guarded(() => {
          if (!['like', 'dislike'].includes(feedback) || !files())
            throw new ServiceError(409, 'feedback_unavailable');
          const { item, bytes } = read(id, true);
          try {
            if (item.feedback !== feedback) save({ ...item, feedback }, bytes);
            return { ok: true, saved: true };
          } finally {
            bytes.fill(0);
          }
        });
      },
    }),
    items: () =>
      guarded(() => {
        if (!files()) return [];
        return readdirSync(directory)
          .filter((name) => name.endsWith('.jym') && validId(name.slice(0, -4)))
          .map((name) => read(name.slice(0, -4), false))
          .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
      }),
    snapshot: (id) =>
      guarded(() => {
        if (!files()) throw missing();
        const { type, bytes } = read(id, true);
        return { type, bytes };
      }),
    remove: (id) =>
      guarded(() => {
        if (!files()) return;
        try {
          unlinkSync(path(id));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        syncDirectory(directory);
      }),
  };
}
