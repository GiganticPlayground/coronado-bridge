/**
 * Request/response behaviour cases for the bridge.
 *
 * Each case sends one raw HTTP request and records what the outbound provider
 * received (method, body, query, params, headers) and what the client got back.
 * tests/fixtures/express4-behaviour.json holds the results recorded on
 * Express 4.22.3; tests/unit/behaviour.test.ts checks the bridge still matches.
 *
 * To re-record (only when a behaviour change is intended):
 *   npx tsx tests/helpers/capture-behaviour.ts
 */
import http from 'http';

import CoronadoBridge, {
  IOutboundProvider,
  IProviderReq,
  BridgeError,
  OutboundResponse,
} from '../../src/index';

export const BEHAVIOUR_PORT = 3020;
export const BEHAVIOUR_TIMEOUT_MS = 300;

export interface IBehaviourCase {
  name: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface IBehaviourResult {
  provider: IProviderReq | null;
  status?: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const JSON_TYPE = { 'content-type': 'application/json' };
const mode = (m: string) => ({ 'x-test-mode': m });

export const behaviourCases: IBehaviourCase[] = [
  // Paths -> params
  { name: 'root path', method: 'GET', path: '/' },
  { name: 'two segments', method: 'GET', path: '/a/b' },
  { name: 'trailing slash', method: 'GET', path: '/a/b/' },
  { name: 'double slash', method: 'GET', path: '/a//b' },
  { name: 'encoded space', method: 'GET', path: '/a%20b/c' },
  { name: 'encoded slash', method: 'GET', path: '/a%2Fb' },
  { name: 'encoded unicode', method: 'GET', path: '/caf%C3%A9' },
  { name: 'malformed percent in path', method: 'GET', path: '/bad%E0%A4%A' },
  { name: 'dot segments', method: 'GET', path: '/a/./b/../c' },
  // Query strings
  { name: 'simple query', method: 'GET', path: '/q?a=1&b=two' },
  { name: 'nested query', method: 'GET', path: '/q?a[b]=1&a[c][d]=2' },
  { name: 'array query', method: 'GET', path: '/q?arr[]=1&arr[]=2' },
  { name: 'repeated key', method: 'GET', path: '/q?k=1&k=2' },
  { name: 'flag and empty value', method: 'GET', path: '/q?flag&empty=' },
  { name: 'dotted key', method: 'GET', path: '/q?a.b=1' },
  { name: 'large array index', method: 'GET', path: '/q?arr[25]=x' },
  { name: 'encoded query', method: 'GET', path: '/q?msg=hello%20world&plus=a+b' },
  { name: 'malformed percent in query', method: 'GET', path: '/q?a=%ZZ' },
  { name: 'empty query string', method: 'GET', path: '/q?' },
  // Bodies
  { name: 'GET without body', method: 'GET', path: '/body' },
  { name: 'POST json object', method: 'POST', path: '/body', headers: JSON_TYPE, body: '{"a":1,"n":{"b":[1,2]}}' },
  { name: 'POST json array', method: 'POST', path: '/body', headers: JSON_TYPE, body: '[1,2]' },
  { name: 'POST json primitive', method: 'POST', path: '/body', headers: JSON_TYPE, body: '5' },
  { name: 'POST json with charset', method: 'POST', path: '/body', headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"a":"é"}' },
  { name: 'POST malformed json', method: 'POST', path: '/body', headers: JSON_TYPE, body: '{"a":' },
  { name: 'POST json empty body', method: 'POST', path: '/body', headers: JSON_TYPE, body: '' },
  { name: 'POST text/plain', method: 'POST', path: '/body', headers: { 'content-type': 'text/plain' }, body: 'hello' },
  { name: 'POST without content-type', method: 'POST', path: '/body', body: 'abc' },
  { name: 'POST form-urlencoded', method: 'POST', path: '/body', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' },
  { name: 'POST json over 100kb', method: 'POST', path: '/body', headers: JSON_TYPE, body: JSON.stringify({ big: 'x'.repeat(110 * 1024) }) },
  { name: 'PUT json', method: 'PUT', path: '/body', headers: JSON_TYPE, body: '{"put":true}' },
  { name: 'DELETE', method: 'DELETE', path: '/body/1' },
  { name: 'POST json with query and params', method: 'POST', path: '/p/1?x=2', headers: JSON_TYPE, body: '{"y":3}' },
  // Methods not passed to the provider
  { name: 'PATCH', method: 'PATCH', path: '/x', headers: JSON_TYPE, body: '{}' },
  { name: 'HEAD', method: 'HEAD', path: '/x' },
  { name: 'OPTIONS preflight', method: 'OPTIONS', path: '/x', headers: { origin: 'https://example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } },
  { name: 'GET with origin', method: 'GET', path: '/x', headers: { origin: 'https://example.com' } },
  // Provider results -> responses
  { name: 'OutboundResponse json with headers', method: 'GET', path: '/r', headers: mode('outbound-json') },
  { name: 'OutboundResponse string body', method: 'GET', path: '/r', headers: mode('outbound-string') },
  { name: 'OutboundResponse empty object', method: 'GET', path: '/r', headers: mode('outbound-empty-object') },
  { name: 'OutboundResponse 204', method: 'GET', path: '/r', headers: mode('outbound-204') },
  { name: 'OutboundResponse undefined status', method: 'GET', path: '/r', headers: mode('outbound-undefined-status') },
  { name: 'OutboundResponse invalid status', method: 'GET', path: '/r', headers: mode('outbound-invalid-status') },
  { name: 'OutboundResponse null body', method: 'GET', path: '/r', headers: mode('outbound-null-body') },
  { name: 'OutboundResponse undefined body', method: 'GET', path: '/r', headers: mode('outbound-undefined-body') },
  { name: 'OutboundResponse number body', method: 'GET', path: '/r', headers: mode('outbound-number-body') },
  { name: 'OutboundResponse boolean body', method: 'GET', path: '/r', headers: mode('outbound-boolean-body') },
  { name: 'OutboundResponse array body', method: 'GET', path: '/r', headers: mode('outbound-array-body') },
  { name: 'OutboundResponse content-type header', method: 'GET', path: '/r', headers: mode('outbound-content-type') },
  { name: 'plain object result', method: 'GET', path: '/r', headers: mode('plain-object') },
  { name: 'plain string result', method: 'GET', path: '/r', headers: mode('plain-string') },
  { name: 'undefined result', method: 'GET', path: '/r', headers: mode('plain-undefined') },
  { name: 'BridgeError', method: 'GET', path: '/r', headers: mode('bridge-error') },
  { name: 'Error', method: 'GET', path: '/r', headers: mode('error') },
  { name: 'string rejection', method: 'GET', path: '/r', headers: mode('reject-string') },
  { name: 'timeout', method: 'GET', path: '/r', headers: mode('slow') },
  { name: 'conditional GET on a 201', method: 'GET', path: '/r', headers: { ...mode('outbound-json'), 'if-none-match': '*' } },
  { name: 'conditional GET matching etag', method: 'GET', path: '/r', headers: { 'if-none-match': 'W/"b-Ai2R8hgEarLmHKwesT1qcY913ys"' } },
  { name: 'conditional POST matching etag', method: 'POST', path: '/r', headers: { ...JSON_TYPE, 'if-none-match': 'W/"b-Ai2R8hgEarLmHKwesT1qcY913ys"' }, body: '{}' },
];

/**
 * Provider that records each request and returns what the x-test-mode header asks for
 */
export class BehaviourProvider implements IOutboundProvider {
  public received: IProviderReq[] = [];

  async handler(req: IProviderReq): Promise<any> {
    this.received.push(req);
    // @ts-ignore
    const testMode: string | undefined = req.headers['x-test-mode'];
    switch (testMode) {
      case 'outbound-json':
        return new OutboundResponse({ ok: true, n: [1] }, 201, { 'x-custom': 'v' });
      case 'outbound-string':
        // @ts-ignore
        return new OutboundResponse('hello', 200);
      case 'outbound-empty-object':
        return new OutboundResponse({}, 200);
      case 'outbound-204':
        return new OutboundResponse({ ignored: true }, 204);
      case 'outbound-undefined-status':
        // @ts-ignore
        return new OutboundResponse({ a: 1 }, undefined);
      case 'outbound-invalid-status':
        return new OutboundResponse({ a: 1 }, 1000);
      case 'outbound-null-body':
        // @ts-ignore
        return new OutboundResponse(null, 200);
      case 'outbound-undefined-body':
        // @ts-ignore
        return new OutboundResponse(undefined, 200);
      case 'outbound-number-body':
        // @ts-ignore
        return new OutboundResponse(5, 200);
      case 'outbound-boolean-body':
        // @ts-ignore
        return new OutboundResponse(true, 200);
      case 'outbound-array-body':
        return new OutboundResponse([1, 'a'], 200);
      case 'outbound-content-type':
        return new OutboundResponse({ a: 1 }, 200, { 'content-type': 'text/plain' });
      case 'plain-object':
        return { plain: true };
      case 'plain-string':
        return 'plain';
      case 'plain-undefined':
        return undefined;
      case 'bridge-error':
        throw new BridgeError(403, 'nope', 'Forbidden');
      case 'error':
        throw new Error('boom');
      case 'reject-string':
        throw 'bad';
      case 'slow':
        await new Promise((resolve) => setTimeout(resolve, BEHAVIOUR_TIMEOUT_MS + 200));
        return new OutboundResponse({ late: true }, 200);
      default:
        return new OutboundResponse({ ok: true }, 200);
    }
  }
}

// Response headers that are compared (date and keep-alive details vary per run)
const COMPARED_HEADERS = [
  'content-type',
  'content-length',
  'etag',
  'x-powered-by',
  'x-custom',
  'vary',
  'allow',
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-allow-credentials',
  'access-control-expose-headers',
  'access-control-max-age',
  'transfer-encoding',
];

function send(c: IBehaviourCase): Promise<Omit<IBehaviourResult, 'provider'>> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { ...(c.headers || {}) };
    if (c.body !== undefined) headers['content-length'] = Buffer.byteLength(c.body);
    const req = http.request(
      { port: BEHAVIOUR_PORT, method: c.method, path: c.path, headers, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          const picked: Record<string, string | string[] | undefined> = {};
          for (const h of COMPARED_HEADERS) {
            if (res.headers[h] !== undefined) picked[h] = res.headers[h];
          }
          resolve({ status: res.statusCode, headers: picked, body });
        });
      }
    );
    req.on('error', reject);
    if (c.body !== undefined) req.write(c.body);
    req.end();
  });
}

/**
 * Runs every case against a fresh bridge and returns the results by case name
 */
export async function runBehaviourCases(): Promise<Record<string, IBehaviourResult>> {
  const provider = new BehaviourProvider();
  const bridge = new CoronadoBridge({
    ports: [BEHAVIOUR_PORT],
    outboundProvider: provider,
    requestTimeoutMs: BEHAVIOUR_TIMEOUT_MS,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const results: Record<string, IBehaviourResult> = {};
  try {
    for (const c of behaviourCases) {
      const before = provider.received.length;
      const response = await send(c);
      // A timed-out handler still runs; let it finish before the next case
      if (c.headers?.['x-test-mode'] === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      const got = provider.received.slice(before);
      results[c.name] = {
        provider: got.length ? normalise(got[0]) : null,
        ...response,
      };
    }
  } finally {
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
  }
  return results;
}

// JSON round trip: the fixture compares plain data (undefined fields drop out)
function normalise(req: IProviderReq): IProviderReq {
  const out: any = JSON.parse(JSON.stringify(req));
  // Record whether body/query were undefined, since JSON drops them
  out.bodyType = req.body === undefined ? 'undefined' : Array.isArray(req.body) ? 'array' : typeof req.body;
  out.queryType = req.query === undefined ? 'undefined' : typeof req.query;
  out.queryPrototype = req.query ? (Object.getPrototypeOf(req.query) === null ? 'null' : 'Object') : 'none';
  return out;
}
