import { pulled } from './PullToRefresh';

test('a pull follows the finger, more slowly the further it goes, and stays on the screen', () => {
  expect(pulled(-50, 700)).toBe(0);
  expect(pulled(20, 700)).toBeGreaterThan(8);
  expect(pulled(40, 700)).toBeLessThan(64);
  expect(pulled(200, 700)).toBeGreaterThan(64);
  expect(pulled(400, 700) - pulled(300, 700)).toBeLessThan(pulled(100, 700));
  expect(pulled(5000, 700)).toBeLessThan(700);
});
