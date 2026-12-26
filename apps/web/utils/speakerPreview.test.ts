import { drawSpeakerPreview } from './speakerPreview';

const previous = globalThis.createImageBitmap;
afterEach(() => {
  globalThis.createImageBitmap = previous;
});

function fixture() {
  const context = { clearRect: jest.fn(), drawImage: jest.fn() };
  const canvas = { width: 440, height: 440, getContext: () => context } as unknown as HTMLCanvasElement;
  const bitmap = { width: 880, height: 440, close: jest.fn() } as unknown as ImageBitmap;
  const file = new File(['photo'], 'speaker.jpg');
  const controller = new AbortController();
  globalThis.createImageBitmap = jest.fn().mockResolvedValue(bitmap);
  return { context, canvas, bitmap, file, controller };
}

test('the speaker preview draws only decoded pixels with the original aspect ratio', async () => {
  const { file, context, canvas, bitmap, controller } = fixture();
  await drawSpeakerPreview(file, canvas, controller.signal);
  expect(context.drawImage).toHaveBeenCalledWith(bitmap, 0, 110, 440, 220);
  expect(bitmap.close).toHaveBeenCalledTimes(1);
});

test('a late selection releases its bitmap without touching the new preview', async () => {
  const { file, context, canvas, bitmap, controller } = fixture();
  const drawing = drawSpeakerPreview(file, canvas, controller.signal);
  controller.abort();
  await drawing;
  expect(context.drawImage).not.toHaveBeenCalled();
  expect(bitmap.close).toHaveBeenCalledTimes(1);
});

test('undecodable input never reaches the canvas', async () => {
  const { file, context, canvas, controller } = fixture();
  globalThis.createImageBitmap = jest.fn().mockRejectedValue(new Error('Unsupported image'));
  await expect(drawSpeakerPreview(file, canvas, controller.signal)).rejects.toThrow('Unsupported image');
  expect(context.drawImage).not.toHaveBeenCalled();
});
