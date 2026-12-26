import { lazy, Suspense, type ComponentType } from 'react';

export default function deferred<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  { loading: Loading }: { loading?: ComponentType } = {}
) {
  const Component = lazy(load);
  return function Deferred(props: P) {
    return (
      <Suspense fallback={Loading ? <Loading /> : null}>
        <Component {...props} />
      </Suspense>
    );
  };
}
