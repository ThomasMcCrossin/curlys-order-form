export const OPS_REQUEST_OBSERVATIONS_PATH = "/api/v1/ops/request-observations";
export const OPS_SCHEMA_VERSION = "order_form_request_observations/v1";
export const ALLOWED_OPS_STORE = "curlys-sports-supplements.myshopify.com";
export const OPS_AUTH_AUDIENCE = "curlys-order-form:ops-request-observations:v1";
export const OPS_AUTH_SCOPE = "ops:request-observations:read";

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 250;
const DEFAULT_MAX_SHOPIFY_PAGES = 40;
const MAX_SHOPIFY_PAGES_CEILING = 200;
const DEFAULT_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const MAX_SNAPSHOT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_SNAPSHOTS = 16;
const MAX_SNAPSHOTS_CEILING = 64;
const DEFAULT_SHOPIFY_API_VERSION = "2026-07";

const ALLOWED_QUERY_PARAMS = new Set(["cursor", "limit", "store"]);
const CURSOR_KEY_DOMAIN = "curlys-order-form:ops-request-observations:cursor:v1:";
const WWW_AUTHENTICATE_HEADER =
  `Bearer realm="curlys-order-form-ops", scope="${OPS_AUTH_SCOPE}"`;

const OPS_SNAPSHOT_CACHE = new Map();

class OpsEndpointError extends Error {
  constructor(status, errorCode, message, extraHeaders = {}) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
    this.extraHeaders = extraHeaders;
  }
}

export function resetOpsObservationSnapshotCache() {
  OPS_SNAPSHOT_CACHE.clear();
}

export function getOpsObservationSnapshotCacheForTest() {
  return OPS_SNAPSHOT_CACHE;
}

export async function handleOpsRequestObservations(request, env) {
  try {
    if (request.method !== "GET") {
      return opsError(
        405,
        "method_not_allowed",
        "Only GET is allowed for Ops request observations.",
        { Allow: "GET" }
      );
    }

    const authError = await verifyOpsServiceAuth(request, env);
    if (authError) return authError;

    const url = new URL(request.url);
    const storeError = verifyOpsStore(url, env);
    if (storeError) return storeError;

    const params = parseOpsQueryParams(url);
    const nowMs = Date.now();

    if (params.cursor !== null) {
      return await serveContinuationPage(env, params.cursor, params.limit, nowMs);
    }

    return await openObservationPage(env, params.limit ?? DEFAULT_PAGE_LIMIT, nowMs);
  } catch (err) {
    if (err instanceof OpsEndpointError) {
      return opsError(err.status, err.errorCode, err.message, err.extraHeaders);
    }
    console.error(JSON.stringify({
      event: "ops_request_observations_error",
      error_code: "internal_error",
      status: 500
    }));
    return opsError(
      500,
      "internal_error",
      "Unable to complete Ops request observation."
    );
  }
}

function opsJson(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Pragma": "no-cache",
      "Vary": "Authorization",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });
}

function opsError(status, errorCode, message, extraHeaders = {}) {
  return opsJson({
    ok: false,
    schema_version: OPS_SCHEMA_VERSION,
    error_code: errorCode,
    error: message,
    complete: false
  }, status, extraHeaders);
}

async function verifyOpsServiceAuth(request, env) {
  const expectedToken = String(env?.OPS_REQUEST_OBSERVATIONS_TOKEN || "").trim();
  if (!expectedToken) {
    return opsError(
      503,
      "service_unconfigured",
      "Ops observation service credential is not configured."
    );
  }

  const rawAuth = String(request.headers.get("Authorization") || "").trim();
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(rawAuth);
  if (!match) {
    return opsError(
      401,
      "unauthorized",
      "Missing or invalid Ops bearer credential.",
      { "WWW-Authenticate": WWW_AUTHENTICATE_HEADER }
    );
  }

  const providedToken = match[1];
  const valid = await timingSafeEqualStrings(providedToken, expectedToken);
  if (!valid) {
    return opsError(
      401,
      "unauthorized",
      "Invalid Ops bearer credential.",
      { "WWW-Authenticate": WWW_AUTHENTICATE_HEADER }
    );
  }

  const requestedAudience = String(request.headers.get("X-Ops-Audience") || "").trim();
  if (requestedAudience && requestedAudience !== OPS_AUTH_AUDIENCE) {
    return opsError(
      403,
      "insufficient_scope",
      "Requested authentication audience does not match this endpoint."
    );
  }

  const requestedScope = String(request.headers.get("X-Ops-Scope") || "").trim();
  if (requestedScope && requestedScope !== OPS_AUTH_SCOPE) {
    return opsError(
      403,
      "insufficient_scope",
      "Requested authentication scope does not match this endpoint."
    );
  }

  return null;
}

function verifyOpsStore(url, env) {
  const configuredStore = String(env?.SHOPIFY_STORE || "").trim().toLowerCase();
  if (configuredStore !== ALLOWED_OPS_STORE) {
    return opsError(
      403,
      "store_not_allowed",
      "Configured store is not authorized for Ops request observations."
    );
  }

  if (url.searchParams.has("store")) {
    const requestedStores = url.searchParams.getAll("store");
    if (requestedStores.length !== 1) {
      return opsError(400, "invalid_query_param", "Duplicate store query parameter.");
    }
    const requestedStore = String(requestedStores[0] || "").trim().toLowerCase();
    if (requestedStore !== ALLOWED_OPS_STORE) {
      return opsError(
        403,
        "store_not_allowed",
        "Requested store is not authorized for Ops request observations."
      );
    }
  }

  return null;
}

function parseOpsQueryParams(url) {
  const seenKeys = new Set();
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_QUERY_PARAMS.has(key)) {
      throw new OpsEndpointError(
        400,
        "invalid_query_param",
        `Unsupported query parameter: ${key}.`
      );
    }
    if (seenKeys.has(key)) {
      throw new OpsEndpointError(
        400,
        "invalid_query_param",
        `Duplicate query parameter: ${key}.`
      );
    }
    seenKeys.add(key);
  }

  let limit = null;
  if (url.searchParams.has("limit")) {
    const rawLimit = String(url.searchParams.get("limit") || "").trim();
    if (!/^\d+$/.test(rawLimit)) {
      throw new OpsEndpointError(
        400,
        "invalid_query_param",
        `Query parameter limit must be an integer between 1 and ${MAX_PAGE_LIMIT}.`
      );
    }
    const parsedLimit = Number(rawLimit);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_PAGE_LIMIT) {
      throw new OpsEndpointError(
        400,
        "invalid_query_param",
        `Query parameter limit must be an integer between 1 and ${MAX_PAGE_LIMIT}.`
      );
    }
    limit = parsedLimit;
  }

  let cursor = null;
  if (url.searchParams.has("cursor")) {
    const rawCursor = String(url.searchParams.get("cursor") || "").trim();
    if (!rawCursor) {
      throw new OpsEndpointError(400, "invalid_cursor", "Cursor parameter must not be empty.");
    }
    cursor = rawCursor;
  }

  return { cursor, limit };
}

async function openObservationPage(env, limit, nowMs) {
  const adminToken = String(env?.SHOPIFY_ADMIN_TOKEN || "").trim();
  if (!adminToken) {
    throw new OpsEndpointError(
      503,
      "shopify_unconfigured",
      "Shopify Admin API credential is not configured."
    );
  }

  const observedAt = new Date(nowMs).toISOString();
  const observationId = `obs_${crypto.randomUUID()}`;

  const allOpenDrafts = await fetchAllOpenShopifyDrafts(env, adminToken);
  const scopedDrafts = allOpenDrafts.filter(isScopedOpenRequestDraft);

  const variantIds = collectCatalogVariantIds(scopedDrafts);
  const variantDetailsMap = await fetchOpsVariantDetailsMap(env, adminToken, variantIds);

  const observedDate = new Date(nowMs);
  const requests = scopedDrafts
    .map(draft => normalizeObservedDraft(draft, variantDetailsMap, observedDate))
    .sort(compareObservedRequests);

  const snapshotSha256 = await sha256Hex(JSON.stringify(requests));
  const pageRequests = requests.slice(0, limit);
  const hasMore = pageRequests.length < requests.length;

  let nextCursor = null;
  if (hasMore) {
    const ttlMs = parseBoundedInt(
      env?.OPS_OBSERVATION_SNAPSHOT_TTL_MS,
      1,
      MAX_SNAPSHOT_TTL_MS,
      DEFAULT_SNAPSHOT_TTL_MS
    );
    const maxSnapshots = parseBoundedInt(
      env?.OPS_OBSERVATION_MAX_SNAPSHOTS,
      1,
      MAX_SNAPSHOTS_CEILING,
      DEFAULT_MAX_SNAPSHOTS
    );
    const expiresAtMs = nowMs + ttlMs;

    storeSnapshot({
      observationId,
      store: ALLOWED_OPS_STORE,
      audience: OPS_AUTH_AUDIENCE,
      scope: OPS_AUTH_SCOPE,
      observedAt,
      totalCount: requests.length,
      snapshotSha256,
      expiresAtMs,
      requests
    }, nowMs, maxSnapshots);

    nextCursor = await signCursor(env, {
      v: 1,
      aud: OPS_AUTH_AUDIENCE,
      scope: OPS_AUTH_SCOPE,
      store: ALLOWED_OPS_STORE,
      obs: observationId,
      at: observedAt,
      off: pageRequests.length,
      lim: limit,
      tot: requests.length,
      sha: snapshotSha256,
      exp: expiresAtMs
    });
  }

  return opsJson({
    schema_version: OPS_SCHEMA_VERSION,
    store: ALLOWED_OPS_STORE,
    observation_id: observationId,
    observed_at: observedAt,
    requests: pageRequests,
    next_cursor: nextCursor,
    complete: !hasMore
  }, 200);
}

async function serveContinuationPage(env, cursorToken, requestedLimit, nowMs) {
  const payload = await verifyCursor(env, cursorToken);

  if (
    payload.aud !== OPS_AUTH_AUDIENCE
    || payload.scope !== OPS_AUTH_SCOPE
    || payload.store !== ALLOWED_OPS_STORE
  ) {
    throw new OpsEndpointError(
      403,
      "cursor_mismatch",
      "Cursor is not bound to this store, audience, and scope."
    );
  }

  if (requestedLimit !== null && requestedLimit !== payload.lim) {
    throw new OpsEndpointError(
      400,
      "cursor_mismatch",
      "Continuation limit does not match the cursor page size."
    );
  }

  if (nowMs > payload.exp) {
    throw new OpsEndpointError(
      410,
      "cursor_expired",
      "Observation cursor has expired; open a new observation."
    );
  }

  pruneExpiredSnapshots(nowMs);
  const snapshot = OPS_SNAPSHOT_CACHE.get(payload.obs);
  if (!snapshot || nowMs > snapshot.expiresAtMs) {
    OPS_SNAPSHOT_CACHE.delete(payload.obs);
    throw new OpsEndpointError(
      410,
      "cursor_expired",
      "Observation snapshot is no longer available; open a new observation."
    );
  }

  if (
    snapshot.store !== payload.store
    || snapshot.audience !== payload.aud
    || snapshot.scope !== payload.scope
    || snapshot.observedAt !== payload.at
    || snapshot.totalCount !== payload.tot
    || snapshot.snapshotSha256 !== payload.sha
  ) {
    throw new OpsEndpointError(
      409,
      "inconsistent_observation",
      "Observation snapshot state does not match the cursor."
    );
  }

  if (payload.off < 1 || payload.off >= snapshot.requests.length) {
    throw new OpsEndpointError(
      400,
      "invalid_cursor",
      "Cursor offset is out of range for this observation."
    );
  }

  const pageRequests = snapshot.requests.slice(payload.off, payload.off + payload.lim);
  const nextOffset = payload.off + pageRequests.length;
  const hasMore = nextOffset < snapshot.requests.length;

  let nextCursor = null;
  if (hasMore) {
    nextCursor = await signCursor(env, {
      v: 1,
      aud: payload.aud,
      scope: payload.scope,
      store: payload.store,
      obs: payload.obs,
      at: payload.at,
      off: nextOffset,
      lim: payload.lim,
      tot: payload.tot,
      sha: payload.sha,
      exp: payload.exp
    });
  }

  return opsJson({
    schema_version: OPS_SCHEMA_VERSION,
    store: snapshot.store,
    observation_id: snapshot.observationId,
    observed_at: snapshot.observedAt,
    requests: pageRequests,
    next_cursor: nextCursor,
    complete: !hasMore
  }, 200);
}

function storeSnapshot(snapshot, nowMs, maxSnapshots) {
  pruneExpiredSnapshots(nowMs);
  while (OPS_SNAPSHOT_CACHE.size >= maxSnapshots) {
    const oldestKey = OPS_SNAPSHOT_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    OPS_SNAPSHOT_CACHE.delete(oldestKey);
  }
  OPS_SNAPSHOT_CACHE.set(snapshot.observationId, snapshot);
}

function pruneExpiredSnapshots(nowMs) {
  for (const [key, snapshot] of OPS_SNAPSHOT_CACHE.entries()) {
    if (nowMs > snapshot.expiresAtMs) {
      OPS_SNAPSHOT_CACHE.delete(key);
    }
  }
}

function resolveShopifyApiVersion(env) {
  const version = String(env?.SHOPIFY_API_VERSION || DEFAULT_SHOPIFY_API_VERSION).trim();
  if (!/^(?:\d{4}-\d{2}|unstable)$/.test(version)) {
    throw new OpsEndpointError(
      503,
      "shopify_unconfigured",
      "Configured Shopify API version is invalid."
    );
  }
  return version;
}

function shopifyAdminBaseForOps(env) {
  const version = resolveShopifyApiVersion(env);
  return {
    version,
    baseUrl: `https://${ALLOWED_OPS_STORE}/admin/api/${version}`
  };
}

async function fetchAllOpenShopifyDrafts(env, adminToken) {
  const maxPages = parseBoundedInt(
    env?.OPS_OBSERVATION_MAX_SHOPIFY_PAGES,
    1,
    MAX_SHOPIFY_PAGES_CEILING,
    DEFAULT_MAX_SHOPIFY_PAGES
  );
  const { version, baseUrl } = shopifyAdminBaseForOps(env);
  const drafts = [];
  const seenUrls = new Set();
  const seenDraftIds = new Set();
  let nextUrl = `${baseUrl}/draft_orders.json?status=open&limit=250`;
  let pages = 0;

  while (nextUrl && pages < maxPages) {
    if (seenUrls.has(nextUrl)) {
      throw new OpsEndpointError(
        409,
        "inconsistent_observation",
        "Shopify pagination returned a repeated continuation URL."
      );
    }
    seenUrls.add(nextUrl);
    pages++;

    let response;
    try {
      response = await fetch(nextUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "X-Shopify-Access-Token": adminToken,
          "Content-Type": "application/json"
        }
      });
    } catch {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Failed to read open draft orders from Shopify."
      );
    }

    if (!response.ok) {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        `Shopify draft order read failed with HTTP ${response.status}.`
      );
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Shopify returned a non-JSON draft order response."
      );
    }

    if (!Array.isArray(data?.draft_orders)) {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Shopify returned a malformed draft order payload."
      );
    }

    for (const draft of data.draft_orders) {
      const identity = extractDraftIdentity(draft);
      if (!identity) {
        throw new OpsEndpointError(
          409,
          "inconsistent_observation",
          "Shopify returned a draft order without a valid DraftOrder ID."
        );
      }
      if (seenDraftIds.has(identity.gid)) {
        throw new OpsEndpointError(
          409,
          "inconsistent_observation",
          "Duplicate draft order encountered across Shopify pagination pages."
        );
      }
      seenDraftIds.add(identity.gid);
      drafts.push(draft);
    }

    const rawNextUrl = nextUrlFromLinkHeader(response.headers.get("Link"));
    if (rawNextUrl) {
      validateUpstreamPaginationUrl(rawNextUrl, version);
    }
    nextUrl = rawNextUrl;
  }

  if (nextUrl) {
    throw new OpsEndpointError(
      502,
      "upstream_pagination_cap_exceeded",
      "Open draft order enumeration exceeded the upstream pagination cap."
    );
  }

  return drafts;
}

function validateUpstreamPaginationUrl(rawUrl, expectedVersion) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OpsEndpointError(
      409,
      "inconsistent_observation",
      "Shopify pagination returned a malformed continuation URL."
    );
  }
  if (
    parsed.origin !== `https://${ALLOWED_OPS_STORE}`
    || parsed.username
    || parsed.password
    || parsed.port
    || parsed.pathname !== `/admin/api/${expectedVersion}/draft_orders.json`
    || !trimOrNull(parsed.searchParams.get("page_info"))
  ) {
    throw new OpsEndpointError(
      409,
      "inconsistent_observation",
      "Shopify pagination returned a continuation URL outside the authorized draft orders endpoint."
    );
  }
}

async function fetchOpsVariantDetailsMap(env, adminToken, variantIds) {
  const detailsMap = new Map();
  if (!variantIds.length) return detailsMap;

  const { baseUrl } = shopifyAdminBaseForOps(env);
  const endpoint = `${baseUrl}/graphql.json`;
  const query = `
    query($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          legacyResourceId
          sku
          barcode
          title
          inventoryItem {
            id
            legacyResourceId
          }
          product {
            id
            legacyResourceId
            title
            vendor
          }
        }
      }
    }
  `;

  for (let i = 0; i < variantIds.length; i += 100) {
    const chunk = variantIds.slice(i, i + 100);
    const gids = chunk.map(id => `gid://shopify/ProductVariant/${id}`);

    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          "X-Shopify-Access-Token": adminToken,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ query, variables: { ids: gids } })
      });
    } catch {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Failed to enrich catalog variants from Shopify."
      );
    }

    if (!response.ok) {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        `Shopify catalog enrichment failed with HTTP ${response.status}.`
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Shopify catalog enrichment returned a non-JSON response."
      );
    }

    const hasGraphQLErrors = Array.isArray(payload?.errors)
      ? payload.errors.length > 0
      : Boolean(payload?.errors);
    if (hasGraphQLErrors) {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Shopify catalog enrichment returned GraphQL errors."
      );
    }

    const nodes = payload?.data?.nodes;
    if (!Array.isArray(nodes)) {
      throw new OpsEndpointError(
        502,
        "shopify_upstream_error",
        "Shopify catalog enrichment returned a malformed nodes payload."
      );
    }

    for (const node of nodes) {
      if (!node) continue;
      const variantIdentity = extractTypedIdentity(
        node.id,
        node.legacyResourceId,
        "ProductVariant"
      );
      if (!variantIdentity) continue;

      const productIdentity = extractTypedIdentity(
        node.product?.id,
        node.product?.legacyResourceId,
        "Product"
      );
      const inventoryIdentity = extractTypedIdentity(
        node.inventoryItem?.id,
        node.inventoryItem?.legacyResourceId,
        "InventoryItem"
      );

      detailsMap.set(variantIdentity.legacyId, {
        variantGid: variantIdentity.gid,
        variantId: variantIdentity.legacyId,
        productGid: productIdentity?.gid ?? null,
        productId: productIdentity?.legacyId ?? null,
        inventoryItemGid: inventoryIdentity?.gid ?? null,
        inventoryItemId: inventoryIdentity?.legacyId ?? null,
        productTitle: trimOrNull(node.product?.title),
        variantTitle: normalizeVariantTitle(node.title),
        sku: trimOrNull(node.sku),
        barcode: trimOrNull(node.barcode),
        vendor: trimOrNull(node.product?.vendor)
      });
    }
  }

  return detailsMap;
}

function isScopedOpenRequestDraft(draft) {
  const sourceStatus = String(draft?.status ?? "open").trim().toLowerCase();
  if (sourceStatus !== "open") return false;
  if (draft?.completed_at) return false;

  const tags = parseTags(draft?.tags);
  const lowerTags = new Set(tags.map(tag => tag.toLowerCase()));
  if (!lowerTags.has("order-request")) return false;
  return lowerTags.has("pending") || lowerTags.has("ready");
}

function collectCatalogVariantIds(drafts) {
  const uniqueIds = new Set();
  for (const draft of drafts) {
    const lineItems = Array.isArray(draft?.line_items) ? draft.line_items : [];
    for (const lineItem of lineItems) {
      if (isCustomSourceLine(lineItem)) continue;
      const variantIdentity = extractTypedIdentity(
        lineItem?.variant_admin_graphql_api_id,
        lineItem?.variant_id ?? lineItem?.variantId,
        "ProductVariant"
      );
      if (variantIdentity) uniqueIds.add(variantIdentity.legacyId);
    }
  }
  return Array.from(uniqueIds);
}

function normalizeObservedDraft(draft, variantDetailsMap, observedDate) {
  const draftIdentity = extractDraftIdentity(draft);
  const sourceTags = parseTags(draft?.tags);
  const lowerTags = new Set(sourceTags.map(tag => tag.toLowerCase()));
  const requestStatus = lowerTags.has("ready") ? "ready" : "pending";
  const sourceStatus = String(draft?.status ?? "open").trim().toLowerCase() || "open";

  const noteAttributes = normalizeNoteAttributes(draft?.note_attributes);
  const note = firstNonEmptyString(
    getNoteAttribute(noteAttributes, "Note"),
    draft?.note
  );

  const orderIdentity = extractTypedIdentity(
    draft?.order_admin_graphql_api_id,
    draft?.order_id,
    "Order"
  );

  const customerIdentity = extractTypedIdentity(
    draft?.customer?.admin_graphql_api_id,
    draft?.customer?.id,
    "Customer"
  );
  const firstName = trimOrNull(draft?.customer?.first_name);
  const lastName = trimOrNull(draft?.customer?.last_name);
  const joinedName = trimOrNull([firstName, lastName].filter(Boolean).join(" "));
  const customerName = joinedName ?? trimOrNull(draft?.customer?.name);
  const customerEmail = firstNonEmptyString(
    draft?.customer?.email,
    draft?.email,
    getNoteAttribute(noteAttributes, "Customer Email")
  );
  const customerPhone = firstNonEmptyString(
    draft?.customer?.phone,
    getNoteAttribute(noteAttributes, "Customer Phone")
  );

  const muted = lowerTags.has("reminder-muted");
  const mutedAt = toUtcIsoOrNull(getNoteAttribute(noteAttributes, "reminder_muted_at"));
  const mutedReason = trimOrNull(getNoteAttribute(noteAttributes, "reminder_muted_reason"));
  const snoozeDate = parseDateOrNull(getNoteAttribute(noteAttributes, "reminder_snooze_until"));
  const snoozedUntil = snoozeDate ? snoozeDate.toISOString() : null;
  const snoozed = Boolean(snoozeDate && snoozeDate.getTime() > observedDate.getTime());

  const draftCurrency = normalizeCurrency(
    draft?.currency ?? draft?.presentment_currency
  );

  const rawLines = Array.isArray(draft?.line_items) ? draft.line_items : [];
  const lines = rawLines.map(lineItem =>
    normalizeObservedLine(lineItem, variantDetailsMap, draftCurrency)
  );

  return {
    shopify_draft_order_gid: draftIdentity.gid,
    shopify_draft_order_id: draftIdentity.legacyId,
    draft_reference: trimOrNull(draft?.name) ?? `#${draftIdentity.legacyId}`,
    source_status: sourceStatus,
    request_status: requestStatus,
    source_tags: sourceTags,
    shopify_order_gid: orderIdentity?.gid ?? null,
    shopify_order_id: orderIdentity?.legacyId ?? null,
    created_at: toUtcIsoOrNull(draft?.created_at),
    updated_at: toUtcIsoOrNull(draft?.updated_at),
    currency: draftCurrency,
    customer: {
      shopify_customer_gid: customerIdentity?.gid ?? null,
      shopify_customer_id: customerIdentity?.legacyId ?? null,
      name: customerName,
      first_name: firstName,
      last_name: lastName,
      email: customerEmail,
      phone: customerPhone
    },
    note,
    note_attributes: noteAttributes,
    reminder_controls: {
      muted,
      muted_at: mutedAt,
      muted_reason: mutedReason,
      snoozed,
      snoozed_until: snoozedUntil,
      suppressed: muted || snoozed
    },
    lines
  };
}

function normalizeObservedLine(lineItem, variantDetailsMap, draftCurrency) {
  const custom = isCustomSourceLine(lineItem);
  const lineIdentity = extractLineIdentity(lineItem);
  const quantity = normalizeLineQuantity(lineItem?.quantity);
  const price = normalizeCapturedPrice(lineItem?.price);
  const currency = normalizeCurrency(lineItem?.currency) ?? draftCurrency;

  if (custom) {
    const customTitle = firstNonEmptyString(lineItem?.title, lineItem?.name);
    return {
      source_line_id: lineIdentity.sourceLineId,
      shopify_line_item_id: lineIdentity.legacyId,
      is_custom: true,
      shopify_product_gid: null,
      shopify_product_id: null,
      shopify_variant_gid: null,
      shopify_variant_id: null,
      shopify_inventory_item_gid: null,
      shopify_inventory_item_id: null,
      title: customTitle,
      variant_title: normalizeVariantTitle(lineItem?.variant_title ?? lineItem?.variantTitle),
      custom_text: customTitle,
      sku: trimOrNull(lineItem?.sku),
      barcode: trimOrNull(lineItem?.barcode),
      vendor: trimOrNull(lineItem?.vendor),
      quantity,
      price,
      currency
    };
  }

  const variantIdentity = extractTypedIdentity(
    lineItem?.variant_admin_graphql_api_id,
    lineItem?.variant_id ?? lineItem?.variantId,
    "ProductVariant"
  );
  const details = variantIdentity ? variantDetailsMap.get(variantIdentity.legacyId) : null;

  const productIdentity = extractTypedIdentity(
    lineItem?.product_admin_graphql_api_id,
    lineItem?.product_id ?? lineItem?.productId,
    "Product"
  );
  const inventoryIdentity = extractTypedIdentity(
    lineItem?.inventory_item_admin_graphql_api_id,
    lineItem?.inventory_item_id ?? lineItem?.inventoryItemId,
    "InventoryItem"
  );

  const title = firstNonEmptyString(
    lineItem?.title,
    details?.productTitle,
    lineItem?.name
  );
  const variantTitle = normalizeVariantTitle(
    lineItem?.variant_title ?? lineItem?.variantTitle
  ) ?? details?.variantTitle ?? null;

  return {
    source_line_id: lineIdentity.sourceLineId,
    shopify_line_item_id: lineIdentity.legacyId,
    is_custom: false,
    shopify_product_gid: productIdentity?.gid ?? details?.productGid ?? null,
    shopify_product_id: productIdentity?.legacyId ?? details?.productId ?? null,
    shopify_variant_gid: variantIdentity?.gid ?? details?.variantGid ?? null,
    shopify_variant_id: variantIdentity?.legacyId ?? details?.variantId ?? null,
    shopify_inventory_item_gid: inventoryIdentity?.gid ?? details?.inventoryItemGid ?? null,
    shopify_inventory_item_id: inventoryIdentity?.legacyId ?? details?.inventoryItemId ?? null,
    title,
    variant_title: variantTitle,
    custom_text: null,
    sku: firstNonEmptyString(lineItem?.sku, details?.sku),
    barcode: firstNonEmptyString(lineItem?.barcode, details?.barcode),
    vendor: firstNonEmptyString(lineItem?.vendor, details?.vendor),
    quantity,
    price,
    currency
  };
}

function isCustomSourceLine(lineItem) {
  if (lineItem?.custom === true) return true;
  if (lineItem?.custom === false) return false;
  const variantIdentity = extractTypedIdentity(
    lineItem?.variant_admin_graphql_api_id,
    lineItem?.variant_id ?? lineItem?.variantId,
    "ProductVariant"
  );
  const productIdentity = extractTypedIdentity(
    lineItem?.product_admin_graphql_api_id,
    lineItem?.product_id ?? lineItem?.productId,
    "Product"
  );
  return !variantIdentity && !productIdentity;
}

function compareObservedRequests(a, b) {
  const aTime = a.created_at ? Date.parse(a.created_at) : Number.NEGATIVE_INFINITY;
  const bTime = b.created_at ? Date.parse(b.created_at) : Number.NEGATIVE_INFINITY;
  if (aTime !== bTime) return bTime - aTime;
  if (a.shopify_draft_order_gid < b.shopify_draft_order_gid) return -1;
  if (a.shopify_draft_order_gid > b.shopify_draft_order_gid) return 1;
  return 0;
}

function extractDraftIdentity(draft) {
  return extractTypedIdentity(
    draft?.admin_graphql_api_id,
    draft?.id,
    "DraftOrder"
  );
}

function extractLineIdentity(lineItem) {
  const typed = extractTypedIdentity(
    lineItem?.admin_graphql_api_id,
    lineItem?.id,
    "DraftOrderLineItem"
  );
  if (typed) {
    return {
      sourceLineId: typed.gid,
      legacyId: typed.legacyId
    };
  }
  const rawGid = trimOrNull(lineItem?.admin_graphql_api_id);
  const rawId = trimOrNull(lineItem?.id == null ? null : String(lineItem.id));
  return {
    sourceLineId: rawGid ?? rawId ?? null,
    legacyId: null
  };
}

function extractTypedIdentity(gidValue, numericValue, resourceType) {
  const gidPattern = new RegExp(`^gid://shopify/${resourceType}/([1-9]\\d*)$`);
  const rawGid = trimOrNull(gidValue);
  let gidId = null;
  if (rawGid) {
    const match = gidPattern.exec(rawGid);
    if (!match) return null;
    gidId = match[1];
  }

  let numericId = extractNumericId(numericValue);
  if (!numericId && numericValue != null) {
    const numMatch = gidPattern.exec(String(numericValue).trim());
    if (numMatch) numericId = numMatch[1];
  }

  if (gidId && numericId && gidId !== numericId) {
    return null;
  }

  const resolvedId = gidId ?? numericId;
  if (!resolvedId) return null;

  return {
    gid: `gid://shopify/${resourceType}/${resolvedId}`,
    legacyId: resolvedId
  };
}

function extractNumericId(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  return s;
}

function parseTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) {
    return Array.from(new Set(
      tags.map(tag => String(tag || "").trim()).filter(Boolean)
    ));
  }
  return Array.from(new Set(
    String(tags)
      .split(",")
      .map(tag => tag.trim())
      .filter(Boolean)
  ));
}

function normalizeNoteAttributes(noteAttributes) {
  if (!Array.isArray(noteAttributes)) return [];
  const normalized = [];
  for (const entry of noteAttributes) {
    if (!entry || typeof entry !== "object") continue;
    const name = trimOrNull(entry.name);
    if (!name) continue;
    normalized.push({
      name,
      value: entry.value == null ? null : String(entry.value)
    });
  }
  return normalized;
}

function getNoteAttribute(noteAttributes, name) {
  if (!Array.isArray(noteAttributes)) return null;
  const found = noteAttributes.find(na => na?.name === name);
  return found?.value ?? null;
}

function normalizeVariantTitle(value) {
  const trimmed = trimOrNull(value);
  if (!trimmed || trimmed === "Default Title") return null;
  return trimmed;
}

function normalizeLineQuantity(value) {
  const num = Number(value);
  if (Number.isSafeInteger(num) && num > 0) return num;
  if (Number.isFinite(num) && num > 0 && num <= Number.MAX_SAFE_INTEGER) {
    return Math.max(1, Math.floor(num));
  }
  return 1;
}

function normalizeCapturedPrice(value) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, "");
  } else if (/^\d+,\d+$/.test(s)) {
    s = s.replace(",", ".");
  }
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return n.toFixed(2);
}

function normalizeCurrency(value) {
  const s = trimOrNull(value);
  if (!s) return null;
  return s.toUpperCase();
}

function trimOrNull(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    const trimmed = trimOrNull(value);
    if (trimmed !== null) return trimmed;
  }
  return null;
}

function parseDateOrNull(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const date = new Date(s);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function toUtcIsoOrNull(value) {
  const date = parseDateOrNull(value);
  return date ? date.toISOString() : null;
}

function parseBoundedInt(raw, min, max, fallback) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function nextUrlFromLinkHeader(linkHeader) {
  if (!linkHeader) return null;
  const raw = String(linkHeader);
  const parts = splitLinkHeaderEntries(raw);
  let matchedNext = false;

  for (const part of parts) {
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/i.exec(part);
    if (!relMatch) continue;
    const relTokens = String(relMatch[1] ?? relMatch[2] ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!relTokens.includes("next")) continue;

    matchedNext = true;
    const targetMatch = /^\s*<([^>]+)>/.exec(part);
    const target = targetMatch?.[1]?.trim() || "";
    if (!target) {
      throw new OpsEndpointError(
        409,
        "inconsistent_observation",
        "Shopify pagination returned a malformed next Link header."
      );
    }
    return target;
  }

  if (!matchedNext && /\brel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/i.test(raw)) {
    throw new OpsEndpointError(
      409,
      "inconsistent_observation",
      "Shopify pagination returned an unparseable next Link header."
    );
  }
  return null;
}

function splitLinkHeaderEntries(header) {
  const entries = [];
  let current = "";
  let inAngles = false;
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === "<" && !inQuotes) inAngles = true;
    else if (ch === ">" && !inQuotes) inAngles = false;
    else if (ch === '"' && !inAngles) inQuotes = !inQuotes;
    if (ch === "," && !inAngles && !inQuotes) {
      if (current.trim()) entries.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());
  return entries;
}

async function deriveCursorKey(env) {
  const secretSource = trimOrNull(env?.OPS_REQUEST_OBSERVATIONS_CURSOR_SECRET)
    ?? trimOrNull(env?.OPS_REQUEST_OBSERVATIONS_TOKEN);
  if (!secretSource) {
    throw new OpsEndpointError(
      503,
      "service_unconfigured",
      "Ops observation cursor signing key is not configured."
    );
  }
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${CURSOR_KEY_DOMAIN}${secretSource}`)
  );
  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

async function signCursor(env, payload) {
  const key = await deriveCursorKey(env);
  const body = toBase64Url(JSON.stringify(payload));
  const signingInput = `v1.${body}`;
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput)
  );
  const signature = bytesToBase64Url(new Uint8Array(mac));
  return `${signingInput}.${signature}`;
}

async function verifyCursor(env, token) {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token || ""));
  if (!match) {
    throw new OpsEndpointError(400, "invalid_cursor", "Malformed observation cursor.");
  }

  const [, encodedPayload, providedSig] = match;
  const key = await deriveCursorKey(env);
  const expectedMac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v1.${encodedPayload}`)
  );
  const expectedSig = bytesToBase64Url(new Uint8Array(expectedMac));
  const signatureValid = await timingSafeEqualStrings(providedSig, expectedSig);
  if (!signatureValid) {
    throw new OpsEndpointError(400, "invalid_cursor", "Invalid observation cursor signature.");
  }

  let payload;
  try {
    payload = JSON.parse(fromBase64Url(encodedPayload));
  } catch {
    throw new OpsEndpointError(400, "invalid_cursor", "Invalid observation cursor payload.");
  }

  if (
    !payload
    || typeof payload !== "object"
    || payload.v !== 1
    || typeof payload.aud !== "string"
    || typeof payload.scope !== "string"
    || typeof payload.store !== "string"
    || typeof payload.obs !== "string"
    || typeof payload.at !== "string"
    || typeof payload.sha !== "string"
    || !Number.isSafeInteger(payload.off)
    || !Number.isSafeInteger(payload.lim)
    || payload.lim < 1
    || payload.lim > MAX_PAGE_LIMIT
    || !Number.isSafeInteger(payload.tot)
    || payload.tot < 0
    || !Number.isSafeInteger(payload.exp)
  ) {
    throw new OpsEndpointError(400, "invalid_cursor", "Malformed observation cursor fields.");
  }

  return payload;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toBase64Url(text) {
  return bytesToBase64Url(new TextEncoder().encode(text));
}

function fromBase64Url(encoded) {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/")
    + "=".repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function timingSafeEqualStrings(a, b) {
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b)))
  ]);
  const aBytes = new Uint8Array(aHash);
  const bBytes = new Uint8Array(bHash);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < Math.max(aBytes.length, bBytes.length); i++) {
    diff |= (aBytes[i % aBytes.length] || 0) ^ (bBytes[i % bBytes.length] || 0);
  }
  return diff === 0;
}
