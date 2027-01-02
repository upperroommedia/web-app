import type { Event } from '@sentry/react';

const getExceptionValues = (event: Event): string[] =>
  (event.exception?.values ?? [])
    .map((exception) => exception.value)
    .filter((value): value is string => typeof value === 'string');

const getExceptionValue = (event: Event): string => getExceptionValues(event)[0] ?? '';

const getExceptionType = (event: Event): string => {
  const type = event.exception?.values?.[0]?.type;
  return typeof type === 'string' ? type : '';
};

const getTagValue = (event: Event, key: string): string => {
  const value = event.tags?.[key];
  return typeof value === 'string' ? value : '';
};

const getRequestUrl = (event: Event): string => {
  const url = event.request?.url;
  return typeof url === 'string' ? url : '';
};

const isFirebaseApi = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.origin === 'https://firebase.googleapis.com' && !url.username && !url.password;
  } catch {
    return false;
  }
};

const getRequestApiTarget = (event: Event): string => {
  const url = getRequestUrl(event);
  const exceptionValue = getExceptionValue(event);
  const message = event.message;

  return [url, exceptionValue, typeof message === 'string' ? message : ''].join(' ');
};

const hasWebChannelStackFrame = (event: Event): boolean =>
  (event.exception?.values ?? []).some((exception) =>
    exception.stacktrace?.frames?.some((frame) => {
      const filename = typeof frame.filename === 'string' ? frame.filename : '';
      const moduleName = typeof frame.module === 'string' ? frame.module : '';

      return (
        filename.includes('closure-net/firebase/webchannel_blob_es2018.js') ||
        moduleName === 'closure-net/firebase/webchannel_blob_es2018'
      );
    })
  );

export const shouldDropClientSentryEvent = (event: Event): boolean => {
  const exceptionType = getExceptionType(event);
  const exceptionValue = getExceptionValue(event);
  const browserName = getTagValue(event, 'browser.name');
  const transaction = event.transaction || '';
  const requestUrl = getRequestUrl(event);

  if (getExceptionValues(event).some((value) => value === 'routeChange aborted.')) {
    return true;
  }

  if (exceptionType === 'AbortError' && exceptionValue === 'Fetch is aborted') {
    return true;
  }

  if (
    exceptionType === 'AbortError' &&
    exceptionValue === 'signal is aborted without reason' &&
    hasWebChannelStackFrame(event)
  ) {
    return true;
  }

  if (
    exceptionType === 'TypeError' &&
    exceptionValue === 'Load failed' &&
    browserName === 'DuckDuckGo' &&
    (transaction === '/admin/sermons' || requestUrl.includes('/admin/sermons'))
  ) {
    return true;
  }

  if (exceptionValue === 'Invalid call to runtime.sendMessage(). Tab not found.') {
    return true;
  }

  if (exceptionValue === 'INTERNAL ASSERTION FAILED: Pending promise was never set') {
    return true;
  }

  const apiTarget = getRequestApiTarget(event);
  if (apiTarget.includes('/_fah/image/process') && exceptionValue.includes('_error.js called with falsy error')) {
    return true;
  }

  if (exceptionType === 'TypeError' && exceptionValue === 'Load failed' && isFirebaseApi(requestUrl)) {
    return true;
  }

  // A dropped connection during a search. The page already shows no results, or keeps the old ones.
  if (
    exceptionType === 'RetryError' &&
    exceptionValue.includes('Unreachable hosts') &&
    getTagValue(event, 'error.surface') === 'handled-ui'
  ) {
    return true;
  }

  if (apiTarget.includes('installations/request-failed')) {
    return true;
  }

  return false;
};
