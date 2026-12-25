// Responses for the service worker simulations (verify-offline.mjs, test-chapter-refresh.mjs).
// Node 22 (undici 6.21) reports a Response as already consumed once a clone of it has been garbage
// collected, which browsers never do. Here clone() makes an independent copy of the same bytes and
// still throws after the body has been read.
export function simResponse(body, init) {
  const res = new Response(body, init);
  res.clone = () => {
    if (res.bodyUsed) throw new TypeError('Response.clone: Body has already been consumed.');
    return simResponse(body, init);
  };
  return res;
}

// Like the real Cache.put: reads the body, so the caller cannot use it again, and keeps a copy.
export async function takeResponse(res) {
  const body = new Uint8Array(await res.arrayBuffer());
  return { body, init: { status: res.status, statusText: res.statusText, headers: [...res.headers] } };
}

// Like the real Cache.match: every hit is a new Response.
export const storedResponse = (entry) => entry && simResponse(entry.body, entry.init);
