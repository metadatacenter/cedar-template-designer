// The Keycloak adapter is keycloak-js from npm, which stage-host copies beside host.mjs.
import Keycloak from '/host/keycloak/keycloak.js';

function getCedarAuthUrl() {
  var configuredUrl = window.cedarAuthUrl;
  if (configuredUrl) {
    return configuredUrl.replace(/\/$/, '');
  }
  // Each CEDAR application has a host of its own beside the sign-in host, such as
  // workspace.metadatacenter.org beside auth.metadatacenter.org.
  var location = window.location;
  var labels = location.hostname.split('.');
  if (labels.length < 3 || /^[0-9.]+$/.test(location.hostname)) {
    return location.origin;
  }
  labels[0] = 'auth';
  return location.protocol + '//' + labels.join('.') + (location.port ? ':' + location.port : '');
}

/**
 * Where the browser lets the sign-in host store nothing from a hidden frame, the adapter looks for the
 * present sign-in by sending the whole page there and back. As an ordinary move that trip is a step in the
 * browser's history, and Back returns to a page that sends itself away again. Replacing the page adds no step.
 */
function withoutHistoryStep(keycloak) {
  const login = keycloak.login;
  keycloak.login = function (options) {
    if (!options || options.prompt !== 'none') {
      return login.call(keycloak, options);
    }
    return keycloak.createLoginUrl(options).then(function (url) {
      window.location.replace(url);
      // The page is leaving, so nothing that waits for the sign-in goes on.
      return new Promise(function () {});
    });
  };
  return keycloak;
}

function KeycloakUserHandler() {

  function connect() {
    return withoutHistoryStep(new Keycloak({
      "realm"   : "CEDAR",
      "url"     : getCedarAuthUrl(),
      "clientId": "cedar-angular-app"
    }));
  }

  let keycloak = connect();
  // Whose work this page holds. The adapter forgets it when the session ends.
  let account = null;
  let restoring = null;

  const silently = {
    onLoad: 'check-sso',
    silentCheckSsoRedirectUri: window.location.origin + '/silent-check-sso.html',
    // A browser application cannot keep a client secret. Proof Key for Code Exchange binds
    // the authorization code to this page, so a code seen anywhere else cannot be redeemed.
    pkceMethod: 'S256'
  };

  function named(token) {
    return token.preferred_username || token.email || token.sub;
  }

  this.doLogin = function () {
    keycloak.login();
  };

  /**
   * Show the sign-in page in another window, which ends at signed-in.html. That page tells this one
   * that the person has finished. This page never leaves its address, so it keeps its unsaved work.
   */
  this.signInWith = function (target) {
    return keycloak.createLoginUrl({
      redirectUri: window.location.origin + '/signed-in.html',
      loginHint: account ? account.name : undefined
    }).then(function (url) {
      target.location.href = url;
    });
  };

  /**
   * Take up the browser's present sign-in without leaving the page. Answers 'restored', 'signed-out', or
   * 'other-account' with both names when someone else has signed in. Another account never takes over
   * this page, because the work on it was not theirs.
   */
  this.restoreSession = function () {
    if (!restoring) {
      // An adapter can be initialized once, so each attempt has one of its own. The fallback would send
      // the whole page to the sign-in host, so it stays off.
      const fresh = connect();
      restoring = fresh.init(Object.assign({}, silently, { silentCheckSsoFallback: false })).then(function (authenticated) {
        if (!authenticated) {
          return { status: 'signed-out' };
        }
        if (account && fresh.tokenParsed.sub !== account.sub) {
          return { status: 'other-account', user: account.name, other: named(fresh.tokenParsed) };
        }
        keycloak = fresh;
        return { status: 'restored' };
      }).catch(function () {
        return { status: 'signed-out' };
      }).finally(function () {
        restoring = null;
      });
    }
    return restoring;
  };

  this.doLogout = function (options) {
    keycloak.logout(options);
  };

  this.getToken = function () {
    return keycloak.token;
  };

  this.getRefreshToken = function () {
    return keycloak.refreshToken;
  };

  this.getParsedToken = function () {
    return keycloak.tokenParsed;
  };

  this.getTokenValiditySeconds = function() {
    return Math.round(keycloak.tokenParsed.exp + keycloak.timeSkew - new Date().getTime() / 1000);
  };

  this.refreshToken = function (minValidity, successCallback, errorCallback) {
    return keycloak.updateToken(minValidity).catch(function () {
      // The person may have signed in again in another tab since this page's session ended.
      return this.restoreSession().then(function (session) {
        if (session.status !== 'restored') {
          throw new Error(session.status);
        }
        return true;
      });
    }.bind(this)).then(successCallback, function () {
      return errorCallback();
    });
  };

  this.initUserHandler = function (successCallback, failureCallback) {
    return keycloak.init(silently).then(function (authenticated) {
      if (authenticated && keycloak.tokenParsed) {
        account = { sub: keycloak.tokenParsed.sub, name: named(keycloak.tokenParsed) };
      }
      return successCallback(authenticated);
    }).catch(function (error) {
      // Keep the adapter's error and stack available without logging tokens or auth state.
      console.error('CEDAR authentication initialization failed', error);
      return failureCallback(error);
    });
  };
}

window.KeycloakUserHandler = KeycloakUserHandler;
