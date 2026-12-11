/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  // Each script test starts an isolate and a worker: seconds when the machine's cores are busy.
  testTimeout: 30000,
  // Worker threads and isolates of one spec file's tests at a time.
  maxWorkers: 1,
};
