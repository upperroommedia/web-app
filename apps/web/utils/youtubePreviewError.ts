// https://developers.google.com/youtube/iframe_api_reference#onError
export function youtubePreviewError(code?: number): string {
  switch (code) {
    case 153:
      return 'YouTube couldn’t verify the uploader site (error 153). Reload the page or try another browser.';
    case 100:
      return 'YouTube couldn’t find this video. It may be private or deleted.';
    case 101:
    case 150:
      return 'The owner doesn’t allow this video to play outside YouTube.';
    case 2:
      return 'YouTube couldn’t open this video (error 2). Retry the preview or check the video ID.';
    case 5:
      return 'YouTube couldn’t play this video in your browser (error 5). Retry the preview or try another browser.';
    default:
      return 'The YouTube preview couldn’t load. Check your connection and try again.';
  }
}
