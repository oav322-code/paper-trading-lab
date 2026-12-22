import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDotEnv } from "../src/config/env.js";

test("loadDotEnv parses values, strips inline comments, and never overrides real env", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "env-")), ".env");
  fs.writeFileSync(
    file,
    [
      "# full-line comment",
      "TEST_ENV_PLAIN=hello",
      "TEST_ENV_COMMENTED=0.01              # inline comment",
      'TEST_ENV_QUOTED="keep # this"',
      "TEST_ENV_EXISTING=from-file",
      "",
    ].join("\n")
  );
  process.env.TEST_ENV_EXISTING = "from-real-env";

  loadDotEnv(file);
  assert.equal(process.env.TEST_ENV_PLAIN, "hello");
  assert.equal(process.env.TEST_ENV_COMMENTED, "0.01");
  assert.equal(process.env.TEST_ENV_QUOTED, "keep # this");
  assert.equal(process.env.TEST_ENV_EXISTING, "from-real-env");

  delete process.env.TEST_ENV_PLAIN;
  delete process.env.TEST_ENV_COMMENTED;
  delete process.env.TEST_ENV_QUOTED;
  delete process.env.TEST_ENV_EXISTING;
});
