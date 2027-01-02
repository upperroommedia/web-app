const Sequencer = require('@jest/test-sequencer').default;

// Jest shards by file count. A few suites take minutes and most take about a second,
// so shares are made by seconds instead. Every suite lands in exactly one share, listed or not.
const SECONDS = {
  'listDestinationFinish.firestore.test.ts': 130,
  'membershipPublishRace.firestore.test.ts': 65,
  'admission.integration.test.ts': 32,
  'overflowChainEndToEnd.test.ts': 31,
  'listDestinationRecovery.firestore.test.ts': 20,
  'hetznerAcquisitionHttp.test.ts': 15,
  'service.emulator.test.ts': 15,
  'subsplashLockStore.test.ts': 14,
};
const seconds = ({ path }) => SECONDS[path.split('/').at(-1)] ?? 1.4;

module.exports = class extends Sequencer {
  shard(tests, { shardIndex, shardCount }) {
    const shares = Array.from({ length: shardCount }, () => ({ total: 0, tests: [] }));
    const ordered = [...tests].sort((a, b) => seconds(b) - seconds(a) || (a.path < b.path ? -1 : 1));
    for (const test of ordered) {
      const share = shares.reduce((least, next) => (next.total < least.total ? next : least));
      share.total += seconds(test);
      share.tests.push(test);
    }
    return shares[shardIndex - 1].tests;
  }
};
