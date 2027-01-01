import { pauseAfterRefusedRead } from './repairReadRefusal';

const refused = (status: number, retryAfter?: string, method = 'GET') => ({
  config: { method },
  response: { status, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } },
});
beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test.each([
  [429, '20', 20_000],
  [503, undefined, 0],
  [503, 'soon', 0],
])('a read refused with %s and Retry-After %s stays pending', (status, header, retryAfterMs) => {
  expect(pauseAfterRefusedRead(refused(status, header))).toEqual({
    state: 'blocked',
    code: 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING',
    retryAfterMs,
  });
});

test('a Retry-After date is honoured', () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T12:00:00Z'));
  expect(pauseAfterRefusedRead(refused(429, 'Thu, 31 Dec 2026 12:01:30 GMT')).retryAfterMs).toBe(90_000);
});

test.each([refused(500), refused(429, '5', 'DELETE'), new Error('PUBLISHING_CRITICAL_REPAIR_INVALID'), undefined])(
  'any other failure is rethrown',
  (error) => {
    let thrown: unknown = 'nothing';
    try {
      pauseAfterRefusedRead(error);
    } catch (value) {
      thrown = value;
    }
    expect(thrown).toBe(error);
  }
);
