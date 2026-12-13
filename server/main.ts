// Entry point. Configuration comes from the environment so one command
// self-hosts it: BEEDUCK_DB, PORT, HOST, BEEDUCK_DEV_LOGIN, BEEDUCK_SECURE_COOKIES,
// BEEDUCK_URL (the public address), BEEDUCK_RATE_LIMIT (requests a minute per
// address, 0 for none), BEEDUCK_ALERT_WEBHOOK (where failures are reported), and for sign-in GITHUB_CLIENT_ID,
// GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.
import { startApp } from './app.ts';
import { oauthFrom, stripeFrom } from './env.ts';

const port = Number(process.env.PORT ?? 4477);
const app = await startApp({
  dbPath: process.env.BEEDUCK_DB ?? 'beeduck.db',
  port,
  host: process.env.HOST ?? '127.0.0.1',
  devLogin: process.env.BEEDUCK_DEV_LOGIN === '1',
  secureCookies: process.env.BEEDUCK_SECURE_COOKIES === '1',
  publicUrl: process.env.BEEDUCK_URL || undefined,
  rateLimit: process.env.BEEDUCK_RATE_LIMIT ? Number(process.env.BEEDUCK_RATE_LIMIT) : undefined,
  alertWebhook: process.env.BEEDUCK_ALERT_WEBHOOK || undefined,
  // A self-hosted server holds nobody to the free limits unless it is asked to.
  plans: process.env.BEEDUCK_PLANS === '1',
  waitMs: process.env.BEEDUCK_WAIT_MS ? Number(process.env.BEEDUCK_WAIT_MS) : undefined,
  oauth: oauthFrom(process.env),
  stripe: stripeFrom(process.env),
}).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`Port ${port} is already in use by another program. Pick another one, for example: PORT=${port + 1} npm run dev`);
  process.exit(1);
});
console.log(`BeeDuck listening on http://${process.env.HOST ?? '127.0.0.1'}:${app.port}`);
if (process.env.BEEDUCK_DEV_LOGIN === '1') console.log('Dev sign-in is ON: anyone who can reach this port can sign in as any name.');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { void app.close().then(() => process.exit(0)); });
}
