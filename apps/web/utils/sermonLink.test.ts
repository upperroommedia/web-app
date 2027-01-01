const getDoc = jest.fn();
jest.mock('../firebase/firestore', () => ({
  __esModule: true,
  default: {},
  doc: (_db: unknown, ...path: string[]) => path.join('/'),
  getDoc: (ref: string) => getDoc(ref),
}));
import { readSermonLink } from '../hooks/useSermonLink';

const read = (data: unknown) => {
  getDoc.mockResolvedValueOnce({ data: () => data });
  return readSermonLink('sermon', 'media');
};

it('links a sermon only to a record saved for its current Subsplash item', async () => {
  expect(await read({ subsplashId: 'media', shortCode: 't3cm6f5' })).toBe('https://subspla.sh/t3cm6f5');
  expect(getDoc).toHaveBeenCalledWith('sermonLinks/sermon');
  expect(await read({ subsplashId: 'earlier-media', shortCode: 't3cm6f5' })).toBeUndefined();
  expect(await read({ subsplashId: 'media', shortCode: '../../evil' })).toBeUndefined();
  expect(await read(undefined)).toBeUndefined();
});

it('treats a refused or failed read as no link', async () => {
  getDoc.mockRejectedValueOnce(new Error('permission-denied'));
  expect(await readSermonLink('sermon', 'media')).toBeUndefined();
});
