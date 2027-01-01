import { createResumableSearchClient } from './resumableSearchClient';

type Attached = Parameters<ReturnType<typeof createResumableSearchClient>['attach']>[0];
const client = (key: string) => {
  const search = jest.fn(async (request: unknown) => ({ key, request }));
  return { search, attached: { search, clearCache: jest.fn() } as unknown as Attached };
};

test('searches made before the first key wait for it without asking for another', async () => {
  const renew = jest.fn();
  const view = createResumableSearchClient(renew);
  const pending = view.client.search([] as never);
  const first = client('first');
  expect(view.attach(first.attached)).toBe(false);
  await expect(pending).resolves.toEqual({ key: 'first', request: [] });
  expect(renew).not.toHaveBeenCalled();
});

test('an expired client is never searched again; the search waits for its replacement', async () => {
  const renew = jest.fn();
  const view = createResumableSearchClient(renew);
  const first = client('first');
  view.attach(first.attached);
  view.attach(null);
  const pending = view.client.search([] as never);
  expect(renew).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(first.search).not.toHaveBeenCalled();
  // The waiting search refreshes the view, so no second refresh is needed.
  expect(view.attach(client('second').attached)).toBe(false);
  await expect(pending).resolves.toMatchObject({ key: 'second' });
});

test('a replacement after a gap asks for a refresh; a direct replacement does not', () => {
  const view = createResumableSearchClient(jest.fn());
  view.attach(client('first').attached);
  expect(view.attach(client('second').attached)).toBe(false);
  view.attach(null);
  expect(view.attach(client('third').attached)).toBe(true);
});
