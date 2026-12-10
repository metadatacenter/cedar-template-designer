import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BROWSER_DIR = dirname(fileURLToPath(import.meta.url));
const ORACLE_POM_PATH = resolve(
  BROWSER_DIR,
  "../node_modules/cedar-model-typescript-library/conformance/pom.xml",
);
const PLAYWRIGHT_BIN = resolve(
  BROWSER_DIR,
  "node_modules/.bin",
  process.platform === "win32" ? "playwright.cmd" : "playwright",
);

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export function shouldWarmOracleClasspath(
  args = [],
  env = process.env,
  pomExists = existsSync(ORACLE_POM_PATH),
) {
  if (!pomExists) return false;
  if (env.CEDAR_JAVA_ORACLE_CLASSPATH?.trim()) return false;
  if (env.CEDAR_JAVA_ORACLE_CLASSPATH_FILE?.trim()) return false;
  if (args.includes("--list")) return false;
  const specArgs = args.filter(
    (arg) => !arg.startsWith("-") && /\.spec\.[cm]?[jt]s$/i.test(arg),
  );
  if (specArgs.length > 0 && !specArgs.some((arg) => arg.includes("payload-conformance"))) {
    return false;
  }
  return true;
}

export async function warmJavaOracleClasspath({
  pomPath = ORACLE_POM_PATH,
  env = process.env,
  directory = mkdtempSync(join(tmpdir(), "cedar-oracle-warmup-")),
  execFn = execFileAsync,
  readFn = (path) => readFileSync(path, "utf8"),
  sleepFn = sleep,
} = {}) {
  const classpathFile = join(directory, "classpath");
  const baseArgs = [
    "-q",
    "-f",
    pomPath,
    "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath",
    `-Dmdep.outputFile=${classpathFile}`,
  ];
  const connectTimeout = env.CEDAR_JAVA_ORACLE_CONNECT_TIMEOUT_MS || "15000";
  const requestTimeout = env.CEDAR_JAVA_ORACLE_REQUEST_TIMEOUT_MS || "60000";
  const onlineArgs = [
    `-Daether.connector.connectTimeout=${connectTimeout}`,
    `-Daether.connector.requestTimeout=${requestTimeout}`,
    ...baseArgs,
  ];
  const retryDelaysMs = [2000, 5000];
  let lastError;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      await execFn("mvn", onlineArgs, {
        env,
        timeout: 300000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const classpath = readFn(classpathFile).trim();
      if (classpath) return { directory, classpathFile };
      lastError = new Error("Maven resolved an empty Java oracle classpath");
    } catch (error) {
      lastError = error;
    }
    if (attempt < retryDelaysMs.length) {
      await sleepFn(retryDelaysMs[attempt]);
    }
  }
  try {
    await execFn("mvn", ["-o", ...baseArgs], {
      env,
      timeout: 300000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const classpath = readFn(classpathFile).trim();
    if (classpath) return { directory, classpathFile };
  } catch (offlineError) {
    lastError = offlineError;
  }
  throw lastError;
}

async function main() {
  const args = process.argv.slice(2);
  let warmupDir = null;
  const childEnv = { ...process.env };
  if (shouldWarmOracleClasspath(args, childEnv)) {
    try {
      const warmed = await warmJavaOracleClasspath({ env: childEnv });
      warmupDir = warmed.directory;
      childEnv.CEDAR_JAVA_ORACLE_CLASSPATH_FILE = warmed.classpathFile;
    } catch (error) {
      // Leave oracle resolution to createJavaOracle inside the test suite if warmup fails.
      console.warn(
        `Java oracle classpath pre-warm failed (${error?.message || error}); falling back to in-test resolution.`,
      );
    }
  }
  try {
    const result = spawnSync(PLAYWRIGHT_BIN, ["test", ...args], {
      cwd: BROWSER_DIR,
      env: childEnv,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (warmupDir) rmSync(warmupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
