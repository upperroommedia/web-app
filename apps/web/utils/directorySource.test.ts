import { directorySource } from '../hooks/useDirectoryData';
import type { User } from '../types/User';

describe('account directory reads', () => {
  const admin = { uid: 'admin' } as User;
  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces concurrent reads for one identity, expires and never crosses an auth session', async () => {
    jest.useFakeTimers();
    const load = jest.fn(async () => ['first']);
    const source = directorySource(load);
    await Promise.all([source.get(admin), source.get(admin)]);
    await source.get(admin);
    expect(load).toHaveBeenCalledTimes(1);
    const nextSession = { uid: admin.uid } as User;
    expect(source.read(nextSession)).toBeUndefined();
    await source.get(nextSession);
    expect(load).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(30_000);
    await source.get(admin);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('discards late snapshots after an account change', async () => {
    let finish!: (value: string[]) => void;
    const old = new Promise<string[]>((resolve) => {
      finish = resolve;
    });
    const load = jest.fn(async () => ['updated']).mockReturnValueOnce(old);
    const source = directorySource(load);
    const before = source.get(admin);
    source.invalidate(admin);
    expect(await source.get(admin)).toEqual(['updated']);
    finish(['prior']);
    await before;
    expect(await source.get(admin)).toEqual(['updated']);
  });

  it('allows an immediate retry after a failed read', async () => {
    const load = jest.fn(async () => ['ok']).mockRejectedValueOnce(new Error('offline'));
    const source = directorySource(load);
    await expect(source.get(admin)).rejects.toThrow('offline');
    expect(await source.get(admin)).toEqual(['ok']);
  });
});
