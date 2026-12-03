import { afterEach, describe, expect, it, vi } from 'vitest';
import { setRedis } from '../lib/redis.js';

const store = new Map<string, string>();
const redis = {
  ping: async () => 'PONG', quit: async () => 'OK',
  get: async (key: string) => store.get(key) ?? null,
  set: async (key: string, value: string) => {
    if (store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  },
  eval: async (script: string, _count: number, lock: string, ...args: Array<string | number>) => {
    if (script.includes('PEXPIRE')) return store.get(lock) === args[0] ? 1 : 0;
    if (script.includes('KEYS[2]')) {
      const [resultKey, token, value] = args;
      if (store.get(lock) !== token) return 0;
      store.set(String(resultKey), String(value));
    } else if (store.get(lock) !== args[0]) return 0;
    store.delete(lock);
    return 1;
  },
};

afterEach(() => { setRedis(null); store.clear(); vi.restoreAllMocks(); });

describe('coordenação compartilhada de operações', () => {
  it('duas instâncias compartilham o resultado sem executar outra leitura', async () => {
    const { sharedRead } = await import('../lib/shared-work.js');
    setRedis(redis);
    let calls = 0;
    const load = async () => { calls += 1; return { id: 42 }; };
    expect(await sharedRead('same-product', load, 1000)).toEqual({ id: 42 });
    vi.resetModules();
    const other = await import('../lib/shared-work.js');
    const { setRedis: setOtherRedis } = await import('../lib/redis.js');
    setOtherRedis(redis);
    expect(await other.sharedRead('same-product', load, 1000)).toEqual({ id: 42 });
    expect(calls).toBe(1);
    setOtherRedis(null);
  });

  it('não guarda falha e libera a exclusão para nova tentativa', async () => {
    const { sharedRead } = await import('../lib/shared-work.js');
    await expect(sharedRead('failure', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(await sharedRead('failure', async () => 7)).toBe(7);
  });

  it('execução exclusiva concorrente não inicia outro trabalho', async () => {
    const { exclusiveWork } = await import('../lib/shared-work.js');
    let finish!: () => void;
    const first = exclusiveWork('reconcile', () => new Promise<void>((resolve) => { finish = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await exclusiveWork('reconcile', async () => 'duplicado')).toBeNull();
    finish();
    await first;
  });
});
