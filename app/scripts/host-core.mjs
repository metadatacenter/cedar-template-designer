import { JsonSourcePolicy, TextPolicy, parseJson } from './json-policy.mjs';
import { resourceSelector, resourcePathId, useDeploymentApi, mintIdentity, sameResource } from './resource-address.mjs';
export { resourceSelector, resourcePathId, useDeploymentApi, mintIdentity };
import { t } from './i18n.mjs';
import { DesignerCoordinator, featureDisabledRefusal, ownerOnlyRefusal } from './host-state.mjs';
export { DesignerCoordinator, ownerOnlyRefusal };

/** Angular registers each embeddable designer asynchronously after its script has loaded. Bound that wait. */
export function waitForDesigner(registry, timeoutMs = 30000, elementName = 'cedar-embeddable-designer') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('Error.OutdatedBundle'))), timeoutMs);
    registry.whenDefined(elementName).then(() => {
      clearTimeout(timer); resolve();
    }, error => { clearTimeout(timer); reject(error); });
  });
}

export function routeFor(pathname) {
  const match = /^\/(templates|elements|fields|value-constraints)\/(create|edit)(?:\/(.+))?\/?$/.exec(pathname);
  if (!match || (match[2] === 'edit' && !match[3]) || (match[2] === 'create' && match[3])) {
    throw new Error(t('Error.UnknownRoute'));
  }
  return {
    kind: { templates: 'template', elements: 'element', fields: 'field', 'value-constraints': 'value-constraint' }[match[1]],
    collection: { templates: 'templates', elements: 'template-elements', fields: 'template-fields', 'value-constraints': 'value-constraints' }[match[1]],
    id: match[3] ? decodeURIComponent(match[3]).replace(/^(https?):\/(?!\/)/, '$1://') : null,
  };
}

export function nextDraftVersion(currentVersion, existingVersions = []) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(currentVersion ?? '').trim());
  const existing = new Set(
    (Array.isArray(existingVersions) ? existingVersions : [])
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean),
  );
  let major = match ? Number(match[1]) : 0;
  let minor = match ? Number(match[2]) : 0;
  let patch = match ? Number(match[3]) + 1 : 2;
  let candidate = `${major}.${minor}.${patch}`;
  while (existing.has(candidate)) {
    patch += 1;
    candidate = `${major}.${minor}.${patch}`;
  }
  return candidate;
}

/** Collect every field's value-constraint binding keyed by its schema path (matching SchemaBindingWrite). */
function collectValueConstraintRefs(node, path = '/', refs = new Map()) {
  if (!node || typeof node !== 'object') return refs;
  const target = node.type === 'array' && node.items && typeof node.items === 'object' ? node.items : node;
  const ref = target._valueConstraintRef ?? target.valueConstraintRef ?? target._valueConstraints?.valueConstraintRef;
  if (ref && typeof ref === 'object') {
    const refId = ref['@id'] ?? ref.id;
    if (typeof refId === 'string' && refId) refs.set(path, `${refId}\0${ref.version ?? ''}`);
  } else if (typeof ref === 'string' && ref) {
    refs.set(path, ref);
  }
  if (target.properties && typeof target.properties === 'object' && !Array.isArray(target.properties)) {
    for (const [key, child] of Object.entries(target.properties)) {
      if (child && typeof child === 'object') {
        const escaped = key.replace(/~/g, '~0').replace(/\//g, '~1');
        collectValueConstraintRefs(child, `${path}children/${escaped}/`, refs);
      }
    }
  }
  return refs;
}

/** True when any previously bound field path lost or changed its value-constraint binding. */
export function dropsValueConstraintBinding(before, after) {
  const prior = collectValueConstraintRefs(before);
  if (!prior.size) return false;
  const next = collectValueConstraintRefs(after);
  for (const [path, key] of prior) if (next.get(path) !== key) return true;
  return false;
}

export function workspaceReturn(base, requested, folderId) {
  const workspace = new URL(base);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(workspace.hostname);
  if (workspace.username || workspace.password || !(workspace.protocol === 'https:' || (local && workspace.protocol === 'http:'))) {
    throw new Error(t('Error.InvalidWorkspaceUrl'));
  }
  const fallback = new URL('/dashboard', workspace);
  if (folderId) fallback.searchParams.set('folderId', resourceSelector(folderId));
  try {
    const candidate = new URL(requested);
    if (candidate.origin === workspace.origin && !candidate.username && !candidate.password) return candidate.href;
  } catch { /* Missing or malformed returnTo uses the configured Workspace. */ }
  return fallback.href;
}

export function canEdit(report, artifact) {
  const capabilities = report?.currentUserPermissions?.capabilities;
  return Array.isArray(capabilities) && capabilities.includes('updateResource') &&
    artifact['bibo:status'] !== 'bibo:published';
}
export function canCreateDraft(report, artifact) {
  const permissions = report?.currentUserPermissions;
  const actions = Array.isArray(permissions?.availableActions) ? permissions.availableActions : [];
  const capabilities = Array.isArray(permissions?.capabilities) ? permissions.capabilities : [];
  return (actions.includes('createDraft') || capabilities.includes('createDraft')) &&
    artifact?.['bibo:status'] === 'bibo:published';
}
export function parentFolderId(report, artifactId) {
  const path = report?.pathInfo;
  if (!Array.isArray(path)) return null;
  const folders = path.filter(entry =>
    typeof entry?.['@id'] === 'string' && !TextPolicy.isBlank(entry['@id']) && entry['@id'] !== artifactId);
  return folders.at(-1)?.['@id'] ?? null;
}
export function canCreate(folder) {
  const capabilities = folder?.currentUserPermissions?.capabilities;
  return Array.isArray(capabilities) && capabilities.includes('createInFolder');
}

export class BackendError extends Error {
  constructor(status, data, { unreadable = false } = {}) {
    // A server-supplied message is shown as the server wrote it; only the host's own text is translated.
    // Status 0 means no answer arrived.
    const named = unreadable ? t('Error.UnreadableAnswer') :
      status === 0 ? t('Error.Unreachable') :
      status === 412 ? t('Error.Conflict') :
      status === 401 ? t('Error.SessionExpired') :
      ownerOnlyRefusal({ status, data }) ? t('Error.VersioningOnlyByOwner') :
      featureDisabledRefusal({ status, data }) ? null :
      status === 403 ? t('Error.Forbidden') : null;
    const serverMessage = named === null ? data?.message || data?.errorMessage : undefined;
    super(named ?? t('Error.RequestFailed', { status, detail: serverMessage || t('Error.EditsKept') }));
    this.status = status;
    this.data = data;
    this.unreadable = unreadable;
    // The message shown for a refused save extends the server's, so the general refusal records the one it reports.
    this.serverMessage = serverMessage || undefined;
  }
}

/**
 * The message shown when a save fails. A refusal leaves the edits in the designer, and the general refusal
 * says so after the server's message as well as in place of a missing one. Every other failure keeps its
 * own text.
 */
export function saveMessage(error) {
  const reported = error instanceof BackendError ? String(error.serverMessage ?? '').trim() : '';
  if (!reported) return error?.message ?? String(error);
  // The reassurance is a sentence of its own, so a message without closing punctuation gains a full stop.
  const sentence = /[.!?]$/.test(reported) ? reported : `${reported}.`;
  return t('Error.RequestFailed', { status: error.status, detail: `${sentence} ${t('Error.EditsKept')}` });
}

/**
 * What a failure while the page opens says. A BackendError's own text is written for a save, so it
 * speaks of edits kept and of saving, neither of which exists before the page has opened.
 */
export function openingMessage(error, creating = false) {
  if (!(error instanceof BackendError)) return error?.message ?? String(error);
  if (error.unreadable) return t('Error.UnreadableAnswer');
  if (error.status === 0) return t('Error.Unreachable');
  if (error.status === 401) return t('Error.SessionEnded');
  if (error.status === 403) return t(creating ? 'Error.ForbiddenCreate' : 'Error.ForbiddenOpen');
  return t('Error.RequestFailed', {
    status: error.status,
    detail: error.data?.message || error.data?.errorMessage || t('Error.ReloadToRetry'),
  });
}

export function createBackend(auth, sessionId, fetcher = fetch) {
  const reads = new AbortController();
  let refreshing;
  async function refresh(minValidity) {
    if (!refreshing) refreshing = new Promise((resolve, reject) => {
      auth.refreshToken(minValidity, resolve, () => reject(new BackendError(401)));
    }).finally(() => { refreshing = null; });
    return refreshing;
  }
  async function request(url, { method = 'GET', body, etag, signal } = {}) {
    // End page-owned reads explicitly before WebKit tears down their network context.
    // Dispatched writes keep their existing outcome/journal handling.
    if (method === 'GET') signal = signal ? AbortSignal.any([signal, reads.signal]) : reads.signal;
    signal?.throwIfAborted();
    await refresh(30);
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const headers = { Authorization: `Bearer ${auth.getToken()}`, 'CEDAR-Client-Session-Id': sessionId, Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (etag) headers['If-Match'] = etag;
      let response;
      try {
        response = await fetcher(url, { method, headers, body: body === undefined ? undefined : JsonSourcePolicy.stringify(body), signal });
      } catch (error) {
        // A cancelled request stays a cancellation. Any other rejection means no answer arrived, and the
        // browser's own text for that is neither translated nor helpful.
        if (error?.name === 'AbortError') throw error;
        throw new BackendError(0);
      }
      const text = await response.text();
      let data;
      try { data = text ? parseJson(text) : null; } catch {
        // A read that answers with something other than JSON has failed: a proxy's sign-in page, or
        // a body cut short. A write's acknowledgement is judged by the save, which knows that an
        // unreadable one may still mean the write happened.
        if (response.ok && method === 'GET') throw new BackendError(response.status, null, { unreadable: true });
        data = null;
      }
      if (!response.ok && attempt === 0 && (response.status === 401 || data?.suggestedAction === 'refreshToken')) {
        await refresh(-1);
        continue;
      }
      if (!response.ok) throw new BackendError(response.status, data);
      return { data, etag: response.headers.get('ETag') };
    }
  }
  request.dispose = () => reads.abort();
  return request;
}

export function childSource(request, base) {
  return {
    async search(query, { signal, cursor = '0' }) {
      const offset = Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t('Error.InvalidSearchCursor'));
      const params = new URLSearchParams({ q: query, resource_types: 'field,element', limit: '25', offset: String(offset) });
      const { data } = await request(`${base}/search?${params}`, { signal });
      const rows = data?.resources;
      if (!Array.isArray(rows) || !Number.isSafeInteger(data.totalCount) || data.totalCount < rows.length ||
          rows.some(row => !row || typeof row['@id'] !== 'string' || TextPolicy.isBlank(row['@id']) || !['field', 'element'].includes(row.resourceType)) ||
          new Set(rows.map(row => row['@id'])).size !== rows.length) throw new Error(t('Error.InvalidChildren'));
      return {
        results: rows.map(row => ({ id: row['@id'], name: row['schema:name'], type: row.resourceType,
          version: row['pav:version'], status: row['bibo:status'], createdOn: row['pav:createdOn'], modifiedOn: row['pav:lastUpdatedOn'] })),
        ...(rows.length && offset + rows.length < data.totalCount ? { nextCursor: String(offset + rows.length) } : {}),
      };
    },
    async load(result, { signal }) {
      const collection = { field: 'template-fields', element: 'template-elements' }[result.type];
      if (!collection) throw new Error(t('Error.ChooseReusable'));
      return (await request(`${base}/${collection}/${encodeURIComponent(resourcePathId(result.id))}`, { signal })).data;
    },
  };
}

/**
 * A read for one exact revision answered with another. A deployment that ignores the version selector
 * answers with whatever revision the identifier names, so the host refuses that answer rather than
 * binding or describing a revision nobody asked for.
 */
export class RevisionMismatchError extends Error {
  constructor() {
    super(t('Error.ValueConstraintVersionMismatch'));
    this.name = 'RevisionMismatchError';
  }
}

/**
 * Whether a value-constraint document is the revision an exact read asked for: the same resource, at
 * that version, and published. Only a published revision can be bound or referenced.
 */
export function isRequestedRevision(document, id, version) {
  return Boolean(document) && typeof document === 'object' && !Array.isArray(document) &&
    sameResource(document['@id'], id, 'value-constraints') &&
    document['pav:version'] === version &&
    document['bibo:status'] === 'bibo:published';
}

/**
 * The rows of a version history. CEDAR answers with its standard envelope, `{ resources: [...] }`,
 * newest first. A bare list and a `versions` list are still read. Any other answer is incomplete, and
 * so is a row without an identifier, since no revision could be opened from it.
 */
function historyRows(data) {
  const list = Array.isArray(data?.resources) ? data.resources :
    Array.isArray(data) ? data :
    Array.isArray(data?.versions) ? data.versions : null;
  const identity = row => row?.['@id'] ?? row?.id;
  if (!list || list.some(row => typeof identity(row) !== 'string' || TextPolicy.isBlank(identity(row)))) {
    throw new Error(t('Error.InvalidValueConstraints'));
  }
  return list.map(row => ({
    id: identity(row),
    name: row['schema:name'] || row.name || '',
    version: row['pav:version'] ?? row.version ?? null,
    publicationStatus: row['bibo:status'] ?? row.publicationStatus ?? null,
  }));
}

export function valueConstraintSource(request, base, { open } = {}) {
  const supportedRuleKinds = ['enumerated', 'branch', 'ontology', 'reference', 'intersection'];
  // Keep the status and response for callers that distinguish private constraints from missing ones.
  async function read(url, signal, forbiddenKey) {
    try {
      return await request(url, { signal });
    } catch (error) {
      if (error instanceof BackendError && error.status === 403) error.message = t(forbiddenKey);
      throw error;
    }
  }
  return {
    ruleKinds: supportedRuleKinds,
    async categoryTree({ signal } = {}) {
      const { data } = await request(`${base}/categories/tree`, { signal });
      const seen = new Set();
      function category(node) {
        const id = node?.['@id'];
        const name = node?.['schema:name'];
        if (typeof id !== 'string' || TextPolicy.isBlank(id) || id.includes(',') || seen.has(id) ||
            typeof name !== 'string' || TextPolicy.isBlank(name) || !Array.isArray(node.children)) {
          throw new Error(t('Error.InvalidCategories'));
        }
        seen.add(id);
        return { id, name, children: node.children.map(category) };
      }
      // As in Workspace, the internal root groups the categories and cannot itself be chosen.
      return category(data).children;
    },
    async search(query, { signal, cursor = '0', datatypes, category, ruleKinds } = {}) {
      const offset = Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t('Error.InvalidSearchCursor'));
      const params = new URLSearchParams({
        q: query,
        resource_types: 'value-constraint',
        publication_status: 'bibo:published',
        limit: '25',
        offset: String(offset),
      });
      // The resource server matches any of the listed datatypes; an unfiltered search omits the parameter.
      if (Array.isArray(datatypes) && datatypes.length > 0) params.set('datatype', datatypes.join(','));
      if (category?.ids.length) {
        params.set('category_id', category.ids.join(','));
        if (category.ids.length > 1) params.set('category_match', category.match);
      }
      if (ruleKinds?.length) params.set('rule_kind', ruleKinds.join(','));
      const { data } = await read(`${base}/search?${params}`, signal, 'Error.ForbiddenConstraintSearch');
      const rows = data?.resources;
      if (!Array.isArray(rows) || !Number.isSafeInteger(data.totalCount) || data.totalCount < rows.length) {
        throw new Error(t('Error.InvalidValueConstraints'));
      }
      const results = rows
        .filter(row => row && typeof row['@id'] === 'string' && !TextPolicy.isBlank(row['@id']) &&
          row.resourceType === 'value-constraint' && row['bibo:status'] === 'bibo:published')
        .map(row => ({
          id: row['@id'],
          name: row['schema:name'] || row['@id'],
          description: row['schema:description'] ?? null,
          version: row['pav:version'] ?? null,
          status: row['bibo:status'] ?? null,
          datatype: row.datatype ?? null,
          ...(Array.isArray(row.ruleKinds)
            ? { ruleKinds: supportedRuleKinds.filter(kind => row.ruleKinds.includes(kind)) }
            : {}),
        }));
      return {
        results,
        ...(rows.length && offset + rows.length < data.totalCount ? { nextCursor: String(offset + rows.length) } : {}),
      };
    },
    /** An exact read rejects with RevisionMismatchError unless the answer is the requested published revision. */
    async load(id, { version, signal } = {}) {
      const query = version ? `?exact_version=${encodeURIComponent(version)}` : '';
      const { data } = await read(`${base}/value-constraints/${encodeURIComponent(resourcePathId(id))}${query}`,
        signal, 'Error.ForbiddenConstraintOpen');
      if (version && !isRequestedRevision(data, id, version)) throw new RevisionMismatchError();
      return data;
    },
    async versions(id, { signal } = {}) {
      let data;
      try {
        ({ data } = await request(`${base}/value-constraints/${encodeURIComponent(resourcePathId(id))}/versions`, { signal }));
      } catch (error) {
        if (error instanceof BackendError && (error.status === 403 || error.status === 404)) return null;
        throw error;
      }
      return historyRows(data);
    },
    ...(open ? { open } : {}),
  };
}

/**
 * Host callbacks for `<cedar-embeddable-value-constraint-designer>`: reference search, reading and
 * opening a referenced revision, expansion, and version diff.
 */
export function valueConstraintDesignerConfig(request, resourceBase, terminologyBase, fetcher = fetch, { open } = {}) {
  const source = valueConstraintSource(request, resourceBase);
  const terminologyRoot = terminologyBase ? terminologyBase.replace(/\/+$/, '') : '';
  const mapSearchRow = item => ({
    id: item.id,
    version: item.version,
    ...(item.name ? { name: item.name } : {}),
    ...(typeof item.description === 'string' && !TextPolicy.isBlank(item.description) ? { description: item.description } : {}),
    ...(item.status ? { status: item.status } : {}),
    ...(item.datatype ? { datatype: item.datatype } : {}),
  });
  async function resolveRulesReferences(rules, signal) {
    if (!rules || typeof rules !== 'object') return rules;
    const copy = JsonSourcePolicy.clone(rules);
    const cache = new Map();
    const resolveList = async (list, seen, depth) => {
      if (!Array.isArray(list) || depth > 8) return;
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.type === 'intersection' && Array.isArray(entry.of)) {
          await resolveList(entry.of, seen, depth);
          continue;
        }
        const isRef = entry.type === 'reference' || (!entry.type && typeof entry.id === 'string' && typeof entry.version === 'string');
        if (!isRef || entry.resolved) continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const version = typeof entry.version === 'string' ? entry.version.trim() : '';
        if (!id || !version) continue;
        const key = `${id}\0${version}`;
        if (seen.has(key)) continue;
        let snapshot = cache.get(key);
        if (!snapshot) {
          const doc = await source.load(id, { version, signal });
          const refRules = doc?._valueConstraints;
          if (!refRules || !Array.isArray(refRules.values)) continue;
          const nextSeen = new Set(seen);
          nextSeen.add(key);
          const refValues = JsonSourcePolicy.clone(refRules.values);
          const refExclude = Array.isArray(refRules.exclude) ? JsonSourcePolicy.clone(refRules.exclude) : [];
          await resolveList(refValues, nextSeen, depth + 1);
          await resolveList(refExclude, nextSeen, depth + 1);
          snapshot = {
            values: refValues,
            ...(refExclude.length > 0 ? { exclude: refExclude } : {}),
            includeInactive: refRules.includeInactive === true,
          };
          cache.set(key, snapshot);
        }
        entry.resolved = JsonSourcePolicy.clone(snapshot);
      }
    };
    await resolveList(copy.values, new Set(), 0);
    await resolveList(copy.exclude, new Set(), 0);
    return copy;
  }
  return {
    async searchValueConstraints(query, options) {
      // CEVCD references and excludes only coded value constraints.
      const { results, nextCursor } = await source.search(query, {
        datatypes: ['iri'],
        ...(options?.cursor ? { cursor: options.cursor } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const mapped = results
        .filter(item => typeof item.version === 'string' && !TextPolicy.isBlank(item.version))
        .map(mapSearchRow);
      if (options && 'paginated' in options && options.paginated) {
        return { results: mapped, ...(nextCursor ? { nextCursor } : {}) };
      }
      return mapped;
    },
    /*
     * The name, description and status of a referenced revision, which the artifact does not store.
     * A revision that no longer exists resolves null, and so does an answer that is not the requested
     * published revision. A revision the user may not read rejects with its 403, so the designer can
     * name it as private.
     */
    async loadValueConstraint(id, version) {
      let data;
      try {
        data = await source.load(id, { version });
      } catch (error) {
        if (error instanceof RevisionMismatchError) return null;
        if (error instanceof BackendError && error.status === 404) return null;
        throw error;
      }
      if (!data || typeof data !== 'object') return null;
      const text = value => (typeof value === 'string' && !TextPolicy.isBlank(value) ? value : null);
      return {
        id: text(data['@id']) ?? id,
        version: text(data['pav:version']) ?? version ?? '',
        name: text(data['schema:name']) ?? '',
        description: text(data['schema:description']),
        status: text(data['bibo:status']),
        datatype: text(data._valueConstraints?.datatype),
      };
    },
    ...(open ? { openValueConstraint: open } : {}),
    async expandValueConstraint(query, signal) {
      const activeSignal = signal ?? query?.signal;
      if (!query.unsavedChanges && query.id) {
        const params = new URLSearchParams({
          limit: String(query.limit),
          offset: String(query.offset),
        });
        if (query.filter) params.set('filter', query.filter);
        if (query.activeOnly) params.set('activeOnly', 'true');
        if (query.lang) params.set('lang', query.lang);
        const { data } = await request(
          `${resourceBase}/value-constraints/${encodeURIComponent(resourcePathId(query.id))}/expand?${params}`,
          { signal: activeSignal },
        );
        return data;
      }
      if (!terminologyRoot) throw new BackendError(0);
      const resolvedValueConstraints = await resolveRulesReferences(query.valueConstraints, activeSignal);
      const body = {
        valueConstraints: resolvedValueConstraints,
        limit: query.limit,
        offset: query.offset,
        ...(query.filter ? { filter: query.filter } : {}),
        ...(query.activeOnly ? { activeOnly: true } : {}),
        ...(query.lang ? { lang: query.lang } : {}),
      };
      let response;
      try {
        response = await fetcher(`${terminologyRoot}/value-constraints/expand`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JsonSourcePolicy.stringify(body),
          signal: activeSignal,
        });
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new BackendError(0);
      }
      const text = await response.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { throw new BackendError(response.status, null, { unreadable: true }); }
      }
      if (!response.ok) throw new BackendError(response.status, data);
      return data;
    },
    async diffValueConstraints(id, againstId, lang) {
      const langQuery = typeof lang === 'string' && lang.trim() ? `&lang=${encodeURIComponent(lang.trim())}` : '';
      const { data } = await request(
        `${resourceBase}/value-constraints/${encodeURIComponent(resourcePathId(id))}/diff?against=${encodeURIComponent(resourceSelector(againstId))}${langQuery}`,
      );
      return data;
    },
  };
}

/** Storage requires explicit empty provenance on new artifacts; the server owns its values. */
export function storageArtifact(source, creating = false) {
  const result = JsonSourcePolicy.clone(source);
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
    if (types.some(type => /^https:\/\/schema\.metadatacenter\.org\/core\/(Template|TemplateElement|TemplateField|StaticTemplateField)$/.test(type))) {
      for (const key of ['pav:createdOn', 'pav:createdBy', 'pav:lastUpdatedOn', 'oslc:modifiedBy']) {
        if (!(key in node)) node[key] = null;
      }
      if (node['schema:description'] == null) node['schema:description'] = '';
    }
    for (const child of Object.values(node.properties || {})) {
      visit(child);
      if (child?.items) visit(child.items);
    }
  }
  visit(result);
  if (creating) result['@id'] = null;
  return result;
}

/**
 * Validators belong to the loaded representation, never a URL cache. A create or a new version is sent
 * under the identity `identity()` gives, so that a lost answer can be settled by reading that identity
 * and a retry under it cannot store a second artifact. While the deployment's base is unknown there is
 * none, and the server mints the identity instead.
 */
export async function saveArtifact({ request, base, route, artifact, etag, folderId, confirmVersion, detachBindings = false, stillCurrent = () => true, onWrite = () => {},
  identity = () => mintIdentity(route.collection) }) {
  const name = artifact?.['schema:name'];
  if (typeof name !== 'string' || TextPolicy.isBlank(name)) {
    const keyKind = route.kind === 'value-constraint' ? 'valueConstraint' : route.kind;
    throw new Error(t(`Error.NameRequired.${keyKind}`));
  }
  artifact = storageArtifact(artifact, !route.id);
  const url = `${base}/${route.collection}`;
  const current = () => { if (!stillCurrent()) throw new Error(t('Error.DocumentChanged')); };
  // Assessments do not write. Record only the operation that may store an artifact, with the identity
  // it creates, so a failed assessment can be retried while a lost create response cannot create a duplicate.
  const write = async (url, options, operation = 'update', id = null) => {
    // Validate the complete final body after retention, storage preparation and identity assignment.
    // The validator reads its own copy. Neither a late verdict nor a mutated request may authorize
    // a different document. No write is journaled until this read-only check has passed.
    const body = JsonSourcePolicy.clone(options.body);
    const serialized = JsonSourcePolicy.stringify(body);
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new BackendError(504, {message: t('Error.ValidationTimedOut')}));
      }, 30000);
    });
    let report;
    try {
      ({data: report} = await Promise.race([request(`${base}/artifact-validations/${route.kind}`, {
        method: 'POST', body: JsonSourcePolicy.clone(body), signal: controller.signal,
      }), deadline]));
    } catch (error) {
      if (controller.signal.aborted) throw new BackendError(504, {message: t('Error.ValidationTimedOut')});
      throw error;
    } finally { clearTimeout(timer); }
    current();
    if (serialized !== JsonSourcePolicy.stringify(options.body)) throw new Error(t('Error.DocumentChanged'));
    if (typeof report?.canSave !== 'boolean' || !Array.isArray(report.errors) || !Array.isArray(report.warnings) ||
        [...report.errors, ...report.warnings].some(issue => !issue || typeof issue.message !== 'string'))
      throw new BackendError(502, {message: t('Error.InvalidValidation')});
    if (!report.canSave || report.errors.length)
      throw new BackendError(400, {message: t('Error.ValidationFailed'), validationReport: report});
    const { envelope, ...sent } = options;
    onWrite({ createsIdentity: operation !== 'update', operation, identity: id, body: JsonSourcePolicy.clone(body) });
    // A command that takes the artifact among its inputs receives the validated document inside them.
    return request(url, { ...sent, body: envelope ? envelope(body) : body });
  };
  current();
  if (!route.id) {
    if (!folderId) throw new Error(t('Error.NoFolder'));
    const folder = new URLSearchParams({ folder_id: resourceSelector(folderId) });
    const id = identity();
    if (!id) return write(`${url}?${folder}`, { method: 'POST', body: artifact }, 'create');
    artifact['@id'] = id;
    return write(`${url}/${encodeURIComponent(resourcePathId(id))}?${folder}`, { method: 'PUT', body: artifact }, 'create', id);
  }
  if (!etag) throw new Error(t('Error.NoValidator'));
  artifact['@id'] = route.id; // Resolved from the loaded document, never from a short browser address.
  const encodedId = encodeURIComponent(resourcePathId(route.id));
  if (route.kind === 'template') {
    const { data: impact } = await request(`${base}/template-update-checks/${encodedId}`, { method: 'POST', body: artifact });
    current();
    if (!impact || typeof impact.canBeUpdated !== 'boolean' ||
        (impact.numberOfInstances != null && (!Number.isSafeInteger(impact.numberOfInstances) || impact.numberOfInstances < 0)) ||
        (impact.oldVersion != null && typeof impact.oldVersion !== 'string')) throw new Error(t('Error.InvalidImpact'));
    if (!impact.canBeUpdated) {
      if (!await confirmVersion(impact)) return null;
      current();
      const draft = identity();
      const envelope = template => (draft ? { template, draftId: draft } : { template });
      return write(`${base}/template-drafts/${encodedId}`, { method: 'POST', body: artifact, etag, envelope }, 'version', draft);
    }
  }
  const detachQuery = detachBindings && route.kind !== 'value-constraint' ? '?detach_bindings=true' : '';
  return write(`${url}/${encodedId}${detachQuery}`, { method: 'PUT', body: artifact, etag });
}
