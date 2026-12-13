// Reads sign-in settings from environment-style values, the same names on
// either server: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID,
// GOOGLE_CLIENT_SECRET. The *_URL values exist for tests, which stand in for
// the provider.
import type { Options, ProviderName } from './core.ts';

/** Payment settings: STRIPE_SECRET_KEY, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY and, once the webhook exists, STRIPE_WEBHOOK_SECRET. */
export function stripeFrom(env: Record<string, unknown>): Options['stripe'] {
  const value = (name: string): string | undefined => (typeof env[name] === 'string' && (env[name] as string).trim() !== '' ? (env[name] as string).trim() : undefined);
  const key = value('STRIPE_SECRET_KEY');
  const priceMonthly = value('STRIPE_PRICE_MONTHLY');
  const priceYearly = value('STRIPE_PRICE_YEARLY');
  if (!key || !priceMonthly || !priceYearly) return undefined;
  return { key, priceMonthly, priceYearly, webhookSecret: value('STRIPE_WEBHOOK_SECRET'), apiUrl: value('STRIPE_API_URL') };
}

export function oauthFrom(env: Record<string, unknown>): NonNullable<Options['oauth']> {
  const oauth: NonNullable<Options['oauth']> = {};
  const value = (name: string): string | undefined => (typeof env[name] === 'string' && env[name] !== '' ? env[name] as string : undefined);
  for (const provider of ['github', 'google'] as ProviderName[]) {
    const prefix = provider.toUpperCase();
    const clientId = value(`${prefix}_CLIENT_ID`);
    const clientSecret = value(`${prefix}_CLIENT_SECRET`);
    if (!clientId || !clientSecret) continue;
    oauth[provider] = { clientId, clientSecret, authorizeUrl: value(`${prefix}_AUTHORIZE_URL`), tokenUrl: value(`${prefix}_TOKEN_URL`), userUrl: value(`${prefix}_USER_URL`) };
  }
  return oauth;
}
