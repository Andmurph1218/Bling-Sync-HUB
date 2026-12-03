import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { LiveBlingCatalogReader, runBlingCall } from '../connectors/bling/bling-erp.js';
import { OAuthTokenManager } from '../connectors/oauth-token-manager.js';
import * as slots from '../connectors/bling/bling-http-limit.js';

afterEach(() => vi.restoreAllMocks());

it('prepara token antes do slot e autoriza separadamente o reenvio após 401', async () => {
  const order: string[] = [];
  const tokenSpy = vi.spyOn(OAuthTokenManager.prototype, 'getValidAccessToken').mockImplementation(async (_provider, _refresh, options) => {
    order.push('token');
    return options?.forceRefresh ? 'renewed' : 'initial';
  });
  vi.spyOn(slots, 'acquireBlingRequestSlot').mockImplementation(async () => { order.push('slot'); });
  let sent = 0;
  vi.spyOn(https, 'request').mockImplementation(((_url: unknown, options: https.RequestOptions, callback: (response: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => undefined;
    req.end = () => queueMicrotask(() => {
      order.push('http');
      sent += 1;
      expect((options.headers as Record<string, string>).Authorization).toBe(sent === 1 ? 'Bearer initial' : 'Bearer renewed');
      const res = Object.assign(new PassThrough(), { headers: {}, statusCode: sent === 1 ? 401 : 200 });
      callback(res);
      res.end(JSON.stringify({ data: [{ id: 1 }] }));
    });
    return req;
  }) as typeof https.request);
  expect(await new LiveBlingCatalogReader().readJson('/depositos')).toEqual({ data: [{ id: 1 }] });
  expect(order).toEqual(['token', 'slot', 'http', 'token', 'slot', 'http']);
  expect(tokenSpy.mock.calls[1]?.[2]).toEqual({ forceRefresh: true, knownStaleAccessToken: 'initial' });
});

it('publica a penalidade do último 429 mesmo sem nova tentativa', async () => {
  const delays: number[] = [];
  const result = await runBlingCall('GET', async () => ({ status: 429, data: {}, headers: { 'retry-after': '2' } }),
    async () => { throw new Error('não deve esperar outra tentativa'); },
    { maxAttempts: 1, onRateLimit: (delay) => { delays.push(delay); } });
  expect(result.status).toBe(429);
  expect(delays).toEqual([2000]);
});
