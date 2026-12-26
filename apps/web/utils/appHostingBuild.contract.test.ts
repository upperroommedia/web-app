import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

type Variable = { variable: string; value?: string; availability?: string[] };
const config = (name: string) => parse(readFileSync(resolve(__dirname, '..', name), 'utf8'));

it.each(['staging', 'prod'])('installs Vite build dependencies for App Hosting in %s', (environment) => {
  const base = config('apphosting.yaml');
  const overrides = config(`apphosting.${environment}.yaml`);
  const variables: Variable[] = [...base.env, ...overrides.env];
  // The Node buildpack forces pnpm install --prod if NODE_ENV=production is
  // available during installation. That removes Vite and its client types.
  const nodeEnv = variables.filter(({ variable }) => variable === 'NODE_ENV');
  expect(nodeEnv).toEqual([{ variable: 'NODE_ENV', value: 'production', availability: ['RUNTIME'] }]);
  expect(overrides.runConfig?.minInstances ?? base.runConfig.minInstances).toBe(0);
});
