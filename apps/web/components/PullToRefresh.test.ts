import { pulled } from './PullToRefresh';

test('a pull follows the finger more slowly and never leaves the top of the page', () => {
  expect(pulled(-50)).toBe(0);
  expect(pulled(20)).toBeGreaterThan(8);
  expect(pulled(300)).toBeGreaterThan(64);
  expect(pulled(5000)).toBeLessThanOrEqual(96);
});
