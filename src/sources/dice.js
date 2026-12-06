// DICE — official Partner API (GraphQL). Ticket Holder API token from MIO → DICE_API_TOKEN.
// Docs: https://partners-endpoint.dice.fm/graphql/docs/index.html
// No sold-count field exists on Event: sold = Event.tickets.totalCount (sold tickets) when the token is
// allowed it; gross and the velocity chart come from Orders (minus Returns), fetched incrementally.
import { TZ } from '../time.js';

const ENDPOINT = process.env.DICE_API_URL || 'https://partners-endpoint.dice.fm/graphql';
const PAGE = 50;

async function gql(ctx, query, variables, attempt = 0) {
  const token = ctx.env.DICE_API_TOKEN.replace(/^Bearer\s+/i, '');
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error(`DICE refused the token (HTTP ${res.status}) — check it on the Settings page (it must be the Ticket Holder API token)`), { needsLogin: true });
  if (res.status === 429 && attempt < 5) {
    const wait = Math.min(120, Number(res.headers.get('retry-after')) || 15 * 2 ** attempt);
    ctx.log(`rate limited — waiting ${wait}s`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    return gql(ctx, query, variables, attempt + 1);
  }
  if (!res.ok) throw new Error(`DICE HTTP ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (json.errors?.length) {
    const msg = json.errors.map((e) => e.message).join('; ');
    if (!json.data) throw new Error(`DICE: ${msg}`);
    ctx.log(`partial data — ${msg.slice(0, 300)}`);
  }
  return json.data;
}

async function paginate(ctx, query, variables, pick) {
  const out = [];
  let after = null;
  for (let i = 0; i < 400; i++) {
    const conn = pick(await gql(ctx, query, { ...variables, first: PAGE, after }));
    if (!conn) break;
    for (const e of conn.edges || []) if (e?.node) out.push(e.node);
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

const EVENTS = `query($first:Int,$after:String,$since:Datetime){ viewer { events(first:$first, after:$after, where:{ startDatetime:{ gte:$since } }) {
  pageInfo { hasNextPage endCursor }
  edges { node {
    id name state startDatetime currency totalTicketAllocationQty url hidden
    venues { name city }
    ticketTypes { id name totalTicketAllocationQty archived }
    tickets(first:1) { totalCount }
  } } } } }`;

const ORDERS = `query($first:Int,$after:String,$since:Datetime){ viewer { orders(first:$first, after:$after, where:{ purchasedAt:{ gte:$since } }) {
  pageInfo { hasNextPage endCursor }
  edges { node { id purchasedAt quantity fullPrice total event { id } } } } } }`;

const RETURNS = `query($first:Int,$after:String,$since:Datetime){ viewer { returns(first:$first, after:$after, where:{ returnedAt:{ gte:$since } }) {
  pageInfo { hasNextPage endCursor }
  edges { node { id returnedAt ticket { fullPrice total } order { id event { id } } } } } } }`;

// DICE datetimes are UTC; shows are in the UK.
const local = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};

export async function sync(ctx) {
  const since = ctx.input.eventsSince || '2015-01-01T00:00:00Z';
  const nodes = await paginate(ctx, EVENTS, { since }, (d) => d?.viewer?.events);
  ctx.log(`${nodes.length} events`);
  const events = nodes
    .filter((e) => !['DRAFT', 'DECLINED'].includes(e.state))
    .map((e) => {
      const typeCap = (e.ticketTypes || []).filter((t) => !t.archived).reduce((a, t) => a + (t.totalTicketAllocationQty || 0), 0);
      const starts = local(e.startDatetime);
      return {
        externalId: String(e.id),
        name: e.name || `DICE event ${e.id}`,
        venue: e.venues?.[0]?.name || null,
        city: e.venues?.[0]?.city || null,
        startsAt: starts,
        date: starts?.slice(0, 10) || null,
        capacity: e.totalTicketAllocationQty ?? (typeCap || null),
        sold: e.tickets?.totalCount ?? null, // null → derived from orders by the store
        gross: null, // always derived from orders
        currency: e.currency || 'GBP',
        status: e.state === 'CANCELLED' ? 'cancelled' : e.state === 'ARCHIVED' ? 'archived' : 'on sale',
        url: e.url || null,
      };
    });

  // Orders: everything on the first run, then from (last order we hold − 2 days) — upserts make overlap harmless.
  const ordersSince = ctx.input.ordersSince || '2015-01-01T00:00:00Z';
  const orders = (await paginate(ctx, ORDERS, { since: ordersSince }, (d) => d?.viewer?.orders))
    .filter((o) => o.event?.id && o.purchasedAt)
    .map((o) => ({ id: `o:${o.id}`, eventExternalId: String(o.event.id), ts: new Date(o.purchasedAt).toISOString(), qty: o.quantity ?? 0, gross: o.fullPrice ?? o.total ?? 0 }));
  let returns = [];
  try {
    returns = (await paginate(ctx, RETURNS, { since: ordersSince }, (d) => d?.viewer?.returns))
      .filter((r) => r.order?.event?.id && r.returnedAt)
      .map((r) => ({ id: `r:${r.id}`, eventExternalId: String(r.order.event.id), ts: new Date(r.returnedAt).toISOString(), qty: -1, gross: -(r.ticket?.fullPrice ?? r.ticket?.total ?? 0) }));
  } catch (e) {
    ctx.log(`returns unavailable: ${e.message}`);
  }
  ctx.log(`${orders.length} orders, ${returns.length} returns since ${ordersSince.slice(0, 10)}`);
  return { events, orders: [...orders, ...returns], ordersIncremental: true };
}
