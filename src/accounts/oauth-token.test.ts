import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { _resetAccountsForTests, getAccount, authMethod, hasCredentials, oauthTokenEnvName } from "./pool.js";
import { buildCliEnv } from "../subprocess/manager.js";

const KEYS = ["ACCOUNTS", "CLAUDE_OAUTH_TOKEN_ALPHA", "CLAUDE_OAUTH_TOKEN_BETA", "CLAUDE_CODE_OAUTH_TOKEN"];

describe("long-lived OAuth token per account", () => {
  let tmp: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-token-"));
    fs.mkdirSync(path.join(tmp, "alpha"));
    fs.mkdirSync(path.join(tmp, "beta"));
    fs.writeFileSync(path.join(tmp, "beta", ".credentials.json"), "{}");
    process.env.ACCOUNTS = `alpha=${path.join(tmp, "alpha")},beta=${path.join(tmp, "beta")}`;
    delete process.env.CLAUDE_OAUTH_TOKEN_ALPHA;
    delete process.env.CLAUDE_OAUTH_TOKEN_BETA;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    _resetAccountsForTests();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetAccountsForTests();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("derives the env var name from the account name", () => {
    assert.equal(oauthTokenEnvName("jungherz"), "CLAUDE_OAUTH_TOKEN_JUNGHERZ");
    assert.equal(oauthTokenEnvName("team-a"), "CLAUDE_OAUTH_TOKEN_TEAM_A");
  });

  it("counts a token as credentials and prefers it over the login", () => {
    const alpha = getAccount("alpha")!;
    const beta = getAccount("beta")!;
    assert.equal(authMethod(alpha), "none");
    assert.equal(hasCredentials(alpha), false);
    assert.equal(authMethod(beta), "login");
    process.env.CLAUDE_OAUTH_TOKEN_ALPHA = "tok-a";
    process.env.CLAUDE_OAUTH_TOKEN_BETA = "tok-b";
    assert.equal(authMethod(alpha), "token");
    assert.equal(hasCredentials(alpha), true);
    assert.equal(authMethod(beta), "token");
  });

  it("hands each CLI only its own token, never the other ones", () => {
    process.env.CLAUDE_OAUTH_TOKEN_ALPHA = "tok-a";
    const env = buildCliEnv(path.join(tmp, "alpha"));
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "tok-a");
    assert.equal(env.CLAUDE_OAUTH_TOKEN_ALPHA, undefined);
    assert.equal(Object.keys(env).some((k) => k.startsWith("CLAUDE_OAUTH_TOKEN_")), false);
  });

  it("drops a global token for accounts without their own (no silent account mix-up)", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "global";
    process.env.CLAUDE_OAUTH_TOKEN_ALPHA = "tok-a";
    assert.equal(buildCliEnv(path.join(tmp, "beta")).CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(buildCliEnv(path.join(tmp, "alpha")).CLAUDE_CODE_OAUTH_TOKEN, "tok-a");
  });

  it("keeps the global token in single-account mode", () => {
    delete process.env.ACCOUNTS;
    _resetAccountsForTests();
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "global";
    assert.equal(buildCliEnv("/some/dir").CLAUDE_CODE_OAUTH_TOKEN, "global");
  });
});
