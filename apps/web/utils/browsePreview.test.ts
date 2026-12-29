import { rememberPage, previewPage } from './browsePreview';
test('recent labels are isolated by page, role and sign-in and omit hidden rows and private fields', () => {
  const user = { uid: 'u', role: 'admin' };
  const row = { id: '1', label: 'One', email: 'private' };
  rememberPage(user, 'sermons', [row]);
  expect(previewPage(user, 'sermons')).toEqual([{ id: '1', label: 'One' }]);
  expect(previewPage(user, 'series')).toEqual([]);
  expect(previewPage({ ...user }, 'sermons')).toEqual([]);
  expect(previewPage(user, 'sermons', ['1'])).toEqual([]);
  user.role = 'uploader';
  expect(previewPage(user, 'sermons')).toEqual([]);
});
test('expired and cleared previews fail closed', () => {
  jest.useFakeTimers();
  try {
    const user = { uid: 'u' };
    rememberPage(user, 'series', [{ id: '1', label: 'One' }]);
    jest.advanceTimersByTime(30000);
    expect(previewPage(user, 'series')).toEqual([]);
    rememberPage(user, 'series', []);
    expect(previewPage(user, 'series')).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});
