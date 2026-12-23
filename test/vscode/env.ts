/** Env vars runTests.ts passes to the editor so the suite knows where things are. */
export const ENV = {
  serverRoot: 'SFTP_SAFE_TEST_SERVER_ROOT',
  workspace: 'SFTP_SAFE_TEST_WORKSPACE',
  userData: 'SFTP_SAFE_TEST_USER_DATA',
} as const;
