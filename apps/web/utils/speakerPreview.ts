// Draw decoded pixels only. Local file contents and object URLs never become
// a DOM URL, and a late decode cannot overwrite a more recent selection.
export async function drawSpeakerPreview(file: File, canvas: HTMLCanvasElement, signal: AbortSignal) {
  const bitmap = await createImageBitmap(file);
  try {
    if (signal.aborted) return;
    const context = canvas.getContext('2d');
    if (!context || !bitmap.width || !bitmap.height) throw new Error('Image unavailable');
    const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  } finally {
    bitmap.close();
  }
}
