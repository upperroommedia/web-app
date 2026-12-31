import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import target from '../../../../packages/contracts/staging-search.json';
import { loadSearchConfigurations, validateSearchConfigurations } from './search-config';
const valid = () =>
  Object.fromEntries(
    target.instances
      .map((instance) => [
        instance.instanceId,
        {
          ...instance,
          fields: instance.fields.join(','),
          projectId: target.projectId,
          appId: target.appId,
          location: target.location,
          writeKey: `private-${instance.instanceId}`,
        },
      ])
      .map(([id, config]) => {
        const value = config as Record<string, unknown>;
        delete value.instanceId;
        return [id, value];
      })
  );
test('validates exact staging private instance map and rejects production app, extra/missing instances, loose fields and transforms', () => {
  expect(Object.keys(validateSearchConfigurations(valid(), target.projectId))).toHaveLength(5);
  for (const patch of [
    { appId: '8OYPRODUCTION' },
    { projectId: 'urm-app' },
    { fields: '' },
    { transformFunction: 'anything' },
    { writeKey: '' },
    { recordPolicy: 'all-fields' },
    { indexName: 'other' },
    { collectionPath: 'other' },
  ]) {
    const configs = valid();
    Object.assign(configs['sermons-index'], patch);
    expect(() => validateSearchConfigurations(configs, target.projectId)).toThrow();
  }
  const missing = valid();
  delete missing['users-index'];
  expect(() => validateSearchConfigurations(missing, target.projectId)).toThrow();
  expect(() => validateSearchConfigurations({ ...valid(), unknown: {} }, target.projectId)).toThrow();
});
const productionTarget = { projectId: 'urm-app', appId: '8OY07SOBO5' };
/** What the search kit deploys for production, plus a key. */
const production = () =>
  Object.fromEntries(
    ['users', 'speakers', 'sermons', 'images', 'lists'].map((name) => {
      const kit = '../../../../function-kits/firestore-algolia-search';
      const file = readFileSync(resolve(__dirname, kit, `config-${name}-index/.env.urm-app`), 'utf8');
      const env = Object.fromEntries(file.split('\n').map((line) => line.split(/=(.*)/s, 2)));
      return [
        `${name}-index`,
        {
          projectId: 'urm-app',
          appId: env.ALGOLIA_APP_ID,
          indexName: env.ALGOLIA_INDEX_NAME,
          collectionPath: env.COLLECTION_PATH,
          fields: env.FIELDS ?? '',
          altObjectId: env.ALT_OBJECT_ID ?? '',
          transformFunction: env.TRANSFORM_FUNCTION ?? '',
          location: 'us-central1',
          writeKey: `private-${name}`,
        },
      ];
    })
  );
test('production accepts what the search kit deploys, and refuses a swapped or redirected index', () => {
  expect(Object.keys(validateSearchConfigurations(production(), productionTarget.projectId))).toHaveLength(5);
  for (const patch of [
    { indexName: 'lists' },
    { collectionPath: 'lists' },
    { indexName: 'lists', collectionPath: 'lists' },
    { appId: target.appId },
    { altObjectId: 'slug' },
    { transformFunction: 'anything' },
    { recordPolicy: 'empty-private' },
  ]) {
    const configs = production();
    Object.assign(configs['sermons-index'], patch);
    expect(() => validateSearchConfigurations(configs, productionTarget.projectId)).toThrow('Production search');
  }
  const swapped = production();
  [swapped['sermons-index'], swapped['lists-index']] = [swapped['lists-index'], swapped['sermons-index']];
  expect(() => validateSearchConfigurations(swapped, productionTarget.projectId)).toThrow('Production search');
  const missing = production();
  delete missing['users-index'];
  expect(() => validateSearchConfigurations(missing, productionTarget.projectId)).toThrow('Production search');
  const extra = { ...production(), 'other-index': production()['users-index'] };
  expect(() => validateSearchConfigurations(extra, productionTarget.projectId)).toThrow('Production search');
});
test('only search role requires private file and generic Algolia variables never substitute for it', () => {
  expect(loadSearchConfigurations(target.projectId, ['urm-images'], {})).toEqual({});
  expect(() =>
    loadSearchConfigurations(target.projectId, ['urm-search'], {
      ALGOLIA_APP_ID: target.appId,
      ALGOLIA_API_KEY: 'unused',
    })
  ).toThrow('TEMPORAL_SEARCH_CONFIG_FILE');
});

test('private template stays aligned with canonical field and instance policy and contains no usable keys', () => {
  const example = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../ops/temporal/staging-search-instances.example.json'), 'utf8')
  );
  expect(() => validateSearchConfigurations(example, target.projectId)).toThrow();
  for (const [id, config] of Object.entries(example)) (config as { writeKey: string }).writeKey = `private-${id}`;
  expect(() => validateSearchConfigurations(example, target.projectId)).not.toThrow();
});

test('Cloud Run search accepts a role-scoped Secret Manager JSON value without a world-readable file', () => {
  const expected = valid();
  expect(
    loadSearchConfigurations(target.projectId, ['urm-search'], {
      TEMPORAL_WORKER_HOSTING: 'cloud-run',
      TEMPORAL_SEARCH_CONFIG_JSON: JSON.stringify(expected),
    })
  ).toEqual(expected);
});
test('JSON search configuration rejects ambiguous sources, other hosting and malformed private contents', () => {
  for (const env of [
    { TEMPORAL_SEARCH_CONFIG_JSON: JSON.stringify(valid()) },
    {
      TEMPORAL_WORKER_HOSTING: 'cloud-run',
      TEMPORAL_SEARCH_CONFIG_JSON: JSON.stringify(valid()),
      TEMPORAL_SEARCH_CONFIG_FILE: '/private/file',
    },
    { TEMPORAL_WORKER_HOSTING: 'cloud-run', TEMPORAL_SEARCH_CONFIG_JSON: '{private-value-never-log' },
  ]) {
    try {
      loadSearchConfigurations(target.projectId, ['urm-search'], env);
      throw new Error('Expected invalid configuration');
    } catch (error) {
      expect((error as Error).message).not.toContain('private-value-never-log');
      expect((error as Error).message).not.toBe('Expected invalid configuration');
    }
  }
});
