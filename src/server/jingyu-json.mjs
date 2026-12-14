// Server-to-server calls only. Do not follow a redirect with a credential or
// let error details from a provider enter a client response or diagnostics.
export async function postJson(fetcher, url, token, payload, signal, limit) {
  signal.throwIfAborted();
  const bytes = Buffer.alloc(limit);
  try {
    const response = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw Error();
    }
    let used = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      if (used + chunk.length > limit) throw Error();
      bytes.set(chunk, used);
      used += chunk.length;
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
  } catch {
    throw Error('remote_unavailable');
  } finally {
    bytes.fill(0);
  }
}
