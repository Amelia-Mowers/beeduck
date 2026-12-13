// Reads sign-in settings from environment-style values, the same names on
// either server: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID,
// GOOGLE_CLIENT_SECRET. The *_URL values exist for tests, which stand in for
// the provider.
import type { Options, ProviderName } from './core.ts';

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
