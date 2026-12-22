export type PvaErrorKind =
  | 'stock' // no number available
  | 'funds' // balance too low
  | 'paused' // PVADeals turned this feature off
  | 'limited' // too many requests
  | 'blocked' // key rejected or account blocked
  | 'refused' // not allowed for this number
  | 'missing' // unknown ID
  | 'unreachable' // no answer, and nothing was changed
  | 'uncertain'; // no answer, and it may have gone through

export class PvaError extends Error {
  readonly kind: PvaErrorKind;
  readonly retryAfterMs: number;

  constructor(kind: PvaErrorKind, message: string, retryAfterMs = 0) {
    super(message);
    this.name = 'PvaError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface Service {
  id: string;
  name: string;
  price: number;
  stock: number;
}

export interface RemoteCode {
  id: string;
  message: string;
  pin: string;
  createdAt: number;
}

export interface RemoteOrder {
  id: string;
  serviceId: string;
  number: string;
  /** FLAGGED means refunded early. TIMEOUT means it ran out unused and was refunded. */
  status: 'PENDING' | 'RESERVED' | 'COMPLETED' | 'FLAGGED' | 'TIMEOUT';
  amount: number;
  canRefund: boolean;
  canReuse: boolean;
  createdAt: number;
  endsAt: number;
  /** Newest first. */
  codes: RemoteCode[];
}

export interface PvaDealsOptions {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  /** How long an unanswered purchase is repeated before giving up. */
  repeatForMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

interface Reply {
  status: number;
  body: any;
  retryAfterMs: number | null;
}

export class PvaDeals {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #repeatForMs: number;
  readonly #sleep: (ms: number) => Promise<unknown>;

  constructor({ url, apiKey, timeoutMs = 20_000, repeatForMs = 90_000, sleep }: PvaDealsOptions) {
    this.#url = url;
    this.#apiKey = apiKey;
    this.#timeoutMs = timeoutMs;
    this.#repeatForMs = repeatForMs;
    this.#sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async balance(): Promise<number> {
    const data = await this.#get('/balance');
    return Number(data.credits);
  }

  /** US websites that sell 20-minute numbers, which the API calls STR (short-term rental). */
  async services(): Promise<Service[]> {
    const data = await this.#get('/services/all?country=US');
    return data.services
      .filter((raw: any) => ['US', 'USA'].includes(raw.country) && Number(raw.STRprice) > 0)
      .map((raw: any) => toService(raw, raw.STRprice));
  }

  async service(id: string): Promise<Service> {
    const raw = await this.#get(`/service/${encodeURIComponent(id)}`);
    return toService(raw, raw.price);
  }

  async order(id: string): Promise<RemoteOrder> {
    return toOrder(await this.#get(`/request/${encodeURIComponent(id)}`));
  }

  /** The latest orders, newest first. Their codes are always left out. */
  async recentOrders(): Promise<RemoteOrder[]> {
    const data = await this.#get('/requests?first=50&orderBy=desc');
    const { edges = [] } = data.data ?? data;
    return edges.map((edge: any) => toOrder(edge.node));
  }

  /** Calling this again with the same key returns the first result instead of buying a second number. */
  async purchase(serviceId: string, key: string): Promise<RemoteOrder> {
    const data = await this.#postWithKey('/purchase', key, { services: [{ serviceId }] });
    const raw = data?.requests?.[0];
    if (!raw) throw new PvaError('stock', 'No number was available.');
    return toOrder(raw);
  }

  /** Resolves only once PVADeals has confirmed the refund. */
  async refund(id: string): Promise<void> {
    const reply = await this.#send('POST', `/flag/${encodeURIComponent(id)}`);
    if (reply && (reply.status < 500 || reply.status === 503)) {
      unwrap(reply);
      return;
    }

    // Refunds take no idempotency key, so look at the number instead of asking again.
    await this.#sleep(5_000);
    const order = await this.order(id).catch(() => null);
    if (order?.status === 'FLAGGED') return;
    throw new PvaError(order ? 'unreachable' : 'uncertain', 'PVADeals did not answer the refund request.');
  }

  async reusePrice(id: string): Promise<number> {
    const data = await this.#get(`/reuse/${encodeURIComponent(id)}/preview`);
    return Number(data.cost);
  }

  /** Like `purchase`, this is safe to repeat with the same key. */
  async reuse(id: string, key: string): Promise<RemoteOrder> {
    return toOrder(await this.#postWithKey(`/reuse/${encodeURIComponent(id)}`, key));
  }

  async #get(path: string): Promise<any> {
    const reply = await this.#send('GET', path);
    if (!reply) throw new PvaError('unreachable', 'PVADeals did not answer.');
    return unwrap(reply);
  }

  /**
   * Repeats a paid request until PVADeals gives a clear answer. Once an attempt may have gone through,
   * giving up is always reported as 'uncertain', so that callers never treat it as not bought.
   */
  async #postWithKey(path: string, key: string, body?: unknown): Promise<any> {
    const deadline = Date.now() + this.#repeatForMs;
    let mayHaveGoneThrough = false;

    for (let attempt = 1; ; attempt++) {
      const reply = await this.#send('POST', path, { key, body });
      let waitMs = Math.min(attempt * 2_000, 10_000);
      let failure = new PvaError('uncertain', 'PVADeals did not confirm the order.');

      if (!reply) {
        mayHaveGoneThrough = true;
      } else if (reply.status === 409 && reply.retryAfterMs !== null) {
        // An earlier attempt is still being processed.
        mayHaveGoneThrough = true;
        waitMs = reply.retryAfterMs;
      } else if (reply.status === 409 && (mayHaveGoneThrough || path === '/purchase')) {
        // An earlier attempt broke off, and PVADeals doesn't know how it ended.
        throw failure;
      } else if (reply.status === 429 || reply.status === 503) {
        failure = toError(reply);
        waitMs = failure.retryAfterMs || waitMs;
        if (!mayHaveGoneThrough && (failure.kind === 'paused' || waitMs > 15_000)) throw failure;
      } else if (reply.status >= 500) {
        mayHaveGoneThrough = true;
      } else if (mayHaveGoneThrough && (reply.status === 401 || reply.status === 403)) {
        throw failure;
      } else {
        return unwrap(reply);
      }

      if (Date.now() + waitMs > deadline) {
        throw mayHaveGoneThrough ? new PvaError('uncertain', failure.message) : failure;
      }
      await this.#sleep(waitMs);
    }
  }

  /** Returns null if no usable answer came back. */
  async #send(method: 'GET' | 'POST', path: string, { key, body }: { key?: string; body?: unknown } = {}): Promise<Reply | null> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#apiKey}` };
    if (key) headers['Idempotency-Key'] = key;
    if (body) headers['Content-Type'] = 'application/json';

    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.#url}/v3/api${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await response.text();
    } catch {
      return null;
    }

    const json = parseJson(text);
    // A successful page that isn't JSON came from a proxy, not from PVADeals.
    if (response.ok && !json) return null;

    const retryAfter = Number(response.headers.get('retry-after') ?? json?.retryAfter ?? NaN);
    return { status: response.status, body: json, retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1_000 : null };
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function unwrap(reply: Reply): any {
  if (reply.status >= 200 && reply.status < 300 && reply.body.success !== false) return reply.body.data;
  throw toError(reply);
}

function toError({ status, body, retryAfterMs }: Reply): PvaError {
  const message = String(body?.message ?? `PVADeals answered with status ${status}.`);
  switch (status) {
    case 401:
    case 403:
      return new PvaError('blocked', message);
    case 402:
      return new PvaError('funds', message);
    case 429:
      return new PvaError('limited', message, retryAfterMs || 5_000);
    case 503:
      return new PvaError(body?.code === 'FEATURE_PAUSED' ? 'paused' : 'unreachable', message, retryAfterMs ?? 0);
  }
  if (status >= 500) return new PvaError('unreachable', message);
  // Running out of stock has no status of its own.
  if (/no numbers|out of stock|not available|unavailable|no stock/i.test(message)) return new PvaError('stock', message);
  return new PvaError(status === 404 ? 'missing' : 'refused', message);
}

function toService(raw: any, price: unknown): Service {
  return { id: String(raw._id), name: String(raw.name), price: Number(price), stock: Number(raw.STRstock ?? 0) };
}

function toOrder(raw: any): RemoteOrder {
  return {
    id: String(raw._id),
    serviceId: String(raw.serviceId ?? ''),
    number: String(raw.number ?? ''),
    status: raw.status,
    amount: Number(raw.amount ?? 0),
    canRefund: raw.allowFlag === true,
    canReuse: raw.allowReuse === true,
    createdAt: Date.parse(raw.createdAt) || 0,
    endsAt: Date.parse(raw.endTime) || 0,
    codes: (raw.codes ?? []).map((code: any) => ({
      id: String(code._id),
      message: String(code.message ?? ''),
      pin: String(code.pin ?? ''),
      createdAt: Date.parse(code.createdAt) || 0,
    })),
  };
}
