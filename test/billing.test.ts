// Paying: checkout, the webhook that sets the plan, and what a lapse does.
// A stand-in plays Stripe, so these tests say what we send and what we do
// with the answers, not what Stripe really does.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as helpers from './helpers.ts';

const SECRET = 'whsec_test_secret';
type Sub = { id: string; status: string; customer: string; metadata: Record<string, string>; cancel_at_period_end: boolean; items: { data: { current_period_end: number; price: { id: string } }[] } };
const subs = new Map<string, Sub>();
const sessions = new Map<string, unknown>();
const asked: { method: string; path: string; auth: string; body: Record<string, string> }[] = [];
let down = false;
const stripe = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const path = new URL(req.url!, 'http://x').pathname.replace('/v1', '');
  asked.push({ method: req.method!, path, auth: req.headers.authorization ?? '', body: Object.fromEntries(new URLSearchParams(text)) });
  const reply = (status: number, value: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (down) return reply(500, { error: { message: 'down' } });
  if (path.startsWith('/prices/')) return reply(200, { unit_amount: path.endsWith('year') ? 4800 : 499, currency: 'usd' });
  if (path === '/checkout/sessions') return reply(200, { id: 'cs_1', url: 'https://checkout.example/pay/cs_1' });
  if (path.startsWith('/checkout/sessions/')) return reply(200, sessions.get(path.replace('/checkout/sessions/', '')) ?? { status: 'open' });
  if (path === '/billing_portal/sessions') return reply(200, { url: 'https://billing.example/portal' });
  const sub = subs.get(path.replace('/subscriptions/', ''));
  if (path.startsWith('/subscriptions/') && sub) {
    if (req.method === 'DELETE') sub.status = 'canceled';
    return reply(200, sub);
  }
  reply(404, { error: { code: 'resource_missing', message: 'No such thing' } });
});

let server: ReturnType<typeof helpers.testServer>;
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
before(async () => {
  await new Promise<void>((resolve) => stripe.listen(0, '127.0.0.1', resolve));
  server = helpers.testServer(150, { BEEDUCK_PLANS: '1', STRIPE_SECRET_KEY: 'rk_live_standin', STRIPE_PRICE_MONTHLY: 'price_month', STRIPE_PRICE_YEARLY: 'price_year',
    STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_API_URL: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`, BEEDUCK_URL: 'https://beeduck.example' });
  await server.start();
});
after(async () => { await server.stop(); stripe.close(); });

/** Send an event as Stripe would: the body signed with the endpoint's secret and the time. */
async function event(type: string, object: unknown, opts: { secret?: string; at?: number; livemode?: boolean } = {}) {
  const body = JSON.stringify({ type, livemode: opts.livemode ?? true, data: { object } });
  const at = opts.at ?? Math.floor(Date.now() / 1000);
  const signature = `t=${at},v1=${createHmac('sha256', opts.secret ?? SECRET).update(`${at}.${body}`).digest('hex')}`;
  const res = await fetch(`${server.base}/api/stripe-webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body });
  return res.status;
}
const subscription = (id: string, user: number, status = 'active'): Sub => {
  const sub: Sub = { id, status, customer: `cus_${id}`, metadata: { user: String(user) }, cancel_at_period_end: false, items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, price: { id: 'price_month' } }] } };
  subs.set(id, sub);
  return sub;
};
async function person(login: string) {
  const cookie = await helpers.signIn(server.base, login);
  const id: number = (await call('GET', '/api/me', { cookie })).data.user.id;
  const billing = async () => (await call('GET', '/api/billing', { cookie })).data;
  return { cookie, id, billing };
}

test('billing: the plan page says what it costs, and checkout sends the buyer to Stripe for their own account', async () => {
  const ana = await person('ana');
  assert.equal((await call('GET', '/api/billing')).status, 401);
  const shown = await ana.billing();
  assert.deepEqual([shown.available, shown.plan, shown.subscribed, shown.test], [true, 'free', false, false]);
  assert.deepEqual(shown.prices, { monthly: { amount: 499, currency: 'usd' }, yearly: { amount: 4800, currency: 'usd' } });
  assert.equal(shown.limits.projects, 5);

  assert.equal((await call('POST', '/api/billing-checkout', { body: { period: 'yearly' } })).status, 401);
  assert.equal((await call('POST', '/api/billing-checkout', { cookie: ana.cookie, body: { period: 'weekly' } })).status, 400);
  asked.length = 0;
  const started = await call('POST', '/api/billing-checkout', { cookie: ana.cookie, body: { period: 'yearly' } });
  assert.deepEqual([started.status, started.data.url], [200, 'https://checkout.example/pay/cs_1']);
  const sent = asked.find((request) => request.path === '/checkout/sessions')!;
  assert.equal(sent.auth, 'Bearer rk_live_standin');
  assert.deepEqual(sent.body, {
    mode: 'subscription', 'managed_payments[enabled]': 'true', 'line_items[0][price]': 'price_year', 'line_items[0][quantity]': '1',
    client_reference_id: String(ana.id), 'metadata[user]': String(ana.id), 'subscription_data[metadata][user]': String(ana.id),
    success_url: 'https://beeduck.example/app#/plan/thanks', cancel_url: 'https://beeduck.example/app#/plan',
  });
  assert.equal((await ana.billing()).plan, 'free', 'starting a checkout pays for nothing');
  assert.equal((await call('POST', '/api/billing-portal', { cookie: ana.cookie })).status, 409, 'nothing to manage yet');
});

test('billing: only a signed, recent event is believed, and then only as a reason to ask Stripe', async () => {
  const ben = await person('ben');
  const sub = subscription('sub_ben', ben.id);
  const completed = { mode: 'subscription', subscription: sub.id, client_reference_id: String(ben.id), payment_status: 'paid' };
  assert.equal(await event('checkout.session.completed', completed, { secret: 'whsec_wrong' }), 400);
  assert.equal(await event('checkout.session.completed', completed, { at: Math.floor(Date.now() / 1000) - 3600 }), 400, 'an old event replayed');
  assert.equal((await fetch(`${server.base}/api/stripe-webhook`, { method: 'POST', body: JSON.stringify({ type: 'checkout.session.completed', data: { object: completed } }) })).status, 400, 'no signature');
  assert.equal(await event('checkout.session.completed', completed, { livemode: false }), 200);
  assert.equal((await ben.billing()).plan, 'free', 'a sandbox event changes nothing on a live server');

  // A signed event that lies about the subscription gets nowhere: the state is fetched, not taken from the event.
  sub.status = 'incomplete';
  assert.equal(await event('customer.subscription.updated', { ...sub, status: 'active' }), 200);
  assert.equal((await ben.billing()).plan, 'free');

  sub.status = 'active';
  assert.equal(await event('checkout.session.completed', completed), 200);
  const paid = await ben.billing();
  assert.deepEqual([paid.plan, paid.subscribed, paid.status, paid.cancels, paid.limits.projects], ['paid', true, 'active', false, 100]);
  assert.ok(paid.until > Date.now());
  assert.equal((await call('POST', '/api/billing-checkout', { cookie: ben.cookie, body: { period: 'monthly' } })).status, 409, 'no second subscription');
  assert.equal((await call('POST', '/api/billing-portal', { cookie: ben.cookie })).data.url, 'https://billing.example/portal');
  assert.equal(asked.findLast((request) => request.path === '/billing_portal/sessions')!.body.customer, 'cus_sub_ben');
});

test('billing: a lapse or an end puts the account back on free and takes nothing away', async () => {
  const cleo = await person('cleo');
  const sub = subscription('sub_cleo', cleo.id);
  await event('customer.subscription.created', sub);
  assert.equal((await cleo.billing()).plan, 'paid');
  for (let n = 1; n <= 7; n++) assert.equal((await call('POST', '/api/projects', { cookie: cleo.cookie, body: { name: `Game ${n}` } })).status, 201);

  sub.cancel_at_period_end = true;
  await event('customer.subscription.updated', sub);
  assert.deepEqual([(await cleo.billing()).plan, (await cleo.billing()).cancels], ['paid', true], 'cancelled, and paid until the period ends');
  sub.status = 'past_due';
  await event('customer.subscription.updated', sub);
  assert.equal((await cleo.billing()).plan, 'paid', 'a failed card is retried before anything is taken away');

  sub.status = 'canceled';
  await event('customer.subscription.deleted', sub);
  const lapsed = await cleo.billing();
  assert.deepEqual([lapsed.plan, lapsed.subscribed, lapsed.limits.projects], ['free', false, 5]);
  assert.equal((await call('GET', '/api/projects', { cookie: cleo.cookie })).data.projects.length, 7, 'every project is still there');
  const refused = await call('POST', '/api/projects', { cookie: cleo.cookie, body: { name: 'Game 8' } });
  assert.equal(refused.status, 403, 'and no more can be added');
  assert.match(refused.data.error, /see Plan in the account menu/, 'the refusal says where more room comes from');
  assert.equal((await call('GET', '/api/me', { cookie: cleo.cookie })).data.sells, true);

  // Subscribing again later, an old subscription's late ending does not undo the new one.
  const again = subscription('sub_cleo_2', cleo.id);
  await event('customer.subscription.created', again);
  await event('customer.subscription.deleted', sub);
  assert.deepEqual([(await cleo.billing()).plan, (await cleo.billing()).subscribed], ['paid', true]);
});

test('billing: deleting the account ends the subscription first, and waits if Stripe cannot be told', async () => {
  const dot = await person('dot');
  const sub = subscription('sub_dot', dot.id);
  await event('customer.subscription.created', sub);
  down = true;
  const refused = await call('DELETE', '/api/me', { cookie: dot.cookie });
  assert.equal(refused.status, 502);
  assert.equal((await call('GET', '/api/me', { cookie: dot.cookie })).data.user.login, 'dot', 'the account is still there');
  down = false;
  assert.equal((await call('DELETE', '/api/me', { cookie: dot.cookie })).status, 200);
  assert.equal(sub.status, 'canceled');
  assert.equal(asked.findLast((request) => request.method === 'DELETE')!.path, '/subscriptions/sub_dot');
  // Stripe's own word of the cancellation arrives for an account that is gone: nothing breaks.
  assert.equal(await event('customer.subscription.deleted', sub), 200);
});

test('billing: an event about a subscription that is not ours, or for nobody, is taken and ignored', async () => {
  assert.equal(await event('customer.subscription.updated', { id: 'sub_unknown' }), 200);
  // When Stripe cannot be asked at all, the event is refused so that Stripe sends it again later.
  const eve = await person('eve');
  const sub = subscription('sub_eve', eve.id);
  down = true;
  assert.equal(await event('customer.subscription.created', sub), 502);
  down = false;
  assert.equal((await eve.billing()).plan, 'free');
  assert.equal(await event('customer.subscription.created', sub), 200);
  assert.equal((await eve.billing()).plan, 'paid');
  subscription('sub_nobody', 999_999);
  assert.equal(await event('customer.subscription.updated', { id: 'sub_nobody' }), 200);
  assert.equal(await event('invoice.paid', { id: 'in_1' }), 200);
});

test('billing: a buyer back from paying is looked up at Stripe without waiting for its event, and only for their own checkout', async () => {
  const fay = await person('fay');
  const gus = await person('gus');
  await call('POST', '/api/billing-checkout', { cookie: fay.cookie, body: { period: 'monthly' } });
  await call('POST', '/api/billing-checkout', { cookie: gus.cookie, body: { period: 'monthly' } });
  assert.equal((await call('GET', '/api/billing?recheck=1', { cookie: fay.cookie })).data.plan, 'free', 'an open checkout is not a payment');
  // The checkout both started (the stand-in gives one id) was completed by fay.
  subscription('sub_fay', fay.id);
  sessions.set('cs_1', { status: 'complete', subscription: 'sub_fay', client_reference_id: String(fay.id) });
  assert.equal((await call('GET', '/api/billing?recheck=1', { cookie: gus.cookie })).data.plan, 'free', 'someone else\'s completed checkout pays for nothing here');
  assert.equal((await call('GET', '/api/billing?recheck=1', { cookie: fay.cookie })).data.plan, 'paid');
});

test('billing: with a sandbox key only admins see or reach the checkout', async () => {
  const sandbox = helpers.testServer(150, { BEEDUCK_PLANS: '1', STRIPE_SECRET_KEY: 'rk_test_standin', STRIPE_PRICE_MONTHLY: 'price_month', STRIPE_PRICE_YEARLY: 'price_year',
    STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_API_URL: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}` });
  await sandbox.start();
  try {
    const cookie = await helpers.signIn(sandbox.base, 'visitor');
    const shown = (await helpers.call(sandbox.base, 'GET', '/api/billing', { cookie })).data;
    assert.deepEqual([shown.available, shown.test], [false, true]);
    assert.equal((await helpers.call(sandbox.base, 'GET', '/api/me', { cookie })).data.sells, false, 'a sandbox sells nothing, so no message points to a plan');
    assert.equal((await helpers.call(sandbox.base, 'POST', '/api/billing-checkout', { cookie, body: { period: 'monthly' } })).status, 404);
  } finally { await sandbox.stop(); }
});

test('billing: a server with no payment settings sells nothing', async () => {
  const plain = helpers.testServer(150, { BEEDUCK_PLANS: '1' });
  await plain.start();
  try {
    const cookie = await helpers.signIn(plain.base, 'visitor');
    assert.deepEqual((await helpers.call(plain.base, 'GET', '/api/billing', { cookie })).data, { available: false, plan: 'free' });
    assert.equal((await helpers.call(plain.base, 'POST', '/api/billing-checkout', { cookie, body: { period: 'monthly' } })).status, 404);
    assert.equal((await fetch(`${plain.base}/api/stripe-webhook`, { method: 'POST', body: '{}' })).status, 404);
  } finally { await plain.stop(); }
});

test('billing: a subscription to something else sold from the same Stripe account pays for nothing here', async () => {
  const hal = await person('hal');
  const other = subscription('sub_other_product', hal.id);
  other.items.data[0].price.id = 'price_of_another_product';
  assert.equal(await event('customer.subscription.created', other), 200);
  assert.equal(await event('checkout.session.completed', { mode: 'subscription', subscription: other.id, client_reference_id: String(hal.id) }), 200);
  assert.deepEqual([(await hal.billing()).plan, (await hal.billing()).subscribed], ['free', false]);
});

test('billing: a subscription Stripe no longer knows, as after moving from the sandbox to live, is forgotten', async () => {
  const ivy = await person('ivy');
  subscription('sub_ivy', ivy.id);
  await event('customer.subscription.created', subs.get('sub_ivy'));
  assert.equal((await ivy.billing()).subscribed, true);
  subs.delete('sub_ivy');
  const now = (await call('GET', '/api/billing?recheck=1', { cookie: ivy.cookie })).data;
  assert.deepEqual([now.plan, now.subscribed, now.status], ['free', false, null]);
  assert.equal((await call('POST', '/api/billing-portal', { cookie: ivy.cookie })).status, 409);
  assert.equal((await call('POST', '/api/billing-checkout', { cookie: ivy.cookie, body: { period: 'monthly' } })).status, 200, 'and can subscribe afresh');
  assert.equal('customer' in asked.findLast((request) => request.path === '/checkout/sessions')!.body, false, 'without the old customer');
});

test('billing: an admin sees who subscribes and in what state, and cannot set a subscriber\'s plan by hand', async () => {
  const boss = await person('boss');
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  if (helpers.TARGET === 'worker') return; // making an admin there needs the key route, which the plans tests cover
  const db = new DatabaseSync(join(server.dir, 'test.db'));
  db.exec("UPDATE users SET admin = 1 WHERE login = 'boss'");
  db.close();
  const jo = await person('jo');
  const sub = subscription('sub_jo', jo.id);
  sub.cancel_at_period_end = true;
  await event('customer.subscription.created', sub);
  const listed = (await call('GET', '/api/accounts', { cookie: boss.cookie })).data;
  assert.equal(listed.sells, true);
  const row = listed.accounts.find((a: { login: string }) => a.login === 'jo');
  assert.deepEqual([row.plan, row.subscribed, row.billing_status, row.cancels, row.paid_until > Date.now()], ['paid', true, 'active', true, true]);
  assert.equal('stripe_customer' in row || 'stripe_subscription' in row, false, 'the payment service\'s references stay on the server');
  assert.equal((await call('PATCH', '/api/accounts/jo', { cookie: boss.cookie, body: { plan: 'free' } })).status, 409);
  assert.equal((await jo.billing()).plan, 'paid');
  // Once the subscription has ended the plan is the admin's to set again.
  sub.status = 'canceled';
  await event('customer.subscription.deleted', sub);
  assert.equal((await call('PATCH', '/api/accounts/jo', { cookie: boss.cookie, body: { plan: 'paid' } })).status, 200);
  const after = (await call('GET', '/api/accounts', { cookie: boss.cookie })).data.accounts.find((a: { login: string }) => a.login === 'jo');
  assert.deepEqual([after.plan, after.subscribed, after.billing_status], ['paid', false, 'canceled']);
});
