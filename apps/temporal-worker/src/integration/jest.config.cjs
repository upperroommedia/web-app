const path = require('node:path');
// The timer suite waits five real minutes, so it gets its own run. Without a part, every suite runs.
const part = process.env.INTEGRATION_PART;
if (part && !['timer', 'rest'].includes(part)) throw new Error(`Unknown integration part: ${part}`);
const timer = 'manual-attention-version-upgrade.test.ts';
module.exports = {
  ...require('../../jest.config.cjs'),
  rootDir: path.resolve(__dirname, '../..'),
  testMatch: [`<rootDir>/src/integration/${part === 'timer' ? timer : '*.test.ts'}`],
  testPathIgnorePatterns: part === 'rest' ? [`/${timer.replaceAll('.', '\\.')}$`] : [],
  setupFiles: [path.resolve(__dirname, './setup.cjs')],
  moduleNameMapper: {
    '^@upperroom/shared/(.*)$': path.resolve(__dirname, '../../../../packages/shared/$1'),
    '^@upperroom/contracts/(.*)$': path.resolve(__dirname, '../../../../packages/contracts/$1'),
    '^@upperroom/orchestration/(.*)$': path.resolve(__dirname, '../../../../packages/orchestration/src/$1'),
  },
  testTimeout: 240000,
};
