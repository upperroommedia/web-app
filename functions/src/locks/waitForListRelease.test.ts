import { waitForListRelease } from './waitForListRelease';
test('release wakes once and removes only this listener', async () => {
  const stop = jest.fn();
  let send!: (value: unknown) => void;
  const pending = waitForListRelease((notify) => {
    send = notify;
    return stop;
  });
  send({ leaseExpiresAtMs: Date.now() + 10000 });
  expect(stop).not.toHaveBeenCalled();
  send(null);
  send(null);
  await pending;
  expect(stop).toHaveBeenCalledTimes(1);
});
test('a lost notification cannot strand retries', async () => {
  jest.useFakeTimers();
  try {
    const stop = jest.fn();
    const pending = waitForListRelease(() => stop);
    jest.advanceTimersByTime(12000);
    await pending;
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
test('release before subscription or listener cancellation falls back to regular retries', async () => {
  for (const mode of ['expired', 'cancelled']) {
    const stop = jest.fn();
    await waitForListRelease((notify, failed) => {
      if (mode === 'expired') notify({ leaseExpiresAtMs: 1 });
      else failed();
      return stop;
    });
    expect(stop).toHaveBeenCalledTimes(1);
  }
});
