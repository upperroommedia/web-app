import { subscribeVisibleIds } from './subscribeVisibleIds';

test('one stale owner hit falls back to exact queries and closes every listener', () => {
  const unsubscribe = jest.fn();
  const failures = jest.fn();
  const listen = jest.fn((_ids: string[], _cursor: boolean, _fail: (error: { code: string }) => void) => unsubscribe);
  const close = subscribeVisibleIds(['one', 'gone'], true, listen, failures);
  expect(listen).toHaveBeenCalledTimes(1);
  listen.mock.calls[0][2]({ code: 'permission-denied' });
  expect(listen.mock.calls.map(([ids, cursor]) => [ids, cursor])).toEqual([
    [['one', 'gone'], false],
    [['one'], true],
    [['gone'], true],
  ]);
  expect(failures).not.toHaveBeenCalled();
  listen.mock.calls[2][2]({ code: 'permission-denied' });
  expect(failures).toHaveBeenCalledWith(['gone'], { code: 'permission-denied' });
  close();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
  listen.mock.calls[0][2]({ code: 'permission-denied' });
  expect(listen).toHaveBeenCalledTimes(3);
});
test.each([
  [false, 'permission-denied'],
  [true, 'unavailable'],
] as const)('no fanout for scope %s and error %s', (scope, code) => {
  const failures = jest.fn();
  const listen = jest.fn((_ids: string[], _cursor: boolean, fail: (error: { code: string }) => void) => {
    fail({ code });
    return jest.fn();
  });
  subscribeVisibleIds(['one', 'two'], scope, listen, failures)();
  expect(listen).toHaveBeenCalledTimes(1);
  expect(failures).toHaveBeenCalledTimes(1);
});
