import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { Link as RouterLink, useInRouterContext } from 'react-router';

// MUI's polymorphic controls and browser links both use href.
const Link = forwardRef<HTMLAnchorElement, ComponentPropsWithoutRef<'a'>>(function Link({ href, ...props }, ref) {
  const inRouter = useInRouterContext();
  if (inRouter && href?.startsWith('/') && !href.startsWith('//')) {
    return <RouterLink ref={ref} to={href} {...props} />;
  }
  return <a ref={ref} href={href} {...props} />;
});
export default Link;
