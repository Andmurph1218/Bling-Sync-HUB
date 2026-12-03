import crypto from 'node:crypto';
import { getRedis } from './redis.js';

interface WorkRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<unknown>;
  eval(script: string, keys: number, ...args: Array<string | number>): Promise<unknown>;
}

const local = new Map<string, Promise<unknown>>();
const LEASE_MS = 30_000;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;
const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`;
const PUBLISH = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
redis.call('DEL', KEYS[1]) return 1`;

async function coordinated<T>(key: string, task: () => Promise<T>, cacheMs: number, skip: boolean): Promise<T | null> {
  const client = getRedis() as Partial<WorkRedis>;
  if (!client.eval || !client.set || !client.get) {
    if (process.env.VITEST !== 'true') throw new Error('shared_work_redis_unavailable');
    return task();
  }
  const redis = client as WorkRedis;
  const lock = `hub:work:${key}`;
  const resultKey = `${lock}:result`;
  const owner = crypto.randomUUID();
  const deadline = Date.now() + 300_000;
  for (;;) {
    if (cacheMs > 0) {
      const result = await redis.get(resultKey);
      if (result !== null) return (JSON.parse(result) as { value: T }).value;
    }
    if (await redis.set(lock, owner, 'PX', LEASE_MS, 'NX') === 'OK') break;
    if (skip) return null;
    if (Date.now() >= deadline) throw new Error('shared_work_wait_timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let lost = false;
  const heartbeat = setInterval(() => {
    void redis.eval(RENEW, 1, lock, owner, LEASE_MS)
      .then((renewed) => { if (Number(renewed) !== 1) lost = true; })
      .catch(() => { lost = true; });
  }, LEASE_MS / 3);
  heartbeat.unref();
  try {
    if (cacheMs > 0) {
      const result = await redis.get(resultKey);
      if (result !== null) return (JSON.parse(result) as { value: T }).value;
    }
    const value = await task();
    if (lost) throw new Error('shared_work_lease_lost');
    if (cacheMs > 0 && Number(await redis.eval(PUBLISH, 2, lock, resultKey, owner, JSON.stringify({ value }), cacheMs)) !== 1) {
      throw new Error('shared_work_lease_lost');
    }
    return value;
  } finally {
    clearInterval(heartbeat);
    await redis.eval(RELEASE, 1, lock, owner);
  }
}

export function sharedRead<T>(key: string, task: () => Promise<T>, cacheMs = 5_000): Promise<T> {
  const existing = local.get(key);
  if (existing) return existing as Promise<T>;
  const pending = coordinated(key, task, cacheMs, false).finally(() => { local.delete(key); });
  local.set(key, pending);
  return pending as Promise<T>;
}

export function exclusiveWork<T>(key: string, task: () => Promise<T>): Promise<T | null> {
  if (local.has(key)) return Promise.resolve(null);
  const pending = coordinated(key, task, 0, true).finally(() => { local.delete(key); });
  local.set(key, pending);
  return pending;
}
