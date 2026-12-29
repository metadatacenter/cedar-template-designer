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
}, adapt = () => {}) {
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
  adapt(keycloak);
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
test("looking for the present sign-in replaces the page, and signing in leaves it", async () => {
  const went = [];
  const window = {
    cedarAuthUrl: "https://auth.example/",
    location: { origin: "https://app.example", replace: (url) => went.push(["replace", url]) },
  };
  // keycloak-js sends the page away through its own login, whether it only looks or a person signs in.
  const { handler, keycloak } = setup(window, (adapter) => {
    adapter.login = function (options) { went.push(["leave", options, this === adapter]); };
    adapter.createLoginUrl = async ({ prompt }) => `https://auth.example/sign-in?prompt=${prompt}`;
  });
  keycloak.login({ prompt: "none" });
  await new Promise((done) => setTimeout(done));
  handler.doLogin();
  assert.deepEqual(went, [
    ["replace", "https://auth.example/sign-in?prompt=none"],
    ["leave", undefined, true],
  ]);
});
test("refresh failure reaches the host instead of silently continuing", async () => {
  const { handler, keycloak } = setup();
  keycloak.updateToken = async () => {
    throw new Error("expired");
  };
  keycloak.init = async () => false;
  let failed = false;
  await handler.refreshToken(
    30,
    () => assert.fail(),
    () => (failed = true),
  );
  assert.equal(failed, true);
});
/** A handler whose page signed in as `first`, and whose next silent check finds `next`. */
async function signedIn(first, next) {
  const adapters = [];
  const window = { cedarAuthUrl: "https://auth.example/", location: { origin: "https://designer.example" } };
  const context = {
    console, window,
    Keycloak: class {
      constructor() { adapters.push(this); this.session = adapters.length === 1 ? first : next; }
      async init(options) {
        this.options = options;
        if (this.session instanceof Error) throw this.session;
        if (!this.session) return false;
        this.token = `token-${this.session.sub}-${adapters.length}`;
        this.tokenParsed = this.session;
        return true;
      }
      async updateToken() { throw new Error("The session has ended"); }
      async createLoginUrl(options) { this.login = options; return "https://auth.example/sign-in"; }
    },
  };
  vm.runInNewContext(source, context);
  const handler = new context.window.KeycloakUserHandler();
  await handler.initUserHandler(() => {}, () => assert.fail());
  return { handler, adapters };
}
const ANA = { sub: "ana", preferred_username: "ana@example.org" };
test("a page whose session ended takes up the browser's new sign-in without leaving", async () => {
  const { handler, adapters } = await signedIn(ANA, ANA);
  let refreshed = false;
  await handler.refreshToken(30, () => (refreshed = true), () => assert.fail());
  assert.equal(refreshed, true);
  assert.equal(handler.getToken(), "token-ana-2");
  assert.equal(adapters[1].options.onLoad, "check-sso");
  // The adapter's fallback for a browser without third-party cookies would navigate this page away.
  assert.equal(adapters[1].options.silentCheckSsoFallback, false);
  assert.equal(adapters[0].options.silentCheckSsoFallback, undefined);
});
test("another account never takes over a page that holds someone's work", async () => {
  const { handler } = await signedIn(ANA, { sub: "ben", preferred_username: "ben@example.org" });
  const session = await handler.restoreSession();
  assert.deepEqual({ ...session }, { status: "other-account", user: "ana@example.org", other: "ben@example.org" });
  assert.equal(handler.getToken(), "token-ana-1");
  let failed = false;
  await handler.refreshToken(30, () => assert.fail(), () => (failed = true));
  assert.equal(failed, true);
});
test("a silent check that fails or finds nobody leaves the page signed out", async () => {
  for (const next of [null, new Error("Timeout when waiting for the frame")]) {
    const { handler } = await signedIn(ANA, next);
    assert.equal((await handler.restoreSession()).status, "signed-out");
  }
});
test("checks asked for together share one silent check", async () => {
  const { handler, adapters } = await signedIn(ANA, ANA);
  await Promise.all([handler.restoreSession(), handler.restoreSession()]);
  assert.equal(adapters.length, 2);
});
test("a sign-in window goes to the sign-in page and comes back to a page of this host", async () => {
  const { handler, adapters } = await signedIn(ANA, ANA);
  const target = { location: {} };
  await handler.signInWith(target);
  assert.equal(target.location.href, "https://auth.example/sign-in");
  assert.deepEqual({ ...adapters[0].login }, { redirectUri: "https://designer.example/signed-in.html", loginHint: "ana@example.org" });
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
