/** The card and its loading placeholder share these, so rows never move when
 * content arrives. On phones a publisher's card reserves its status line: the
 * line can appear, change or clear without resizing the row. Phone rows match
 * the compact production layout and may not exceed 82px. */
export function sermonCardSize(screen: 'phone' | 'tablet' | 'desktop', statusLine: boolean) {
  if (screen !== 'phone') {
    const size = screen === 'desktop' ? 150 : 90;
    return { image: size, height: size };
  }
  // The artwork is square and fills the row inside its 1px borders.
  const height = statusLine ? 82 : 72;
  return { image: height - 2, height };
}
