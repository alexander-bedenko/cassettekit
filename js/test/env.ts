import { beforeEach } from "vitest";

// CI runners set CI=true, which makes cassettes replay-only by default.
// Tests choose their record mode themselves.
beforeEach(() => {
  delete process.env.CI;
  delete process.env.CASSETTEKIT_RECORD_MODE;
});
