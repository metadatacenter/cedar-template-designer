import { JsonSourcePolicy, TextPolicy } from './json-policy.mjs';
import {iconSvg} from '../components/icons.js';
document.getElementById('back-icon').innerHTML = iconSvg('back');
// Workspace heads its Create Draft dialog with this icon, and this dialog also ends in a new draft.
document.getElementById('version-icon').innerHTML = iconSvg('new-record');
const version = encodeURIComponent(window.cedarCacheControl || 'local');
// The production host is bundled; these imports share one translation/state instance.
import { resourceSelector, resourcePathId, useDeploymentApi, mintIdentity, routeFor, nextDraftVersion, workspaceReturn, canEdit, canCreateDraft, parentFolderId, canCreate, createBackend, BackendError, ownerOnlyRefusal, openingMessage, saveMessage, childSource, valueConstraintSource, valueConstraintDesignerConfig, saveArtifact, DesignerCoordinator, waitForDesigner } from './host-core.mjs';
import { DesignerPreferenceStore, preferenceScope } from './host-preferences.mjs';
import { reusableSource, ReusableJournal } from './reusable-artifacts.mjs';
import { t, counted, detectLanguage, setLanguage, localizeDocument } from './i18n.mjs';
const language = setLanguage(detectLanguage(navigator.languages));
localizeDocument(document);
const ui = Object.fromEntries(['back', 'save', 'create-version', 'save-help', 'title', 'state', 'message', 'editor', 'version-dialog', 'version-message', 'version-explanation', 'confirm-dialog', 'confirm-title', 'confirm-message', 'confirm-ok', 'reload', 'check-save', 'recheck-access', 'server-issues', 'server-issues-title', 'server-issues-list', 'sign-in-again'].map(id => [id, document.getElementById(id)]));
// Payloads are checked with the meta-schema validator the designer carries, chosen once it is connected.
let validateArtifact;
const validatePayload = artifact => validateArtifact(artifact);
const state = new DesignerCoordinator(validatePayload);
let designer, titleKind = 'template', baseTitle, leaving = false, discarded = false, returnUrl, requestedReturnTo, route, saved = false, folderId, request, config, auth;
// The stored artifact is one the designer cannot read, so reloading it cannot help.
let unreadable = false, openingAccessRefused = false, forwardedFindings;
// Whether the current user may start a new draft version directly from a published value constraint.
let canCreateNewVersion = false;
// Why a clean opening cannot be edited: 'published', 'access' to the artifact or 'folder' access to
// create in. It decides what the page says, and whether an access check could change anything.
let readOnlyReason = null;
const READ_ONLY_MESSAGES = {published: 'Message.ReadOnlyPublished', access: 'Message.ReadOnly', folder: 'Message.ReadOnlyFolder'};
// The recovery read that settles an unconfirmed save was refused for the session.
let checkSignedOut = false;
// The save shortcut said why nothing was saved, which stops being true once Save is allowed.
let refusedShortcut = false;
function message(text, error = false) { refusedShortcut = false; ui.message.textContent = text; ui.message.dataset.tone = error ? 'error' : 'info'; }
/** The element with the keyboard, followed into the designer's own tree. */
function focused() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element === document.body ? null : element;
}
/** Whether a control has the keyboard and can use it. Firefox leaves the keyboard on a button that was hidden or disabled. */
function keyboardPlaced() {
  const element = focused();
  return Boolean(element && !element.disabled && element.getClientRects().length);
}
/**
 * Return the keyboard to where it was before a save made the designer inert and disabled Save. When that
 * place is gone, Save takes it, or the first action that can lift a refusal.
 */
function restoreFocus(held) {
  if (!held || keyboardPlaced()) return;
  for (const element of [held, ui.save, ui['check-save'], ui['recheck-access'], ui['sign-in-again']]) {
    if (!element.isConnected || element.disabled || element.hidden) continue;
    element.focus({ preventScroll: true });
    if (keyboardPlaced()) return;
  }
}
/** Say why a clean opening is read only. Call after update(). */
function showReadOnlyNotice() {
  if (readOnlyReason === 'published' && route?.kind === 'value-constraint') {
    message(t(canCreateNewVersion ? 'Message.ReadOnlyPublishedCanVersion' : 'Message.ReadOnlyPublishedValueConstraint'));
    return;
  }
  message(t(READ_ONLY_MESSAGES[readOnlyReason]));
}
function dirty(validation) { return !leaving && state.dirty(designer, validation); }
/** Show `key`'s text in `element`, and keep it there when the language changes. */
function localize(element, key) { element.dataset.i18n = key; element.textContent = t(key); }
// A published artifact stays read only whatever access the person has, so neither checking access
// again nor signing in again is offered for one.
function canRecheckOpeningAccess() {
  return !dirty() && ((state.loadFailed && openingAccessRefused) ||
    (state.ready && !state.writable && !state.reloadRequired && readOnlyReason !== 'published'));
}
// A long list of server findings scrolls within its notice. While it scrolls it is a tab stop named by its
// count, so a keyboard can scroll it. A list that fits adds no stop. Its findings, opening the notice and
// the window's size each decide whether it scrolls.
function syncFindingsScroll() {
  const list = ui['server-issues-list'];
  if (!ui['server-issues'].hidden && ui['server-issues'].open && list.scrollHeight > list.clientHeight) {
    list.setAttribute('tabindex', '0');
    list.setAttribute('aria-labelledby', 'server-issues-title');
  } else {
    list.removeAttribute('tabindex');
    list.removeAttribute('aria-labelledby');
  }
}
ui['server-issues'].addEventListener('toggle', syncFindingsScroll);
window.addEventListener('resize', syncFindingsScroll);
if (typeof ResizeObserver === 'function') new ResizeObserver(syncFindingsScroll).observe(ui['server-issues-list']);
function update() {
  const validation = designer?.validationReport;
  const report = state.report(designer, validation);
  const isDirty = dirty(validation);
  const findingsKey = JSON.stringify(report.server);
  if (designer && typeof designer.revealValidationFinding === 'function' && findingsKey !== forwardedFindings) {
    forwardedFindings = findingsKey;
    designer.validationFindings = report.server.map(({location, message, severity}) => ({location: location || '', message, severity}));
  }
  ui.back.disabled = !returnUrl || state.saving;
  ui.save.disabled = !report.canSave;
  if (refusedShortcut && report.canSave) message('');
  if (ui['create-version']) {
    ui['create-version'].hidden = !(canCreateNewVersion && state.ready && !state.loadFailed);
    ui['create-version'].disabled = state.saving || state.checking;
  }
  ui.reload.hidden = !(state.loadFailed || state.reloadRequired) || state.uncertainCreation || unreadable || canRecheckOpeningAccess();
  ui.reload.disabled = state.saving || state.checking;
  // Reloading drops what the designer holds, so while it holds changes the button says it discards them.
  localize(ui.reload, isDirty ? 'Header.DiscardAndReopen' : 'Header.Reload');
  ui['check-save'].hidden = !state.canCheckSave;
  ui['check-save'].disabled = state.saving || state.checking;
  ui['recheck-access'].hidden = !(state.canRecheckAccess || canRecheckOpeningAccess());
  ui['sign-in-again'].hidden = !(openingAccessRefused || canRecheckOpeningAccess() || state.canRecheckAccess ||
    (state.reloadRequired && !route?.id && !state.uncertainCreation) || (checkSignedOut && (state.uncertainCreation || state.canCheckSave)));
  if (baseTitle) {
    const current = readCurrentArtifact();
    const rawName = current?.['schema:name'] ?? state.stored?.['schema:name'];
    const artifactName = typeof rawName === 'string' ? rawName.trim() : '';
    document.title = artifactName ? `${artifactName} – ${baseTitle}` : baseTitle;
  }
  ui['sign-in-again'].disabled = state.saving || state.checking;
  ui['recheck-access'].disabled = state.saving || state.checking;
  ui['server-issues'].hidden = !report.server.length;
  ui['server-issues-title'].textContent = counted('Message.ServerFindings', report.server.length);
  const designerIssues = report.server.length ? (designer?.validationReport?.issues ?? []) : [];
  const includedInSummary = report.server.length && report.server.every(issue => designerIssues.some(finding =>
    finding.source === 'host' && finding.shown && finding.location === (issue.location || '') &&
    finding.message === issue.message && finding.severity === issue.severity));
  if (includedInSummary) ui['server-issues-title'].textContent += ' ' + t('Message.ServerFindingsIncluded');
  ui['server-issues-list'].replaceChildren();
  for (const issue of report.server) {
    const row = document.createElement('li');
    const text = `${issue.location || '/'}: ${issue.message}`;
    const mapped = designerIssues.some(finding => finding.source === 'host' && finding.location === (issue.location || '') && !finding.unmapped);
    if (mapped && typeof designer.revealValidationFinding === 'function') {
      const link = document.createElement('button');
      link.type = 'button'; link.className = 'finding-link'; link.textContent = text;
      link.addEventListener('click', () => designer.revealValidationFinding(issue.location || ''));
      row.append(link);
    } else row.textContent = text;
    ui['server-issues-list'].append(row);
  }
  syncFindingsScroll();
  // While the designer lists errors, Save says why it is refused. An error it holds back, such as a name nobody has touched, is not yet one to point at.
  const blocked = state.writable && !state.saving && Boolean(report.issues.some(issue => issue.shown && issue.severity !== 'warning'));
  ui['save-help'].dataset.blocked = String(blocked);
  if (blocked) ui.save.setAttribute('aria-describedby', 'save-tooltip');
  else ui.save.removeAttribute('aria-describedby');
  ui.state.dataset.saveState = String(!state.saving && state.writable);
  ui.state.dataset.dirty = String(!state.saving && state.writable && isDirty);
  // Until it is edited, an artifact is unmodified, whether read from the server or new; only a save made here is reported as saved.
  // Recheck access can lift a block on saving without a reload, so while it is offered the status does not ask for one.
  ui.state.textContent = t(state.loadFailed ? 'State.LoadFailed' : !state.ready ? 'Page.Loading' : state.canCheckSave ? 'State.SaveUnconfirmed' :
    state.canRecheckAccess ? 'State.SavingBlocked' : state.reloadRequired ? 'State.ReloadRequired' : state.saving ? 'State.Saving' : !state.writable ? 'State.ReadOnly' : isDirty ? 'State.Modified' : saved ? 'State.Saved' : 'State.Unmodified');
  if (designer) {
    designer.readOnly = !state.writable;
    designer.inert = !state.ready || state.loadFailed || state.saving;
  }
}
window.addEventListener('pagehide', () => { request?.dispose(); state.dispose(); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
window.addEventListener('beforeunload', event => {
  if (!leaving && (dirty() || state.saving)) { event.preventDefault(); event.returnValue = ''; }
  else request?.dispose();
});
function leave() {
  leaving = true;
  location.assign(returnUrl);
}
function folderUrl() { return `${config.resourceRestAPI}/folders/${encodeURIComponent(resourcePathId(folderId))}`; }
function artifactUrl() { return `${config.resourceRestAPI}/${route.collection}/${encodeURIComponent(resourcePathId(route.id))}`; }
/**
 * Open what a save stored in place of the document it submitted, as reopening the page would. A save
 * that creates an artifact or a new draft gets its identity and lifecycle metadata from the server, and
 * the next save must update that artifact rather than resubmit the draft. When the stored artifact
 * cannot be adopted, nothing changes and the answer is false.
 */
async function reopen(attempt) {
  let loaded;
  try { loaded = await request(artifactUrl()); } catch { return false; }
  const id = loaded?.data?.['@id'];
  if (!attempt.current() || typeof id !== 'string' || resourcePathId(id) !== resourcePathId(route.id) || !state.matches(attempt, designer)) return false;
  let projection;
  let superseded;
  try { designer.loadArtifact(loaded.data, { preserveView: true }); projection = designer.currentArtifact; superseded = designer.validationReport?.superseded; } catch { return false; }
  state.loaded({ artifact: loaded.data, projection, superseded, etag: loaded.etag, writable: state.writable });
  state.reloadRequired = !loaded.etag;
  return true;
}
function confirmAction(titleKey, messageKey, confirmKey) {
  const dialog = ui['confirm-dialog'];
  if (!dialog || dialog.open) return Promise.resolve(false);
  ui['confirm-title'].textContent = t(titleKey);
  ui['confirm-message'].textContent = t(messageKey);
  ui['confirm-ok'].textContent = t(confirmKey);
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}
ui.back.addEventListener('click', async () => {
  if (!returnUrl || state.saving) return;
  if (dirty() && !(await confirmAction('Confirm.DiscardTitle', 'Message.ConfirmDiscard', 'Confirm.Discard'))) return;
  if (!returnUrl || state.saving) return;
  leave();
});
ui.reload.addEventListener('click', async () => {
  if (state.saving || state.checking || state.uncertainCreation) return;
  if (!state.loadFailed && dirty() && !(await confirmAction('Confirm.ReloadTitle', 'Message.ConfirmReload', 'Confirm.Reload'))) return;
  if (state.saving || state.checking || state.uncertainCreation) return;
  leaving = true; location.reload();
});
/** Read a resource, answering null when the server reports that it does not exist. */
async function readIfPresent(url) {
  try { return await request(url); } catch (error) { if (error?.status === 404) return null; throw error; }
}
/**
 * Settle a create or new version whose answer was lost by reading the identity it was sent under, and
 * for an absent new version the template it was drawn from. Committed opens what was stored at its edit
 * address and keeps later edits as unsaved changes. A create refused as occupied, or whose identity holds
 * what an earlier attempt sent, moves to that address too, keeping the designer's content, and needs a
 * reload before another save. Absent permits Save again under the same identity; anything else leaves
 * Save blocked, and the check may be repeated.
 */
async function settleCreation(check, creation) {
  const url = `${config.resourceRestAPI}/${route.collection}/${encodeURIComponent(resourcePathId(creation.id))}`;
  const created = await readIfPresent(url);
  let source, writable = state.writable;
  if (created) writable = canEdit((await request(`${url}/report`)).data, created.data);
  else if (creation.operation === 'version') {
    const [latest, report] = await Promise.all([request(artifactUrl()), request(`${artifactUrl()}/report`)]);
    source = latest; writable = canEdit(report.data, latest.data);
  }
  if (!check.current()) return;
  const result = state.settleCreation(check, { created, source, writable });
  if (result === 'committed' || result === 'adopted') {
    saved = true;
    route.id = created.data['@id'];
    const address = new URL(location.href);
    address.pathname = `/${route.kind}s/edit/${encodeURIComponent(resourcePathId(route.id))}`;
    window.history.replaceState(null, '', address.href);
    // Without later edits the designer opens what was stored, as a confirmed save does. What an earlier
    // attempt stored is never loaded over the designer's content, which may hold more than it.
    if (result === 'committed' && !state.dirty(designer)) {
      try {
        designer.loadArtifact(created.data, { preserveView: true });
        state.loaded({ artifact: created.data, projection: designer.currentArtifact,
          superseded: designer.validationReport?.superseded, etag: created.etag, writable: true });
        state.reloadRequired = !created.etag;
      } catch { /* The submitted projection stays the baseline the designer is compared with. */ }
    }
  }
  if (result === 'obsolete') return;
  if (result === 'adopted') { message(t('Message.SavedNewIdentity'), true); return; }
  const key = result === 'committed' ? (state.reloadRequired ? 'Error.NoValidator' : 'Message.SaveConfirmed') :
    result === 'absent' ? 'Message.ChangesKept' : result === 'readonly' ? 'Error.RecoveryReadOnly' : 'Error.RecoveryUnresolved';
  message(t(key), key.startsWith('Error.'));
}
async function checkRecovery() {
  // A clean read-only opening has no local work to reconcile; fetch content and access together again.
  if (canRecheckOpeningAccess() && !state.saving && !state.checking) { location.reload(); return; }
  const access = state.canRecheckAccess;
  const creation = state.creation;
  const check = state.beginCheck();
  if (!check) return;
  checkSignedOut = false;
  update(); message(t(access ? 'Message.CheckingAccess' : 'Message.CheckingSave'));
  try {
    if (creation) { await settleCreation(check, creation); return; }
    if (!route.id) {
      const {data: folder} = await request(folderUrl());
      const result = state.creationChecked(check, canCreate(folder));
      if (result === 'obsolete') return;
      const refused = result === 'readonly';
      message(t(refused ? 'Message.ReadOnlyFolder' : 'Message.AccessRestoredNew'), refused);
      return;
    }
    const url = artifactUrl();
    const [latest, report] = await Promise.all([request(url), request(`${url}/report`)]);
    if (!check.current()) return;
    const result = state.checked(check, latest, canEdit(report.data, latest.data));
    if (result === 'saved') saved = true;
    const recovered = result === 'saved' || result === 'unchanged';
    message(t(result === 'saved' ? 'Message.SaveConfirmed' : result === 'unchanged' ? (access ? 'Message.AccessRestored' : 'Message.SaveUnchanged') :
      result === 'readonly' ? 'Error.RecoveryReadOnly' : 'Error.RecoveryUnresolved'), !recovered);
  } catch (error) {
    if (!check.current()) return;
    checkSignedOut = error?.status === 401;
    message(t(checkSignedOut ? 'Error.SessionExpired' : access ? 'Error.AccessUnavailable' : 'Error.RecoveryUnavailable'), true);
  } finally { state.finishCheck(check); update(); }
}
// The check disables or hides the button that asked for it, so the keyboard goes on to what can be done next.
for (const id of ['check-save', 'recheck-access'])
  ui[id].addEventListener('click', async () => { await checkRecovery(); restoreFocus(ui.save); });
// Stops waiting for the sign-in window that is open now.
let endSignInWait = null;
/**
 * Sign in without losing unsaved work. The sign-in page opens in a window of its own, and this page takes
 * up the new session and checks access as Recheck access does. With nothing to lose, the page itself goes
 * to the sign-in page and comes back.
 */
async function signInAgain() {
  if (!auth || state.saving || state.checking) return;
  if (!dirty()) { auth.doLogin(); return; }
  // Browsers allow a window only while they handle the click, so it opens before its address is known.
  const target = window.open('', 'cedar-designer-sign-in', 'popup,width=520,height=720');
  if (!target) {
    if (await confirmAction('SignIn.BlockedTitle', 'SignIn.Blocked', 'SignIn.Discard')) { leaving = true; auth.doLogin(); }
    return;
  }
  endSignInWait?.();
  const finished = new BroadcastChannel('cedar-designer-sign-in');
  // Someone who closes the window has either signed in or given up, and the session tells which.
  const watch = setInterval(() => { if (target.closed) { clearInterval(watch); takeUpSession(); } }, 500);
  endSignInWait = () => { clearInterval(watch); finished.close(); endSignInWait = null; };
  finished.addEventListener('message', () => { endSignInWait?.(); takeUpSession(); });
  async function takeUpSession() {
    const session = await auth.restoreSession();
    if (session.status === 'other-account') { message(t('SignIn.OtherAccount', { user: session.user, other: session.other }), true); return; }
    if (session.status !== 'restored') { message(t('SignIn.NotFinished'), true); return; }
    endSignInWait?.();
    await checkRecovery();
    restoreFocus(ui.save);
  }
  message(t('SignIn.Waiting'));
  target.focus();
  try { await auth.signInWith(target); } catch {
    endSignInWait?.(); target.close();
    message(t('Error.SignIn'), true);
  }
}
ui['sign-in-again'].addEventListener('click', signInAgain);
function confirmVersion(impact) {
  const count = impact.numberOfInstances;
  const ofVersion = impact.oldVersion ? 'OfVersion' : '';
  const params = { count, version: impact.oldVersion };
  // An unknown count has a message of its own, which names no number.
  ui['version-message'].textContent = count == null
    ? t(`Version.ExistingInstances${ofVersion}`, params)
    : counted(`Version.Instances${ofVersion}`, count, params);
  ui['version-explanation'].textContent = t(`Version.Explanation${impact.oldVersion ? 'OfVersion' : ''}`, { version: impact.oldVersion });
  const dialog = ui['version-dialog'];
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      // Discarding returns the designer to the template as it was opened, and stays in the designer.
      discarded = dialog.returnValue === 'discard';
      if (discarded) designer.loadArtifact(JsonSourcePolicy.clone(state.stored));
      resolve(dialog.returnValue === 'confirm');
    }, { once: true });
    dialog.showModal();
  });
}
ui['create-version']?.addEventListener('click', async () => {
  if (!route?.id || route.kind !== 'value-constraint' || !canCreateNewVersion || state.saving || state.checking) return;
  ui['create-version'].disabled = true;
  message(t('Message.CreatingNewVersion'));
  try {
    const newVersion = nextDraftVersion(state.stored?.['pav:version']);
    const { data } = await request(`${config.resourceRestAPI}/command/create-draft-artifact`, {
      method: 'POST',
      body: {
        '@id': resourceSelector(route.id),
        newVersion,
        folderId: folderId ? resourceSelector(folderId) : null,
        propagateSharing: true,
        newFolderName: null,
      },
    });
    const newId = data?.['@id'];
    if (typeof newId !== 'string' || TextPolicy.isBlank(newId)) throw new Error(t('Error.InvalidArtifact'));
    const nextUrl = new URL(`/value-constraints/edit/${encodeURIComponent(resourcePathId(newId))}`, location.origin);
    if (folderId) nextUrl.searchParams.set('folderId', resourceSelector(folderId));
    if (requestedReturnTo) nextUrl.searchParams.set('returnTo', requestedReturnTo);
    leaving = true;
    location.assign(nextUrl.href);
  } catch (error) {
    if (ownerOnlyRefusal(error)) {
      message(t('Error.CreateVersionOnlyByOwner'), true);
    } else if (error instanceof BackendError && error.serverMessage) {
      message(t('Error.RequestFailed', { status: error.status, detail: error.serverMessage }), true);
    } else {
      message(error?.message ?? String(error), true);
    }
    update();
  }
});
function readCurrentArtifact() {
  try { return designer?.currentArtifact ?? null; }
  catch { return null; }
}
function collectValueConstraintRefs(node, refs = new Set()) {
  if (!node || typeof node !== 'object') return refs;
  if (Array.isArray(node)) {
    for (const item of node) collectValueConstraintRefs(item, refs);
    return refs;
  }
  const ref = node._valueConstraintRef ?? node.valueConstraintRef ?? node._valueConstraints?.valueConstraintRef;
  if (ref && typeof ref === 'object') {
    const refId = ref['@id'] ?? ref.id;
    if (typeof refId === 'string' && refId) refs.add(`${refId}\0${ref.version ?? ''}`);
  } else if (typeof ref === 'string' && ref) {
    refs.add(ref);
  }
  for (const value of Object.values(node)) collectValueConstraintRefs(value, refs);
  return refs;
}
function dropsValueConstraintBinding(before, after) {
  const prior = collectValueConstraintRefs(before);
  if (!prior.size) return false;
  const next = collectValueConstraintRefs(after);
  for (const key of prior) if (!next.has(key)) return true;
  return false;
}
async function save(held = focused()) {
  let attempt;
  try {
    attempt = state.beginSave(designer);
    if (!attempt) return;
    checkSignedOut = false;
    update(); message(t('State.Saving'));
    const detachBindings = Boolean(designer.hasDetachedBindings) &&
      (!state.stored || dropsValueConstraintBinding(state.stored, attempt.artifact));
    const result = await saveArtifact({ request, base: config.resourceRestAPI, route,
      artifact: attempt.artifact, etag: state.etag, folderId, confirmVersion,
      detachBindings,
      // Every attempt of a create or new version reuses one identity until a write under it is confirmed.
      identity: () => state.identity(() => mintIdentity(route.collection)),
      stillCurrent: () => state.matches(attempt, designer), onWrite: write => { attempt.write = write; } });
    if (!attempt.current()) return;
    if (!result) { message(t(discarded ? 'Message.ChangesDiscarded' : 'Message.ChangesKept')); return; }
    if (!result.data || typeof result.data['@id'] !== 'string' || TextPolicy.isBlank(result.data['@id'])) {
      state.reloadRequired = true; state.uncertainCreation = attempt.write?.createsIdentity ?? !route.id;
      throw new Error(t('Error.SaveUnconfirmed'));
    }
    const confirmedWrite = attempt.write;
    attempt.write = undefined;
    saved = true;
    // A successful save stays in Designer. A new artifact or draft takes its own edit address.
    const newIdentity = route.id !== result.data['@id'];
    route.id = result.data['@id'];
    const address = new URL(location.href);
    address.pathname = `/${route.kind}s/edit/${encodeURIComponent(resourcePathId(route.id))}`;
    window.history.replaceState(null, '', address.href);
    if ((newIdentity || detachBindings) && state.matches(attempt, designer) && await reopen(attempt)) {
      message(state.reloadRequired ? t('Error.NoValidator') : '', state.reloadRequired);
      return;
    }
    if (!attempt.current()) return;
    // The open document stays in the designer, with the author's place in it, and the next update uses
    // the ETag this save returned. A new artifact or draft the designer has not adopted needs a reload
    // before another save.
    const edited = !state.matches(attempt, designer);
    state.committed(attempt, result.etag, newIdentity, confirmedWrite);
    if (newIdentity) {
      // The reply establishes the identity even when readback cannot establish content.
      state.stored['@id'] = route.id;
    }
    if (state.canCheckSave) message(t('Error.SavedVerificationUnavailable'), true);
    else if (edited) message(t(newIdentity ? 'Message.SavedNewIdentity' : 'Message.SavedWithChanges') + (!result.etag ? ' ' + t('Error.NoValidator') : ''), state.reloadRequired);
    else message(newIdentity ? t('Message.SavedReloadRequired') : !result.etag ? t('Error.NoValidator') : '', state.reloadRequired);
  } catch (error) {
    if (attempt && !attempt.current()) return;
    const unconfirmed = state.failed(error, attempt);
    message(!unconfirmed ? saveMessage(error) :
      error.status >= 500 ? t('Error.SaveUnconfirmedAnswer', { status: error.status }) : t('Error.SaveUnconfirmed'), true);
  } finally { state.finish(attempt); update(); if (attempt) restoreFocus(held); }
}
ui.save.addEventListener('click', () => save());
/** Whether a dialog of the page or of the designer is open. Save cannot be pressed behind one. */
function dialogOpen() {
  return [document, designer?.shadowRoot].some(root =>
    root?.querySelector('dialog[open], [role="dialog"][aria-modal="true"]'));
}
// Command-S or Ctrl-S saves as the button does. The browser would otherwise offer to save the page as a file.
window.addEventListener('keydown', event => {
  if (event.key?.toLowerCase() !== 's' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
  event.preventDefault();
  if (event.repeat || !state.ready || !state.writable || state.saving || state.checking || state.reloadRequired || dialogOpen()) return;
  // Leaving a box is what commits a number or a date typed into it, and pressing the button leaves it.
  const held = focused();
  held?.blur();
  update();
  if (!ui.save.disabled) { save(held); return; }
  held?.focus({ preventScroll: true });
  const current = readCurrentArtifact();
  const noField = route?.kind === 'field' && current === null && !(designer?.validationReport?.issues?.length);
  const unnamed = current !== null && TextPolicy.isBlank(current?.['schema:name'] ?? '');
  message(t(noField ? 'Error.FieldTypeRequired' : unnamed ? `Error.NameRequired.${titleKind}` : 'Header.SaveBlocked'), true);
  refusedShortcut = true;
});
async function loadScript(name, digest, file = `${name}.js`) {
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `components/${file}?v=${digest}`;
    const timer = setTimeout(() => fail(), 30000);
    const fail = () => { clearTimeout(timer); script.onload = null; script.onerror = null; script.remove?.(); reject(new Error(t('Error.ComponentLoad', { name }))); };
    script.onload = () => { clearTimeout(timer); script.onload = null; script.onerror = null; resolve(); };
    script.onerror = fail;
    document.head.append(script);
  });
}
/** A file the page needs before it can open, read whole or refused with the reason given. */
async function readJson(request, failure) {
  let response;
  try { response = await request; } catch { throw new Error(t('Error.Unreachable')); }
  if (!response.ok) throw new Error(t(failure));
  try { return await response.json(); } catch { throw new Error(t(failure)); }
}
async function loadComponents() {
  const manifest = await readJson(window.cedarEditorManifest ??
    fetch(`components/manifest.json?v=${version}`, { cache: 'no-store' }), 'Error.ManifestLoad');
  const loadedScripts = new Set();
  for (const name of ['cedar-embeddable-editor', 'cedar-embeddable-value-constraint-designer', 'cedar-embeddable-designer']) {
    const entry = manifest?.[name];
    const digest = entry?.delivery?.sha256 ?? entry?.sha256;
    const file = entry?.delivery?.file ?? `${name}.js`;
    if (typeof digest !== 'string' || !/^[a-zA-Z0-9-]+\.js$/.test(file)) throw new Error(t('Error.ComponentLoad', { name }));
    const key = `${file}?v=${digest}`;
    if (!loadedScripts.has(key)) { await loadScript(name, digest, file); loadedScripts.add(key); }
  }
}
// Work may finish before the opening sequence reaches its result. Observe rejection now,
// but keep the original promise so its existing error presentation is preserved when awaited.
function openingWork(promise) { void promise.catch(() => {}); return promise; }
try {
  route = routeFor(location.pathname === '/' ? '/templates/create' : location.pathname);
  // The address says which designer this is, so the heading waits for nothing the page loads. A narrow
  // window shortens the heading with an ellipsis, so its title holds the whole of it.
  titleKind = route.kind === 'value-constraint' ? 'valueConstraint' : route.kind;
  ui.title.textContent = ui.title.title = t(`Header.Title.${titleKind}`);
  baseTitle = t(`Page.Titles.${titleKind}`);
  document.title = baseTitle;
  config = await readJson(fetch(`config/host.json?v=${version}`), 'Error.ConfigurationLoad');
  useDeploymentApi(config.resourceRestAPI);
  const params = new URLSearchParams(location.search);
  const explicitFolderId = params.get('folderId');
  folderId = explicitFolderId;
  requestedReturnTo = params.get('returnTo');
  returnUrl = workspaceReturn(config.workspaceFrontend, requestedReturnTo, folderId);
  auth = new window.KeycloakUserHandler();
  const authenticated = await new Promise((resolve, reject) => auth.initUserHandler(resolve, cause => reject(new Error(t('Error.SignIn'), { cause }))));
  if (!authenticated) { auth.doLogin(); } else {
    // The public manifest can prefetch during sign-in. Executing the shared bundle starts a
    // second script load, which WebKit cancels as a failure if this page redirects to login.
    const components = openingWork(loadComponents());
    request = createBackend(auth, crypto.randomUUID());
    // These authenticated reads are independent. Keep the editor hidden and inert until all
    // opening checks pass; an early artifact response never grants permission to edit it.
    const openingArtifact = route.id ? openingWork(Promise.all([
      request(artifactUrl()), request(`${artifactUrl()}/report`),
    ])) : null;
    const { data: profile } = await request(`${config.userRestAPI}/users/${encodeURIComponent(auth.getParsedToken().sub)}`);
    folderId ||= profile.homeFolderId;
    await components;
    const elementName = route.kind === 'field'
      ? 'cedar-embeddable-field-designer'
      : route.kind === 'value-constraint'
        ? 'cedar-embeddable-value-constraint-designer'
        : 'cedar-embeddable-designer';
    const bundleAnchor = route.kind === 'value-constraint'
      ? 'cedar-embeddable-term-picker'
      : 'cedar-embeddable-designer';
    await waitForDesigner(customElements, 30000, bundleAnchor);
    if (!customElements.get(elementName)) {
      throw new Error(t(route.kind === 'value-constraint' ? 'Error.MissingValueConstraintDesigner' : 'Error.MissingFieldDesigner'));
    }
    designer = document.createElement(elementName);
    // CED reads the host's language before it renders. A CED build without the property ignores it.
    designer.language = language;
    // Suppress authoring UI (including the field chooser) until loading and permissions finish.
    designer.readOnly = true;
    // A value constraint opens in a tab of its own, in the folder this designer was opened from.
    const openValueConstraint = id => {
      const address = new URL(`/value-constraints/edit/${encodeURIComponent(resourcePathId(id))}`, location.origin);
      if (folderId) address.searchParams.set('folderId', folderId);
      window.open(address.href, '_blank', 'noopener,noreferrer');
    };
    if (route.kind === 'value-constraint') {
      const valueConstraintDesigner = designer;
      const vcHost = valueConstraintDesignerConfig(request, config.resourceRestAPI, config.terminologyBaseUrl, fetch, {
        open: openValueConstraint,
      });
      valueConstraintDesigner.config = {
        terminologyBaseUrl: config.terminologyBaseUrl,
        searchValueConstraints: vcHost.searchValueConstraints,
        loadValueConstraint: vcHost.loadValueConstraint,
        openValueConstraint: vcHost.openValueConstraint,
        expandValueConstraint: vcHost.expandValueConstraint,
        diffValueConstraints: vcHost.diffValueConstraints,
      };
    } else {
      designer.config = { terminologyBaseUrl: config.terminologyBaseUrl, bridgeBaseUrl: config.bridgeBaseUrl };
    }
    if (route.kind !== 'value-constraint') {
      designer.valueConstraintSource = valueConstraintSource(request, config.resourceRestAPI, {
        open: openValueConstraint,
      });
    }
    designer.childSource = { ...childSource(request, config.resourceRestAPI),
      ...reusableSource(request, config.resourceRestAPI, {
        context: () => ({ route, etag: state.etag, writable: state.ready && state.writable && !state.saving && !state.reloadRequired,
          rememberReplacement: (artifact, projection) => state.rememberReplacement(artifact, projection),
          project: projection => state.project(projection) }),
        folder: () => folderId,
        journal: new ReusableJournal(JSON.stringify([config.resourceRestAPI, auth.getParsedToken().sub])),
        open: reference => {
          const address = new URL(`/${reference.type}s/edit/${encodeURIComponent(resourcePathId(reference.id))}`, location.origin);
          if (folderId) address.searchParams.set('folderId', folderId);
          window.open(address.href, '_blank', 'noopener,noreferrer');
        },
      }),
    };
    // An author's preferences outlast the page in this browser, for this deployment and account. CED
    // reads them before it renders, and sends none at startup or for this assignment. A designer
    // without preferences, as the field designer and an earlier CED are, ignores the assignment and
    // sends nothing.
    const preferenceStore = new DesignerPreferenceStore(preferenceScope(config.resourceRestAPI, auth.getParsedToken().sub));
    const preferences = preferenceStore.read();
    if (preferences) designer.preferences = preferences;
    designer.addEventListener('preferencesChange', event => preferenceStore.write(event.detail));
    // Connecting initializes Angular's public methods. Keep the editor inert until load and permissions succeed.
    designer.inert = true;
    ui.editor.hidden = true;
    ui.editor.append(designer);
    if (typeof designer.loadArtifact !== 'function' || typeof designer.validateArtifact !== 'function')
      throw new Error(t('Error.OutdatedBundle'));
    validateArtifact = artifact => designer.validateArtifact(artifact);
    for (const event of ['artifactChange', 'validationChange', 'dirtyChange']) designer.addEventListener(event, update);
    if (route.id) {
      const [loaded, report] = await openingArtifact;
      if (!loaded.data || resourcePathId(loaded.data['@id']) !== resourcePathId(route.id)) throw new Error(t('Error.InvalidArtifact'));
      route.id = loaded.data['@id']; // Keep the stored identity for subsequent PUT bodies.
      try {
        designer.loadArtifact(loaded.data);
      } catch (error) {
        // The reader refuses an artifact it cannot read, such as one whose child is stored under a
        // reserved key, and says why in its own words, which name the place in the artifact.
        unreadable = true;
        throw new Error(t('Error.Unreadable', { detail: error.message }));
      }
      const projection = readCurrentArtifact() ?? loaded.data;
      // Stored shapes the designer cannot represent, which Save must not carry back to the server.
      const superseded = designer.validationReport?.superseded;
      state.loaded({ artifact: loaded.data, projection, superseded, etag: loaded.etag, writable: canEdit(report.data, loaded.data) });
      canCreateNewVersion = route.kind === 'value-constraint' && canCreateDraft(report.data, loaded.data);
      const artifactParent = parentFolderId(report.data, loaded.data['@id']);
      if (artifactParent && !explicitFolderId) {
        folderId = artifactParent;
        if (!requestedReturnTo) returnUrl = workspaceReturn(config.workspaceFrontend, requestedReturnTo, folderId);
      }
      readOnlyReason = state.writable ? null : loaded.data['bibo:status'] === 'bibo:published' ? 'published' : 'access';
      if (state.writable && !loaded.etag) { state.reloadRequired = true; message(t('Error.NoValidator'), true); }
    } else {
      if (!folderId) throw new Error(t('Error.NoFolder'));
      const {data: folder} = await request(folderUrl());
      designer.newArtifact(route.kind === 'field' || route.kind === 'value-constraint' ? undefined : route.kind);
      state.loaded({writable: canCreate(folder)});
      readOnlyReason = state.writable ? null : 'folder';
    }
    designer.readOnly = !state.writable;
    ui.editor.hidden = false;
    update();
    if (!state.reloadRequired) { if (state.writable) message(''); else showReadOnlyNotice(); }
    // A new artifact needs a name first, so typing starts there. A new field first asks for its type.
    if (!route.id && state.writable) designer.focusName?.();
  }
} catch (error) {
  ui.editor.replaceChildren(); designer = null;
  openingAccessRefused = [401, 403].includes(error.status);
  state.failLoad();
  update();
  message(openingMessage(error, !route?.id), true);
}
