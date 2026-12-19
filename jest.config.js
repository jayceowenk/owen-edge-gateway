/** @type {import('ts-jest').JestConfigWithTsJest} **/
export default {
  testEnvironment: 'node',
  transformIgnorePatterns: ['node_modules[\\\\/](?!jose[\\\\/])'],
  transform: {
    '^.+\\.js$': '<rootDir>/tests/unit/esm.cjs',
    '^.+\\.tsx?$': ['ts-jest', {}],
  },
  testTimeout: 30000,
};
