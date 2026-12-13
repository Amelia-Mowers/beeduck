// Answers a request for part of a file ("Range: bytes=..."). Safari and
// iPhones will not play a video from a server that cannot do this.

/** The whole body, or the part the Range header asks for, with the headers that say which. */
export function ranged(body: Uint8Array, range: string | null, headers: Record<string, string>): Response {
  const all = { ...headers, 'accept-ranges': 'bytes' };
  const asked = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
  if (!asked || (asked[1] === '' && asked[2] === '')) return new Response(body as BodyInit, { status: 200, headers: all });
  const size = body.byteLength;
  // "bytes=-500" is the last 500 bytes; "bytes=100-" runs to the end.
  const start = asked[1] === '' ? Math.max(0, size - Number(asked[2])) : Number(asked[1]);
  const end = asked[1] === '' || asked[2] === '' ? size - 1 : Math.min(Number(asked[2]), size - 1);
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...all, 'content-range': `bytes */${size}` } });
  return new Response(body.subarray(start, end + 1) as BodyInit, { status: 206, headers: { ...all, 'content-range': `bytes ${start}-${end}/${size}` } });
}
