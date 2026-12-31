/** The card and its loading placeholder share these, so rows never move when
 * content arrives. On phones a publisher's card reserves its status line: the
 * line can appear, change or clear without resizing the row. */
export function sermonCardSize(screen: 'phone' | 'tablet' | 'desktop', statusLine: boolean) {
  const image = screen === 'desktop' ? 150 : screen === 'tablet' ? 90 : 70;
  return { image, height: screen === 'phone' && statusLine ? 87 : image };
}
