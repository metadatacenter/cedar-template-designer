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

function KeycloakUserHandler() {

  const keycloak = new Keycloak({
    "realm"   : "CEDAR",
    "url"     : getCedarAuthUrl(),
    "clientId": "cedar-angular-app"
  });

  this.doLogin = function () {
    keycloak.login();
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
    return keycloak.updateToken(minValidity).then(function (refreshed) {
      return successCallback(refreshed);
    }).catch(function () {
      return errorCallback();
    });
  };

  this.initUserHandler = function (successCallback, failureCallback) {
    return keycloak.init({
          onLoad: 'check-sso',
          silentCheckSsoRedirectUri: window.location.origin + '/silent-check-sso.html',
          // A browser application cannot keep a client secret. Proof Key for Code Exchange binds
          // the authorization code to this page, so a code seen anywhere else cannot be redeemed.
          pkceMethod: 'S256'
        }).then(function (authenticated) {
      return successCallback(authenticated);
    }).catch(function (error) {
      // Keep the adapter's error and stack available without logging tokens or auth state.
      console.error('CEDAR authentication initialization failed', error);
      return failureCallback(error);
    });
  };
}

window.KeycloakUserHandler = KeycloakUserHandler;
