// Virtual configuration supplied only to Ink Web on the isolated Mac. Its
// encoder cannot encode ImageCapture frames. No physical media API is called.
import { syntheticSource } from './simulated-source.js';
import { demoSpeech } from './demo-speech.js';
const url = '@@ORIGIN@@';
async function openFollow(signal) {
  const endpoint = url + '/ink-source';
  const selection = await fetch(endpoint, { signal, timeout: 1000 });
  if (!selection.ok) throw Error('offline');
  const { scene } = await selection.json();
  if (!scene) return null;
  return syntheticSource(scene, signal, {
    onStop: () => {
      void fetch(endpoint, { method: 'POST', timeout: 1000 }).catch(() => {});
    },
  });
}
async function select(signal) {
  const result = await fetch(url + '/ink-source', { signal, timeout: 1000 });
  if (!result.ok) throw Error('offline');
  return (await result.json()).sentence;
}
export default {
  role: 'sender',
  synthetic: true,
  url,
  authorization: 'simulator',
  openFollow,
  voice: demoSpeech(url, undefined, { select }),
};
