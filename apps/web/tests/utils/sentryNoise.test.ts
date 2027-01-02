import { shouldDropClientSentryEvent } from '../../utils/sentryNoise';

describe('shouldDropClientSentryEvent', () => {
  it('drops route abort errors', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'Error', value: 'routeChange aborted.' }],
        },
      })
    ).toBe(true);
  });

  it('drops route abort errors even when Sentry appends another exception first', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [
            { type: 'Error', value: 'Navigation cancelled' },
            { type: 'Error', value: 'routeChange aborted.' },
          ],
        },
      })
    ).toBe(true);
  });

  it('drops firestore abort noise', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'AbortError', value: 'Fetch is aborted' }],
        },
      })
    ).toBe(true);
  });

  it('drops aborts raised while Firestore WebChannel intentionally closes a stream', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [
            {
              type: 'AbortError',
              value: 'signal is aborted without reason',
              stacktrace: {
                frames: [
                  {
                    filename: 'node_modules/node_modules/closure-net/firebase/webchannel_blob_es2018.js',
                    module: 'closure-net/firebase/webchannel_blob_es2018',
                    function: 'request.abort',
                  },
                ],
              },
            },
          ],
        },
      })
    ).toBe(true);
  });

  it('keeps matching abort messages that do not originate in Firestore WebChannel', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [
            {
              type: 'AbortError',
              value: 'signal is aborted without reason',
              stacktrace: {
                frames: [
                  {
                    filename: 'app/upload.ts',
                    module: 'app/upload',
                    function: 'uploadRecording',
                  },
                ],
              },
            },
          ],
        },
      })
    ).toBe(false);
  });

  it('drops duckduckgo load-failed noise on admin sermons', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'TypeError', value: 'Load failed' }],
        },
        tags: {
          'browser.name': 'DuckDuckGo',
        },
        transaction: '/admin/sermons',
      })
    ).toBe(true);
  });

  it('keeps unrelated load failures', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'TypeError', value: 'Load failed' }],
        },
        tags: {
          'browser.name': 'Chrome',
        },
        transaction: '/admin/sermons',
      })
    ).toBe(false);
  });

  it('drops browser extension runtime tab noise', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'Error', value: 'Invalid call to runtime.sendMessage(). Tab not found.' }],
        },
      })
    ).toBe(true);
  });

  it('drops firebase auth redirect assertion noise', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'Error', value: 'INTERNAL ASSERTION FAILED: Pending promise was never set' }],
        },
      })
    ).toBe(true);
  });

  it('drops image rewrite underscore-error noise', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'Error', value: '_error.js called with falsy error (undefined)' }],
        },
        request: {
          url: 'https://uploader.example.test/_fah/image/process',
        },
      })
    ).toBe(true);
  });

  it('drops firebase analytics load failures', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'TypeError', value: 'Load failed' }],
        },
        request: {
          url: 'https://firebase.googleapis.com/v1alpha/projects/-/apps/-/webConfig',
        },
      })
    ).toBe(true);
  });

  it.each([
    'https://firebase.googleapis.com.example.org/',
    'https://example.org/?next=https://firebase.googleapis.com',
    'https://firebase.googleapis.com@example.org/',
    'http://firebase.googleapis.com/',
    'not a URL',
  ])('keeps load failures on unrelated URLs %s', (url) => {
    expect(
      shouldDropClientSentryEvent({
        exception: { values: [{ type: 'TypeError', value: 'Load failed' }] },
        request: { url },
        message: 'https://firebase.googleapis.com',
      })
    ).toBe(false);
  });

  it('drops firebase installations request failures', () => {
    expect(
      shouldDropClientSentryEvent({
        exception: {
          values: [{ type: 'FirebaseError', value: 'Firebase: Error (installations/request-failed).' }],
        },
      })
    ).toBe(true);
  });

  it('drops a search that lost its connection only when the page handled it', () => {
    const event = (surface?: string) => ({
      exception: { values: [{ type: 'RetryError', value: 'Unreachable hosts - the search service could not be reached.' }] },
      tags: surface ? { 'error.surface': surface } : {},
    });
    expect(shouldDropClientSentryEvent(event('handled-ui'))).toBe(true);
    expect(shouldDropClientSentryEvent(event())).toBe(false);
  });
});
