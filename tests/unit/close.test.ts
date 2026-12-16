import 'mocha';
import { expect } from 'chai';
import http from 'http';

import CoronadoBridge, { IOutboundProvider } from '../../src/index';

const CLOSE_PORT_1 = 3010;
const CLOSE_PORT_2 = 3011;
const CLOSE_PORT_3 = 3012;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Responds after delayMs
class DelayedProvider implements IOutboundProvider {
  constructor(private delayMs: number) {}
  async handler(): Promise<any> {
    await sleep(this.delayMs);
    return { ok: true };
  }
}

// Sends a GET over a keep-alive agent and resolves with the response
function get(
  port: number,
  agent: http.Agent
): Promise<{ status?: number; connection?: string; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ port, path: '/test', agent }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            connection: res.headers.connection,
            body,
          })
        );
      })
      .on('error', reject);
  });
}

// Resolves with the time close() took to call its callback
function timeClose(bridge: CoronadoBridge, options?: { forceCloseAfterMs?: number }) {
  const start = Date.now();
  return new Promise<number>((resolve) =>
    bridge.close(() => resolve(Date.now() - start), options)
  );
}

describe('HTTP Bridge close', function () {
  this.timeout(10000);

  it('calls the callback when there are no ports', async () => {
    const bridge = new CoronadoBridge({
      ports: [],
      outboundProvider: new DelayedProvider(0),
    });
    const elapsed = await timeClose(bridge);
    expect(elapsed).to.be.lessThan(100);
  });

  it('closes an idle keep-alive connection right away', async () => {
    const bridge = new CoronadoBridge({
      ports: [CLOSE_PORT_1],
      outboundProvider: new DelayedProvider(0),
    });
    await sleep(100);
    const agent = new http.Agent({ keepAlive: true });
    const res = await get(CLOSE_PORT_1, agent);
    expect(res.status).to.equal(200);

    const elapsed = await timeClose(bridge);
    expect(elapsed).to.be.lessThan(1000);
    agent.destroy();
  });

  it('lets an in-flight request finish, then closes its keep-alive connection', async () => {
    const bridge = new CoronadoBridge({
      ports: [CLOSE_PORT_2],
      outboundProvider: new DelayedProvider(500),
    });
    await sleep(100);
    const agent = new http.Agent({ keepAlive: true });
    const pending = get(CLOSE_PORT_2, agent);
    await sleep(100);

    const elapsed = await timeClose(bridge);
    const res = await pending;
    expect(res.status).to.equal(200);
    expect(res.body).to.contain('ok');
    expect(res.connection).to.equal('close');
    // Request takes ~400ms more; without the fix this waited for the 5s keep-alive timeout
    expect(elapsed).to.be.lessThan(2000);
    agent.destroy();
  });

  it('closes remaining connections after forceCloseAfterMs', async () => {
    const bridge = new CoronadoBridge({
      ports: [CLOSE_PORT_3],
      outboundProvider: new DelayedProvider(5000),
    });
    await sleep(100);
    const agent = new http.Agent({ keepAlive: true });
    const pending = get(CLOSE_PORT_3, agent).catch((e) => e);
    await sleep(100);

    const elapsed = await timeClose(bridge, { forceCloseAfterMs: 300 });
    expect(elapsed).to.be.lessThan(1500);
    const result = await pending;
    expect(result).to.be.instanceOf(Error);
    agent.destroy();
  });
});
