import { checkedPosition, validAreaName } from './visibility.js';

// Keep only a city / district. Never fall back to the formatted address,
// street, house number or a stringified coordinate.
function areaName(address, coarse) {
  const names = [];
  for (const name of [address?.city, address?.district]) {
    if (typeof name !== 'string') continue;
    const part = name.replace(/^ +| +$/g, '');
    if (!validAreaName(part) || (!coarse && [...part].length > 24) || names.includes(part))
      continue;
    names.push(part);
  }
  const area = names.join('');
  return validAreaName(area) ? area : names[0];
}

// The geolocation operation prompts at the wearer's request. Permission
// queries alone cannot ask for access. One-shot reads leave no watch ID.
export function locatePosition(
  signal,
  {
    geo = typeof navigator === 'undefined'
      ? globalThis.navigator?.geolocation
      : navigator.geolocation,
    Coder = typeof Geocoder === 'function' ? Geocoder : globalThis.Geocoder,
    now = () => Date.now(),
    schedule = (fn, ms) => setTimeout(fn, ms),
    cancel = (id) => clearTimeout(id),
  } = {},
) {
  return new Promise((resolve, reject) => {
    let finished = false,
      received = false,
      timer;
    function end(error, result) {
      if (finished) return;
      finished = true;
      if (timer != null) cancel(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(Error(error));
      else resolve(result);
    }
    const abort = () => end('cancelled');
    if (signal?.aborted) return abort();
    if (typeof geo?.getCurrentPosition !== 'function') return end('geo_unavailable');
    signal?.addEventListener('abort', abort, { once: true });
    timer = schedule(() => end('geo_timeout'), 4200);
    function located(fix) {
      if (finished || received) return;
      received = true;
      let position;
      try {
        const { latitude, longitude, accuracy } = fix?.coords || {};
        position = checkedPosition(
          { latitude, longitude, accuracy, timestamp: fix?.timestamp },
          now(),
          1000,
        );
      } catch (e) {
        end(e.message);
        return;
      }
      const done = (address) => {
        if (finished) return;
        const coarse = position.accuracy > 30;
        const place = areaName(address, coarse);
        if (coarse && !place) return end('geo_accuracy');
        end(null, place ? { position, place } : { position });
      };
      if (typeof Coder !== 'function') return done();
      cancel(timer);
      timer = schedule(() => done(), 850);
      try {
        const coder = new Coder({
          level: 'district',
          acceptLanguages: ['zh-CN', 'zh'],
          timeout: 750,
        });
        Promise.resolve(coder.getFromLocation(position.latitude, position.longitude)).then(
          done,
          () => done(),
        );
      } catch {
        done();
      }
    }
    function denied(error) {
      if (received) return;
      end(
        error?.code === 1 || error?.name === 'NotAllowedError'
          ? 'geo_denied'
          : error?.code === 3
            ? 'geo_timeout'
            : 'geo_unavailable',
      );
    }
    try {
      geo.getCurrentPosition(located, denied, {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 4000,
      });
    } catch (e) {
      denied(e);
    }
  });
}
