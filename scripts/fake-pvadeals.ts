import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const MINUTE = 60_000;

interface Answer {
  status: number;
  body: object;
}

interface PlannedAnswer {
  /** Start of the request it applies to, such as "POST /purchase". */
  request: string;
  /** Handle the request as usual, but drop the connection instead of answering. */
  lost?: boolean;
  status?: number;
  body?: object;
  retryAfter?: number;
}

interface FakeOrder {
  _id: string;
  serviceId: string;
  serviceName: string;
  number: string;
  status: string;
  amount: number;
  allowFlag: boolean;
  allowReuse: boolean;
  reused: boolean;
  createdAt: string;
  endTime: string;
  codes: { _id: string; message: string; pin: string; createdAt: string }[];
}

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
const ok = (data: unknown): Answer => ({ status: 200, body: { success: true, data } });
const fail = (status: number, message: string): Answer => ({ status, body: { success: false, message } });

/** A local stand-in for the PVADeals API, for tests and trial runs. */
export class FakePvaDeals {
  balance = 42.1;
  services = [
    { _id: 'svc-airbnb', name: 'Airbnb', country: 'USA', STRprice: 0.09, STRstock: 142 },
    { _id: 'svc-b', name: 'Website B', country: 'USA', STRprice: 0.2, STRstock: 67 },
    { _id: 'svc-c', name: 'Website C', country: 'US', STRprice: 0.15, STRstock: 38 },
    { _id: 'svc-uk', name: 'Airbnb', country: 'UK', STRprice: 0.5, STRstock: 5 },
    { _id: 'svc-rental', name: 'Rental only', country: 'USA', STRprice: 0, STRstock: 0 },
  ];
  /** Newest first. */
  orders: FakeOrder[] = [];
  requests: string[] = [];
  reuseCost = 0;
  allowRefunds = true;
  onPurchase: (order: FakeOrder) => void = () => {};

  #planned: PlannedAnswer[] = [];
  #answersByKey = new Map<string, Answer>();
  #lastId = 0;
  #server = createServer((req, res) => void this.#handle(req, res));

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  /** Replaces the answers to upcoming requests. Each one is used once, in order. */
  plan(...answers: PlannedAnswer[]): void {
    this.#planned.push(...answers);
  }

  count(request: string): number {
    return this.requests.filter((r) => r.startsWith(request)).length;
  }

  deliverCode(orderId: string, pin: string): void {
    const order = this.#order(orderId);
    const message = `Your ${order.serviceName} verification code is ${pin}.`;
    order.codes.unshift({ _id: `code-${++this.#lastId}`, message, pin, createdAt: inMinutes(0) });
    Object.assign(order, { status: 'COMPLETED', allowFlag: false, allowReuse: true });
  }

  /** Ends an order's time, refunding it if it was never used. */
  expire(orderId: string): void {
    const order = this.#order(orderId);
    order.endTime = inMinutes(-1);
    if (order.status !== 'RESERVED') return;
    order.status = order.reused ? 'COMPLETED' : 'TIMEOUT';
    if (!order.reused) this.balance += order.amount;
  }

  #order(id: string): FakeOrder {
    const order = this.orders.find((o) => o._id === id);
    if (!order) throw new Error(`No order ${id}`);
    return order;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of req) body += chunk;
    const path = req.url!.replace('/v3/api', '');
    const request = `${req.method} ${path}`;
    this.requests.push(request);

    const index = this.#planned.findIndex((p) => request.startsWith(p.request));
    const planned = index < 0 ? undefined : this.#planned.splice(index, 1)[0];
    if (planned && !planned.lost) {
      if (planned.retryAfter !== undefined) res.setHeader('retry-after', planned.retryAfter);
      res.writeHead(planned.status ?? 200).end(JSON.stringify(planned.body ?? {}));
      return;
    }

    const key = req.headers['idempotency-key'] as string | undefined;
    const answer = (key && this.#answersByKey.get(key)) || structuredClone(this.#answer(request, body && JSON.parse(body)));
    if (key) this.#answersByKey.set(key, answer);

    if (planned?.lost) res.destroy();
    else res.writeHead(answer.status).end(JSON.stringify(answer.body));
  }

  #answer(request: string, body: any): Answer {
    const [method, path = ''] = request.split(' ');
    const [, resource, id, action] = path.split(/[/?]/);

    if (resource === 'balance') return ok({ credits: Number(this.balance.toFixed(4)) });
    if (resource === 'services') return ok({ services: this.services });
    if (resource === 'service') {
      const service = this.services.find((s) => s._id === id);
      return service ? ok({ ...service, price: service.STRprice }) : fail(404, 'Service not found');
    }
    if (resource === 'purchase') return this.#purchase(body.services[0].serviceId);
    if (resource === 'requests') return ok({ data: { edges: this.orders.slice(0, 50).map((o) => ({ node: withoutCodes(o) })) } });

    const order = this.orders.find((o) => o._id === id);
    if (!order) return fail(404, 'Request not found');
    if (resource === 'request') return ok(order);
    if (resource === 'flag') return this.#refund(order);
    if (resource === 'reuse' && action === 'preview') return ok({ cost: this.reuseCost });
    if (resource === 'reuse' && method === 'POST') return this.#reuse(order);
    return fail(404, 'Not found');
  }

  #purchase(serviceId: string): Answer {
    const service = this.services.find((s) => s._id === serviceId);
    if (!service) return fail(404, 'Service not found');
    if (!service.STRstock) return fail(422, 'No numbers are currently available');
    if (this.balance < service.STRprice) return fail(402, 'Insufficient credits');

    this.balance -= service.STRprice;
    service.STRstock--;
    const id = ++this.#lastId;
    const order: FakeOrder = {
      _id: `req-${id}`,
      serviceId,
      serviceName: service.name,
      number: `+1313000${1000 + id}`,
      status: 'RESERVED',
      amount: service.STRprice,
      allowFlag: this.allowRefunds,
      allowReuse: false,
      reused: false,
      createdAt: inMinutes(0),
      endTime: inMinutes(20),
      codes: [],
    };
    this.orders.unshift(order);
    this.onPurchase(order);
    return ok({ requests: [withoutCodes(order)] });
  }

  #refund(order: FakeOrder): Answer {
    if (!order.allowFlag) return fail(422, 'This number cannot be flagged');
    Object.assign(order, { status: 'FLAGGED', allowFlag: false });
    this.balance += order.amount;
    return ok(true);
  }

  #reuse(order: FakeOrder): Answer {
    if (!order.allowReuse) return fail(422, 'This number cannot be reused');
    this.balance -= this.reuseCost;
    Object.assign(order, { status: 'RESERVED', allowReuse: false, reused: true, endTime: inMinutes(5) });
    return ok({ ...order, amount: this.reuseCost });
  }
}

function withoutCodes({ codes: _, ...order }: FakeOrder) {
  return order;
}
