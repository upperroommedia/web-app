export {};

const initMock = jest.fn();
const replayIntegrationMock = jest.fn((_options: unknown) => ({ name: 'replay' }));

jest.mock('@sentry/react', () => ({
  __esModule: true,
  addIntegration: jest.fn(),
  browserTracingIntegration: () => ({ name: 'BrowserTracing' }),
  init: (options: unknown) => initMock(options),
  replayIntegration: (options: unknown) => replayIntegrationMock(options),
}));

describe('client Sentry instrumentation', () => {
  beforeEach(() => {
    jest.resetModules();
    initMock.mockReset();
    replayIntegrationMock.mockClear();
  });

  it('masks replay text and media when the recorder is loaded', async () => {
    const { startReplay } = await import('../../sentryReplay');
    startReplay();
    expect(replayIntegrationMock).toHaveBeenCalledWith({ maskAllText: true, blockAllMedia: true });
  });

  it('installs the client noise filter on the browser entrypoint', async () => {
    await import('../../instrumentation-client');

    expect(initMock).toHaveBeenCalledTimes(1);
    const options = initMock.mock.calls[0][0] as {
      beforeSend: (event: { exception?: { values?: Array<{ type?: string; value?: string }> } }) => unknown;
    };
    const intentionalRouteAbort = {
      exception: {
        values: [{ type: 'Error', value: 'routeChange aborted.' }],
      },
    };
    const unexpectedError = {
      exception: {
        values: [{ type: 'TypeError', value: 'Unexpected application failure' }],
      },
    };

    expect(options.beforeSend(intentionalRouteAbort)).toBeNull();
    expect(options.beforeSend(unexpectedError)).toBe(unexpectedError);
  });
});

it('defers replay and cleans up listeners across remounts', async () => {
  jest.useFakeTimers();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
  });
  jest.resetModules();
  replayIntegrationMock.mockClear();
  jest.doMock('../../sentry.shared', () => ({
    webSentryConfig: { enabled: true, replaysOnErrorSampleRate: 1 },
    webTracePropagationTargets: [],
  }));
  try {
    const { scheduleReplay } = await import('../../instrumentation-client');
    const cancel = scheduleReplay();
    cancel?.();
    jest.advanceTimersByTime(6000);
    expect(replayIntegrationMock).not.toHaveBeenCalled();
    scheduleReplay();
    window.dispatchEvent(new Event('pointerdown'));
    await jest.advanceTimersByTimeAsync(6000);
    expect(replayIntegrationMock).toHaveBeenCalledTimes(1);
  } finally {
    jest.dontMock('../../sentry.shared');
    Reflect.deleteProperty(globalThis, 'window');
    jest.useRealTimers();
  }
});
