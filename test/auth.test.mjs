import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
const module = await readFile(
  new URL("../app/scripts/handlers/KeycloakUserHandler.js", import.meta.url),
  "utf8",
);
// The handler imports the adapter stage-host copies from keycloak-js. Each test supplies a
// stand-in for that import, so the handler runs as a script with Keycloak already in scope.
const adapterImport = "import Keycloak from '/host/keycloak/keycloak.js';\n";
const source = module.replace(adapterImport, "");
function setup(window = {
  cedarAuthUrl: "https://auth.example/",
  location: { origin: "https://workspace.example" },
}) {
  const calls = { errors: [] };
  const keycloak = {
    init: async (options) => {
      calls.init = options;
      return true;
    },
    logout: async (options) => {
      calls.logout = options;
    },
    updateToken: async (seconds) => {
      calls.seconds = seconds;
      return true;
    },
    token: "test-token",
    tokenParsed: { sub: "test" },
  };
  const context = {
    console: { error: (...args) => calls.errors.push(args) },
    window,
    Keycloak: function (options) {
      if (!new.target) throw new TypeError("keycloak-js 26 is a class");
      calls.options = options;
      return keycloak;
    },
  };
  vm.runInNewContext(source, context);
  return { handler: new context.window.KeycloakUserHandler(), calls, keycloak };
}
test("the handler imports keycloak-js from where stage-host puts it", async () => {
  assert.ok(module.includes(adapterImport));
  const index = await readFile(new URL("../app/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(index, /scripts\/keycloak\/keycloak\.min\.js/);
  assert.match(index, /<script type="module" src="scripts\/handlers\/KeycloakUserHandler\.js"><\/script>/);
});
test("auth URL trims the slash and silent SSO stays on the host origin", async () => {
  const { handler, calls } = setup();
  let authenticated;
  await handler.initUserHandler(
    (value) => (authenticated = value),
    () => assert.fail(),
  );
  assert.equal(authenticated, true);
  assert.equal(calls.options.url, "https://auth.example");
  assert.equal(
    calls.init.silentCheckSsoRedirectUri,
    "https://workspace.example/silent-check-sso.html",
  );
  assert.equal(calls.init.pkceMethod, "S256");
});
test("without a configured address the sign-in host replaces the application's own", () => {
  const signIn = (address) => {
    const { protocol, hostname, port, origin } = new URL(address);
    const { calls } = setup({ location: { protocol, hostname, port, origin } });
    return calls.options.url;
  };
  assert.equal(signIn("https://cedar.metadatacenter.orgx"), "https://auth.metadatacenter.orgx");
  assert.equal(signIn("https://designer-next.metadatacenter.org"), "https://auth.metadatacenter.org");
  assert.equal(signIn("https://workspace.staging.metadatacenter.org"), "https://auth.staging.metadatacenter.org");
  assert.equal(signIn("http://localhost:4202"), "http://localhost:4202");
  assert.equal(signIn("http://127.0.0.1:4202"), "http://127.0.0.1:4202");
});
test("refresh failure reaches the host instead of silently continuing", async () => {
  const { handler, keycloak } = setup();
  keycloak.updateToken = async () => {
    throw new Error("expired");
  };
  let failed = false;
  await handler.refreshToken(
    30,
    () => assert.fail(),
    () => (failed = true),
  );
  assert.equal(failed, true);
});
test("initialization retains the original adapter failure in diagnostics and the callback", async () => {
  const { handler, keycloak, calls } = setup();
  const error = new Error("Timeout when waiting for 3rd party check iframe message.");
  keycloak.init = async () => { throw error; };
  let received;
  await handler.initUserHandler(() => assert.fail(), value => { received = value; });
  assert.equal(received, error);
  assert.deepEqual(calls.errors, [["CEDAR authentication initialization failed", error]]);
  assert.equal(JSON.stringify(calls.errors).includes(keycloak.token), false);
});
