// Paying for an account: Stripe's hosted checkout with Managed Payments, where
// Stripe is the seller and handles tax. This server keeps no card details and
// decides nothing about money. It sends a buyer to Stripe, and when Stripe
// says a subscription changed it asks Stripe for that subscription's state
// and sets the account's plan to match.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';

export type StripeConfig = {
  /** A secret or restricted key. One with _test_ in it is a sandbox key. */
  key: string;
  priceMonthly: string;
  priceYearly: string;
  /** The signing secret of the webhook endpoint. Without it no event is believed. */
  webhookSecret?: string;
  /** Where Stripe's API is. Tests stand in for it. */
  apiUrl?: string;
};

export class BillingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

type Price = { amount: number; currency: string };
type Account = { id: number; login: string; plan: string; stripe_customer: string | null; stripe_subscription: string | null; stripe_session: string | null; billing_status: string | null; paid_until: number | null; cancels: number };

/** Subscription states in which the account keeps what it pays for. Past due is Stripe still trying the card. */
const PAID_STATES = ['active', 'trialing', 'past_due'];
/** How far a webhook's own clock may be from ours. */
const TOLERANCE_SECONDS = 5 * 60;

export function createBilling(db: Db, config: StripeConfig) {
  const api = (config.apiUrl ?? 'https://api.stripe.com').replace(/\/+$/, '');
  const test = config.key.includes('_test_');
  let prices: { at: number; monthly: Price; yearly: Price } | null = null;

  async function stripe(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string> = {}): Promise<any> {
    let res: Response;
    try {
      res = await fetch(`${api}/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${config.key}`, ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        body: method === 'POST' ? new URLSearchParams(params) : undefined,
      });
    } catch {
      throw new BillingError(502, 'The payment service could not be reached. Nothing was charged; try again in a moment.');
    }
    const data = await res.json().catch(() => ({})) as any;
    if (!res.ok) {
      const error = new BillingError(res.status === 404 ? 404 : 502, 'The payment service refused the request. Nothing was charged.');
      (error as BillingError & { detail?: string }).detail = `${method} ${path}: ${res.status} ${data?.error?.code ?? ''} ${data?.error?.message ?? ''}`.trim();
      throw error;
    }
    return data;
  }

  const account = (userId: number): Account | undefined =>
    db.prepare('SELECT id, login, plan, stripe_customer, stripe_subscription, stripe_session, billing_status, paid_until, cancels FROM users WHERE id = ?').get(userId) as Account | undefined;

  async function priceList(): Promise<{ monthly: Price; yearly: Price }> {
    if (!prices || Date.now() - prices.at > 10 * 60 * 1000) {
      const [monthly, yearly] = await Promise.all([config.priceMonthly, config.priceYearly].map(async (id): Promise<Price> => {
        const price = await stripe('GET', `/prices/${encodeURIComponent(id)}`);
        return { amount: Number(price.unit_amount), currency: String(price.currency) };
      }));
      prices = { at: Date.now(), monthly, yearly };
    }
    return { monthly: prices.monthly, yearly: prices.yearly };
  }

  /** Set an account to what Stripe says about its subscription. */
  function apply(userId: number, subscription: any): void {
    const item = subscription.items?.data?.[0];
    const until = Number(subscription.current_period_end ?? item?.current_period_end ?? 0) * 1000 || null;
    const paid = PAID_STATES.includes(subscription.status);
    const customer = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id ?? null;
    db.prepare('UPDATE users SET plan = ?, stripe_customer = COALESCE(?, stripe_customer), stripe_subscription = ?, billing_status = ?, paid_until = ?, cancels = ? WHERE id = ?')
      .run(paid ? 'paid' : 'free', customer, paid ? subscription.id : null, subscription.status, until, subscription.cancel_at_period_end || subscription.cancel_at ? 1 : 0, userId);
  }

  /** Ask Stripe for a subscription as it is now and apply it. Events can arrive late or out of order; the subscription itself is the truth. */
  async function refresh(subscriptionId: string, hint?: number): Promise<void> {
    let subscription: any;
    try {
      subscription = await stripe('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    } catch (error) {
      if (!(error instanceof BillingError) || error.status !== 404) throw error;
      // Stripe has no such subscription under this key (a sandbox one after going live, say): whoever holds it here has none.
      db.prepare("UPDATE users SET plan = 'free', stripe_customer = NULL, stripe_subscription = NULL, billing_status = NULL, paid_until = NULL, cancels = 0 WHERE stripe_subscription = ?").run(subscriptionId);
      return;
    }
    // The Stripe account may sell other things. Only a subscription to one of our two prices is about a BeeDuck account.
    const ours = (subscription.items?.data ?? []).some((item: any) => [config.priceMonthly, config.priceYearly].includes(item?.price?.id));
    if (!ours) return;
    const owner = db.prepare('SELECT id FROM users WHERE stripe_subscription = ?').get(subscriptionId) as { id: number } | undefined;
    const named = Number(subscription.metadata?.user);
    const userId = owner?.id ?? (Number.isInteger(named) && named > 0 ? named : hint);
    if (!userId || !account(userId)) return; // an account since deleted, or a subscription that is not ours
    // An older subscription ending must not undo a newer one the account now has.
    const current = account(userId)!.stripe_subscription;
    if (current && current !== subscriptionId && !PAID_STATES.includes(subscription.status)) return;
    apply(userId, subscription);
  }

  return {
    test,

    /** What the plan page shows. */
    async status(userId: number, admin: boolean) {
      const user = account(userId)!;
      return {
        // A sandbox key takes no real money, so only the people who run the server may try it.
        available: !test || admin,
        test,
        plan: user.plan === 'paid' ? 'paid' : 'free',
        subscribed: Boolean(user.stripe_subscription),
        status: user.billing_status,
        until: user.paid_until,
        cancels: Boolean(user.cancels),
        prices: await priceList().catch(() => null),
      };
    },

    /** A Stripe checkout page for this account to subscribe on. */
    async checkout(userId: number, admin: boolean, period: unknown, origin: string): Promise<string> {
      if (test && !admin) throw new BillingError(404, 'Not found');
      if (period !== 'monthly' && period !== 'yearly') throw new BillingError(400, 'Choose monthly or yearly');
      const user = account(userId)!;
      if (user.stripe_subscription) throw new BillingError(409, 'This account already has a subscription. Manage it from the plan page.');
      const session = await stripe('POST', '/checkout/sessions', {
        mode: 'subscription',
        'managed_payments[enabled]': 'true',
        'line_items[0][price]': period === 'yearly' ? config.priceYearly : config.priceMonthly,
        'line_items[0][quantity]': '1',
        client_reference_id: String(user.id),
        'metadata[user]': String(user.id),
        'subscription_data[metadata][user]': String(user.id),
        ...(user.stripe_customer ? { customer: user.stripe_customer } : {}),
        success_url: `${origin}/app#/plan/thanks`,
        cancel_url: `${origin}/app#/plan`,
      });
      if (typeof session.url !== 'string') throw new BillingError(502, 'The payment service did not give a page to pay on. Nothing was charged.');
      // Remembered so that a buyer who comes back before Stripe's own word arrives can be looked up.
      if (typeof session.id === 'string') db.prepare('UPDATE users SET stripe_session = ? WHERE id = ?').run(session.id, user.id);
      return session.url;
    },

    /** Stripe's page for changing the card, switching period or cancelling. */
    async portal(userId: number, origin: string): Promise<string> {
      const user = account(userId)!;
      if (!user.stripe_customer) throw new BillingError(409, 'This account has no subscription to manage.');
      const session = await stripe('POST', '/billing_portal/sessions', { customer: user.stripe_customer, return_url: `${origin}/app#/plan` });
      return String(session.url);
    },

    /** Look again at this account's subscription, for a buyer who is back before the webhook. */
    async recheck(userId: number): Promise<void> {
      const user = account(userId)!;
      if (user.stripe_subscription) return refresh(user.stripe_subscription, userId);
      if (!user.stripe_session) return;
      // The checkout this account last started: if it was completed, it names the subscription.
      const session = await stripe('GET', `/checkout/sessions/${encodeURIComponent(user.stripe_session)}`);
      if (session.status === 'complete' && typeof session.subscription === 'string' && String(session.client_reference_id) === String(userId)) {
        await refresh(session.subscription, userId);
        db.prepare('UPDATE users SET stripe_session = NULL WHERE id = ?').run(userId);
      } else if (session.status === 'expired') {
        db.prepare('UPDATE users SET stripe_session = NULL WHERE id = ?').run(userId);
      }
    },

    /** End the subscription now, as when the account is deleted. Throws if Stripe cannot be told, so nobody is left paying for nothing. */
    async cancel(userId: number): Promise<void> {
      const user = account(userId);
      if (!user?.stripe_subscription) return;
      try {
        await stripe('DELETE', `/subscriptions/${encodeURIComponent(user.stripe_subscription)}`);
      } catch (error) {
        if (!(error instanceof BillingError) || error.status !== 404) throw error; // already gone is fine
      }
      db.prepare("UPDATE users SET plan = 'free', stripe_subscription = NULL, billing_status = 'canceled', cancels = 0 WHERE id = ?").run(userId);
    },

    /**
     * An event from Stripe. It is believed only with a valid signature made
     * with the endpoint's secret, and even then only as a prompt to ask
     * Stripe for the subscription's state.
     */
    async webhook(body: string, signature: string | null): Promise<void> {
      if (!config.webhookSecret) throw new BillingError(503, 'Webhooks are not set up');
      const parts = new Map((signature ?? '').split(',').map((part): [string, string] => { const at = part.indexOf('='); return [part.slice(0, at), part.slice(at + 1)]; }));
      const time = Number(parts.get('t'));
      const given = (signature ?? '').split(',').filter((part) => part.startsWith('v1=')).map((part) => part.slice(3));
      const expected = createHmac('sha256', config.webhookSecret).update(`${parts.get('t')}.${body}`).digest('hex');
      const signed = given.some((candidate) => candidate.length === expected.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)));
      if (!signed || !Number.isFinite(time) || Math.abs(Date.now() / 1000 - time) > TOLERANCE_SECONDS) throw new BillingError(400, 'Bad signature');
      let event: any;
      try { event = JSON.parse(body); } catch { throw new BillingError(400, 'Not JSON'); }
      const object = event?.data?.object;
      if (!object || Boolean(event.livemode) === test) return; // an event from the other mode is not about this server's accounts
      if (event.type === 'checkout.session.completed' && object.mode === 'subscription' && typeof object.subscription === 'string') {
        const userId = Number(object.client_reference_id);
        await refresh(object.subscription, Number.isInteger(userId) && userId > 0 ? userId : undefined);
      } else if (typeof event.type === 'string' && event.type.startsWith('customer.subscription.') && typeof object.id === 'string') {
        await refresh(object.id);
      }
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;
