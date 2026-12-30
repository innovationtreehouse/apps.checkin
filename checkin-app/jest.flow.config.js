/* eslint-disable @typescript-eslint/no-require-imports */
process.env.TZ = 'UTC';
const nextJest = require('next/jest');
const { junitReporters } = require('./jest.config');

const createJestConfig = nextJest({ dir: './' });

// Flow tests drive a RUNNING dev server over HTTP — no app imports, no DB, no
// mocks. They deliberately skip jest.setup.js, which polyfills fetch with
// cross-fetch (no getSetCookie) and mocks prisma/next-auth for in-process unit
// tests. Native Node fetch + a plain node environment is exactly what we want.
module.exports = createJestConfig({
    testEnvironment: 'node',
    setupFilesAfterEnv: [],
    reporters: ['default', ...junitReporters],
    testMatch: ['<rootDir>/flow-tests/**/*.flow.test.[jt]s'],
    testSequencer: '<rootDir>/flow-tests/sequencer.mjs',
    // A library subpath exports only an `import` condition, which jest's require cannot resolve.
    moduleNameMapper: {
        '^@/(.*)$': '<rootDir>/src/$1',
        '^@checkin/([a-z-]+)/nav$': '<rootDir>/../packages/$1/src/nav.ts',
        '^@checkin/utils/recordRetention$': '<rootDir>/../packages/utils/src/recordRetention.ts',
    },
    // The standalone build nests a package.json named "checkmein" under .next/,
    // which collides with the app's own in jest's haste map.
    modulePathIgnorePatterns: ['<rootDir>/.next/'],
    // The first request to each route waits for `next dev` to compile it, and any
    // test or hook can be the one that pays. A timed-out test's in-flight request
    // also races the cleanup in afterAll.
    testTimeout: 60_000,
});
