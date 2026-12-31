/** The card and its loading placeholder share these, so rows never move when
 * content arrives. On phones a publisher's card reserves its status line: the
 * line can appear, change or clear without resizing the row. Phone rows match
 * the compact production layout and may not exceed 82px. */
export function sermonCardSize(screen: 'phone' | 'tablet' | 'desktop', statusLine: boolean) {
  const image = screen === 'desktop' ? 150 : screen === 'tablet' ? 90 : 70;
  // Phone rows without a status line are their artwork and its 1px borders.
  const height = screen === 'phone' ? (statusLine ? 82 : image + 2) : image;
  return { image, height };
}
