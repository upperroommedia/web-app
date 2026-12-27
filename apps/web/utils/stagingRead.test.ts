import { stagingReadUrl } from './stagingRead';

const origin = 'https://staging.uploader.upperroommedia.org';
const project = 'urm-app-staging';

describe('shared staging reads', () => {
  it('routes only trusted staging origins and the six read operations', () => {
    for (const name of [
      'listusers',
      'getusersbyids',
      'listrolerequests',
      'listspeakerrequests',
      'listinvites',
      'getProviderSandboxStatus',
    ]) {
      expect(stagingReadUrl(name, project, origin, false)).toEqual(origin + '/api/reads/' + name);
    }
    for (const name of [
      'createinvite',
      'listusers/../setuserrole',
      'commandDurableJob',
      'submitDurableJob',
      'inspectProviderSandboxJob',
      '__proto__',
    ]) {
      expect(stagingReadUrl(name, project, origin, false)).toBeUndefined();
    }
  });
  it('leaves prod, local, demo and preview clients on their original endpoints', () => {
    expect(stagingReadUrl('listusers', 'urm-app', origin, false)).toBeUndefined();
    expect(stagingReadUrl('listusers', project, origin, true)).toBeUndefined();
    expect(stagingReadUrl('listusers', 'demo-temporal-ci', origin, false)).toBeUndefined();
    expect(stagingReadUrl('listusers', project, origin + '.invalid', false)).toBeUndefined();
    expect(stagingReadUrl('listusers', project, '', false)).toBeUndefined();
  });
});
