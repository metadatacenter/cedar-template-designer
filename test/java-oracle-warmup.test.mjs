import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  shouldWarmOracleClasspath,
  warmJavaOracleClasspath,
} from "../browser/run-playwright.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("shouldWarmOracleClasspath skips when preset, listing, or excluding payload conformance", () => {
  assert.equal(shouldWarmOracleClasspath([], {}, true), true);
  assert.equal(shouldWarmOracleClasspath(["--shard=1/4"], {}, true), true);
  assert.equal(
    shouldWarmOracleClasspath(["--project", "webkit", "tests/payload-conformance.spec.mjs"], {}, true),
    true,
  );
  assert.equal(
    shouldWarmOracleClasspath(["tests/surfaces.spec.mjs"], {}, true),
    false,
  );
  assert.equal(shouldWarmOracleClasspath(["--list"], {}, true), false);
  assert.equal(
    shouldWarmOracleClasspath([], { CEDAR_JAVA_ORACLE_CLASSPATH: "/tmp/cp.jar" }, true),
    false,
  );
  assert.equal(
    shouldWarmOracleClasspath([], { CEDAR_JAVA_ORACLE_CLASSPATH_FILE: "/tmp/cp" }, true),
    false,
  );
  assert.equal(shouldWarmOracleClasspath([], {}, false), false);
});

test("warmJavaOracleClasspath retries transient Maven errors and falls back to offline mode", async () => {
  const calls = [];
  const dir = "/tmp/fake-oracle-dir";
  let attempt = 0;
  const result = await warmJavaOracleClasspath({
    pomPath: "/tmp/pom.xml",
    env: {},
    directory: dir,
    execFn: async (cmd, args) => {
      calls.push([cmd, ...args]);
      attempt += 1;
      if (attempt <= 3) throw new Error(`transient nexus failure ${attempt}`);
      return { stdout: "", stderr: "" };
    },
    readFn: (file) => {
      assert.equal(file, join(dir, "classpath"));
      return "/a.jar:/b.jar\n";
    },
    sleepFn: async () => {},
  });

  assert.equal(calls.length, 4);
  assert.ok(!calls[0].includes("-o"));
  assert.ok(calls[3].includes("-o"));
  assert.deepEqual(result, {
    directory: dir,
    classpathFile: join(dir, "classpath"),
  });
});

test("payload-conformance beforeAll timeout accommodates Maven classpath resolution", () => {
  const spec = readFileSync(
    join(ROOT, "browser/tests/payload-conformance.spec.mjs"),
    "utf8",
  );
  const match = spec.match(/beforeAll\(async\(\)=>\{test\.setTimeout\((\d+)\)/);
  assert.ok(match, "expected explicit test.setTimeout in payload-conformance.spec.mjs beforeAll");
  assert.ok(Number(match[1]) >= 300000);
});
