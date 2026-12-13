// Two small protections the core uses on every host: a limit on how many
// requests one client may make a minute, and a message to the operator when
// something fails that should not have.

/** The header each host fills in with the address of whoever is asking. A value sent by the client is replaced. */
export const CLIENT_HEADER = 'x-beeduck-client';

/**
 * Counts requests per key in one-minute windows. `allow` returns false once a
 * key has had `limit` requests in its window. A limit of 0 allows everything.
 */
export function rateLimiter(limit: number, windowMs = 60_000) {
  const hits = new Map<string, { windowStart: number; count: number }>();
  return {
    allow(key: string, now = Date.now()): boolean {
      if (limit <= 0) return true;
      // Forget finished windows now and then, so the list cannot grow without end.
      if (hits.size > 10_000) for (const [name, entry] of hits) if (now - entry.windowStart > windowMs) hits.delete(name);
      const entry = hits.get(key);
      if (!entry || now - entry.windowStart > windowMs) { hits.set(key, { windowStart: now, count: 1 }); return true; }
      return ++entry.count <= limit;
    },
  };
}

/**
 * Tells the operator about an unexpected failure by posting to a webhook
 * (Discord and Slack both take this shape). The same failure is sent at most
 * once every ten minutes, and no more than ten messages go out an hour, so a
 * fault that repeats cannot flood the channel. The message names the request
 * and the error; it never includes what the request carried.
 */
export function alerter(webhook: string | undefined, send: typeof fetch = fetch) {
  const lastSent = new Map<string, number>();
  let hourStart = 0;
  let sentThisHour = 0;
  return {
    report(error: unknown, where: string, now = Date.now()): void {
      if (!webhook) return;
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const key = `${where} ${message}`;
      const before = lastSent.get(key);
      if (before !== undefined && now - before < 600_000) return;
      if (now - hourStart > 3_600_000) { hourStart = now; sentThisHour = 0; }
      if (++sentThisHour > 10) return;
      if (lastSent.size > 500) lastSent.clear();
      lastSent.set(key, now);
      const trace = error instanceof Error && error.stack ? error.stack.split('\n').slice(1, 5).map((line) => line.trim()).join('\n') : '';
      const text = `BeeDuck failed on ${where}\n${message}${trace ? `\n${trace}` : ''}`.slice(0, 1800);
      // Not awaited: the person whose request failed should not also wait for this.
      void send(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text, text }) }).catch(() => {});
    },
  };
}
