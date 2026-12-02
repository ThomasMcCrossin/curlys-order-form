import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/index.js';
import {
  ALLOWED_OPS_STORE,
  OPS_AUTH_AUDIENCE,
  OPS_AUTH_SCOPE,
  OPS_REQUEST_OBSERVATIONS_PATH,
  OPS_SCHEMA_VERSION,
  getOpsObservationSnapshotCacheForTest,
  resetOpsObservationSnapshotCache
} from '../src/ops-request-observations.js';

const OPS_TOKEN = 'fixture-ops-readonly-service-token-2026';
const BASE_ENV = {
  SHOPIFY_STORE: ALLOWED_OPS_STORE,
  SHOPIFY_ADMIN_TOKEN: 'fixture-shopify-admin-token',
  SHOPIFY_API_VERSION: '2026-07',
  ORDER_FORM_ACTION_TOKEN: btoa('1234'),
  ORDER_FORM_SESSION_SECRET: 'fixture-staff-session-secret',
  FLOW_SHARED_SECRET: 'fixture-flow-secret',
  OPS_REQUEST_OBSERVATIONS_TOKEN: OPS_TOKEN
};

function opsRequest(query = '', headers = {}, method = 'GET') {
  const qs = query ? (query.startsWith('?') ? query : `?${query}`) : '';
  return new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}${qs}`, {
    method,
    headers: {
      Authorization: `Bearer ${OPS_TOKEN}`,
      ...headers
    }
  });
}

function assertPrivateNoStoreHeaders(res) {
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('pragma'), 'no-cache');
  assert.equal(res.headers.get('vary'), 'Authorization');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
}

async function withMockFetch(handler, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers: init.headers, body });
    return handler({ url, method, init, body, calls });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function withMockClock(startMs, fn) {
  const realNow = Date.now;
  let currentMs = startMs;
  Date.now = () => currentMs;
  try {
    return await fn({
      now: () => currentMs,
      advance: deltaMs => { currentMs += deltaMs; }
    });
  } finally {
    Date.now = realNow;
  }
}

function jsonResp(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

test('auth and method guards fail closed before any Shopify read', async () => {
  resetOpsObservationSnapshotCache();
  await withMockFetch(() => {
    throw new Error('Shopify must not be called');
  }, async calls => {
    // Unconfigured service token -> 503
    const unconfigured = await worker.fetch(
      opsRequest(),
      { ...BASE_ENV, OPS_REQUEST_OBSERVATIONS_TOKEN: '' }
    );
    assert.equal(unconfigured.status, 503);
    assertPrivateNoStoreHeaders(unconfigured);
    assert.equal((await unconfigured.json()).error_code, 'service_unconfigured');

    // Missing Authorization -> 401
    const missingAuth = await worker.fetch(
      new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`),
      BASE_ENV
    );
    assert.equal(missingAuth.status, 401);
    assertPrivateNoStoreHeaders(missingAuth);
    assert.match(missingAuth.headers.get('www-authenticate') || '', /Bearer/);
    assert.equal((await missingAuth.json()).error_code, 'unauthorized');

    // Wrong bearer / non-bearer / extra tokens -> 401
    for (const authHeader of [
      'Bearer wrong-token',
      `Basic ${btoa(OPS_TOKEN)}`,
      OPS_TOKEN,
      `Bearer ${OPS_TOKEN} extra`,
      'Bearer '
    ]) {
      const res = await worker.fetch(
        new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`, {
          headers: { Authorization: authHeader }
        }),
        BASE_ENV
      );
      assert.equal(res.status, 401, `expected 401 for ${authHeader}`);
      assertPrivateNoStoreHeaders(res);
    }

    // Work IP and staff session token must NOT open the Ops route
    const loginRes = await worker.fetch(new Request('https://w.test/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.9', 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '1234' })
    }), BASE_ENV);
    const { token: staffToken } = await loginRes.json();

    const workIpRes = await worker.fetch(
      new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`, {
        headers: { 'CF-Connecting-IP': '142.177.77.123' }
      }),
      BASE_ENV
    );
    assert.equal(workIpRes.status, 401);

    const staffHeaderRes = await worker.fetch(
      new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`, {
        headers: { 'x-order-form-auth': staffToken }
      }),
      BASE_ENV
    );
    assert.equal(staffHeaderRes.status, 401);

    const staffAsBearerRes = await worker.fetch(
      new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`, {
        headers: { Authorization: `Bearer ${staffToken}` }
      }),
      BASE_ENV
    );
    assert.equal(staffAsBearerRes.status, 401);

    const flowSecretRes = await worker.fetch(
      new Request(`https://w.test${OPS_REQUEST_OBSERVATIONS_PATH}`, {
        headers: { 'x-flow-secret': BASE_ENV.FLOW_SHARED_SECRET }
      }),
      BASE_ENV
    );
    assert.equal(flowSecretRes.status, 401);

    // Ops service token must NOT open staff routes
    for (const [path, method] of [
      ['/api/dashboard/orders', 'GET'],
      ['/order-request', 'POST'],
      ['/api/products/search?q=protein', 'GET']
    ]) {
      const staffDenied = await worker.fetch(new Request(`https://w.test${path}`, {
        method,
        headers: {
          'CF-Connecting-IP': '203.0.113.9',
          Authorization: `Bearer ${OPS_TOKEN}`,
          'x-order-form-auth': OPS_TOKEN
        }
      }), BASE_ENV);
      assert.equal(staffDenied.status, 401, `Ops token must not open ${path}`);
    }

    // Mismatched explicit scope / audience -> 403
    const badScope = await worker.fetch(
      opsRequest('', { 'X-Ops-Scope': 'staff:write' }),
      BASE_ENV
    );
    assert.equal(badScope.status, 403);
    assert.equal((await badScope.json()).error_code, 'insufficient_scope');

    const badAudience = await worker.fetch(
      opsRequest('', { 'X-Ops-Audience': 'curlys-order-form:staff' }),
      BASE_ENV
    );
    assert.equal(badAudience.status, 403);
    assert.equal((await badAudience.json()).error_code, 'insufficient_scope');

    // Non-GET methods (including OPTIONS) -> 405 with no CORS wildcard
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await worker.fetch(opsRequest('', {}, method), BASE_ENV);
      assert.equal(res.status, 405, `expected 405 for ${method}`);
      assert.equal(res.headers.get('allow'), 'GET');
      assertPrivateNoStoreHeaders(res);
      assert.equal((await res.json()).error_code, 'method_not_allowed');
    }

    assert.equal(calls.length, 0);
  });
});

test('wrong store and invalid query parameters fail closed before any Shopify read', async () => {
  resetOpsObservationSnapshotCache();
  await withMockFetch(() => {
    throw new Error('Shopify must not be called');
  }, async calls => {
    for (const badStore of ['curlys-canteen.myshopify.com', '', 'curlys-sports-supplements.myshopify.com.evil.test']) {
      const res = await worker.fetch(opsRequest(), { ...BASE_ENV, SHOPIFY_STORE: badStore });
      assert.equal(res.status, 403);
      assertPrivateNoStoreHeaders(res);
      const body = await res.json();
      assert.equal(body.error_code, 'store_not_allowed');
      assert.equal(body.complete, false);
    }

    const badStoreParam = await worker.fetch(
      opsRequest('store=curlys-canteen.myshopify.com'),
      BASE_ENV
    );
    assert.equal(badStoreParam.status, 403);
    assert.equal((await badStoreParam.json()).error_code, 'store_not_allowed');

    for (const badQuery of [
      'status=completed',
      'limit=0',
      'limit=-1',
      'limit=251',
      'limit=abc',
      'limit=10&limit=20'
    ]) {
      const res = await worker.fetch(opsRequest(badQuery), BASE_ENV);
      assert.equal(res.status, 400, `expected 400 for ?${badQuery}`);
      assert.equal((await res.json()).error_code, 'invalid_query_param');
    }

    const emptyCursor = await worker.fetch(opsRequest('cursor='), BASE_ENV);
    assert.equal(emptyCursor.status, 400);
    assert.equal((await emptyCursor.json()).error_code, 'invalid_cursor');

    const missingShopifyToken = await worker.fetch(
      opsRequest(),
      { ...BASE_ENV, SHOPIFY_ADMIN_TOKEN: '' }
    );
    assert.equal(missingShopifyToken.status, 503);
    assert.equal((await missingShopifyToken.json()).error_code, 'shopify_unconfigured');

    assert.equal(calls.length, 0);
  });
});

test('exact token matching, full captured context, reminder controls, custom lines, and private no-PII logs', async () => {
  resetOpsObservationSnapshotCache();
  const capturedLogs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => capturedLogs.push(args.join(' '));
  console.warn = (...args) => capturedLogs.push(args.join(' '));
  console.error = (...args) => capturedLogs.push(args.join(' '));

  const fixedNowMs = Date.parse('2026-12-02T07:00:00.000Z');
  try {
    await withMockClock(fixedNowMs, async () => {
      await withMockFetch(({ url, body }) => {
        if (url.includes('/draft_orders.json')) {
          return jsonResp({
            draft_orders: [
              {
                id: 1001,
                admin_graphql_api_id: 'gid://shopify/DraftOrder/1001',
                name: '#D1001',
                status: 'open',
                tags: 'order-request, pending, VIP',
                created_at: '2026-11-20T14:30:00-04:00',
                updated_at: '2026-11-25T10:00:00Z',
                currency: 'CAD',
                order_id: null,
                note: 'Draft body note',
                note_attributes: [
                  { name: 'Request Source', value: 'In-store order form' },
                  { name: 'Note', value: 'Call when in stock' },
                  { name: 'reminder_snooze_until', value: '2026-12-10T00:00:00Z' }
                ],
                customer: {
                  id: 501,
                  admin_graphql_api_id: 'gid://shopify/Customer/501',
                  first_name: 'Alex',
                  last_name: 'Fixture',
                  email: 'alex@fixture.invalid',
                  phone: '902-555-0100',
                  orders_count: 99,
                  total_spent: '9999.00',
                  note: 'unrelated customer history'
                },
                line_items: [
                  {
                    id: 9001,
                    admin_graphql_api_id: 'gid://shopify/DraftOrderLineItem/9001',
                    product_id: 2001,
                    variant_id: 3001,
                    title: 'Fixture Protein',
                    variant_title: 'Vanilla',
                    sku: '',
                    vendor: '',
                    quantity: 2,
                    price: '59.99',
                    custom: false
                  },
                  {
                    id: 9002,
                    title: 'Special request peanut butter bar',
                    quantity: 3,
                    price: '4.5',
                    custom: true
                  },
                  {
                    title: 'Custom item without source line id or price',
                    quantity: 1,
                    price: ''
                  }
                ]
              },
              {
                id: 1002,
                name: '#D1002',
                status: 'open',
                tags: 'order-request, ready, reminder-muted, no-email',
                created_at: '2026-11-28T12:00:00Z',
                updated_at: '2026-11-29T12:00:00Z',
                currency: 'cad',
                note: 'Hold at front counter',
                note_attributes: [
                  { name: 'Customer Phone', value: '902-555-0199' },
                  { name: 'reminder_muted_at', value: '2026-11-29T11:00:00Z' },
                  { name: 'reminder_muted_reason', value: 'Customer picking up Friday' }
                ],
                customer: null,
                line_items: [
                  {
                    id: 9010,
                    variant_id: 3999,
                    title: 'Archived Supplement',
                    variant_title: 'Default Title',
                    sku: 'ARCH-1',
                    quantity: 1,
                    price: '0.00'
                  }
                ]
              },
              // Must be excluded by exact token matching or non-open status:
              { id: 2001, status: 'open', tags: 'order-request-test, pending', line_items: [] },
              { id: 2002, status: 'open', tags: 'order-request, not-pending', line_items: [] },
              { id: 2003, status: 'open', tags: 'order-request, already', line_items: [] },
              { id: 2004, status: 'open', tags: 'order-request, pending-review', line_items: [] },
              { id: 2005, status: 'completed', tags: 'order-request, pending', line_items: [] },
              { id: 2006, status: 'invoice_sent', tags: 'order-request, pending', line_items: [] },
              { id: 2007, status: 'open', completed_at: '2026-11-30T00:00:00Z', tags: 'order-request, pending', line_items: [] },
              { id: 2008, status: 'open', tags: 'pending', line_items: [] }
            ]
          });
        }

        if (url.includes('/graphql.json')) {
          assert.deepEqual(body.variables.ids, [
            'gid://shopify/ProductVariant/3001',
            'gid://shopify/ProductVariant/3999'
          ]);
          return jsonResp({
            data: {
              nodes: [
                {
                  id: 'gid://shopify/ProductVariant/3001',
                  legacyResourceId: '3001',
                  sku: 'FIX-PRO-VAN',
                  barcode: '012345678905',
                  title: 'Vanilla',
                  displayName: 'Fixture Protein - Vanilla',
                  inventoryItem: {
                    id: 'gid://shopify/InventoryItem/7001',
                    legacyResourceId: '7001'
                  },
                  product: {
                    id: 'gid://shopify/Product/2001',
                    legacyResourceId: '2001',
                    title: 'Fixture Protein',
                    vendor: 'Fixture Brand'
                  }
                },
                null // Variant 3999 deleted in catalog -> unavailable fields stay null
              ]
            }
          });
        }

        throw new Error(`Unexpected fetch ${url}`);
      }, async () => {
        const res = await worker.fetch(
          opsRequest('store=curlys-sports-supplements.myshopify.com', {
            'X-Ops-Audience': OPS_AUTH_AUDIENCE,
            'X-Ops-Scope': OPS_AUTH_SCOPE
          }),
          { ...BASE_ENV, SHOPIFY_STORE: 'CURLYS-SPORTS-SUPPLEMENTS.MYSHOPIFY.COM' }
        );
        assert.equal(res.status, 200);
        assertPrivateNoStoreHeaders(res);

        const body = await res.json();
        assert.equal(body.schema_version, OPS_SCHEMA_VERSION);
        assert.equal(body.store, ALLOWED_OPS_STORE);
        assert.match(body.observation_id, /^obs_/);
        assert.equal(body.observed_at, '2026-12-02T07:00:00.000Z');
        assert.equal(body.next_cursor, null);
        assert.equal(body.complete, true);
        assert.equal(body.requests.length, 2);

        // Newest created_at first (#D1002 then #D1001)
        const [readyReq, pendingReq] = body.requests;

        assert.equal(readyReq.shopify_draft_order_gid, 'gid://shopify/DraftOrder/1002');
        assert.equal(readyReq.shopify_draft_order_id, '1002');
        assert.equal(readyReq.draft_reference, '#D1002');
        assert.equal(readyReq.source_status, 'open');
        assert.equal(readyReq.request_status, 'ready');
        assert.deepEqual(readyReq.source_tags, ['order-request', 'ready', 'reminder-muted', 'no-email']);
        assert.equal(readyReq.shopify_order_gid, null);
        assert.equal(readyReq.shopify_order_id, null);
        assert.equal(readyReq.currency, 'CAD');
        assert.deepEqual(readyReq.customer, {
          shopify_customer_gid: null,
          shopify_customer_id: null,
          name: null,
          first_name: null,
          last_name: null,
          email: null,
          phone: '902-555-0199'
        });
        assert.equal(readyReq.note, 'Hold at front counter');
        assert.deepEqual(readyReq.reminder_controls, {
          muted: true,
          muted_at: '2026-11-29T11:00:00.000Z',
          muted_reason: 'Customer picking up Friday',
          snoozed: false,
          snoozed_until: null,
          suppressed: true
        });
        assert.deepEqual(readyReq.lines, [
          {
            source_line_id: 'gid://shopify/DraftOrderLineItem/9010',
            shopify_line_item_id: '9010',
            is_custom: false,
            shopify_product_gid: null,
            shopify_product_id: null,
            shopify_variant_gid: 'gid://shopify/ProductVariant/3999',
            shopify_variant_id: '3999',
            shopify_inventory_item_gid: null,
            shopify_inventory_item_id: null,
            title: 'Archived Supplement',
            variant_title: null,
            custom_text: null,
            sku: 'ARCH-1',
            barcode: null,
            vendor: null,
            quantity: 1,
            price: '0.00',
            currency: 'CAD'
          }
        ]);

        assert.equal(pendingReq.shopify_draft_order_gid, 'gid://shopify/DraftOrder/1001');
        assert.equal(pendingReq.request_status, 'pending');
        assert.equal(pendingReq.created_at, '2026-11-20T18:30:00.000Z');
        assert.equal(pendingReq.updated_at, '2026-11-25T10:00:00.000Z');
        assert.deepEqual(pendingReq.customer, {
          shopify_customer_gid: 'gid://shopify/Customer/501',
          shopify_customer_id: '501',
          name: 'Alex Fixture',
          first_name: 'Alex',
          last_name: 'Fixture',
          email: 'alex@fixture.invalid',
          phone: '902-555-0100'
        });
        assert.equal('orders_count' in pendingReq.customer, false);
        assert.equal('total_spent' in pendingReq.customer, false);
        assert.equal(pendingReq.note, 'Call when in stock');
        assert.equal(pendingReq.note_attributes.length, 3);
        assert.deepEqual(pendingReq.reminder_controls, {
          muted: false,
          muted_at: null,
          muted_reason: null,
          snoozed: true,
          snoozed_until: '2026-12-10T00:00:00.000Z',
          suppressed: true
        });
        assert.equal(pendingReq.lines.length, 3);
        assert.deepEqual(pendingReq.lines[0], {
          source_line_id: 'gid://shopify/DraftOrderLineItem/9001',
          shopify_line_item_id: '9001',
          is_custom: false,
          shopify_product_gid: 'gid://shopify/Product/2001',
          shopify_product_id: '2001',
          shopify_variant_gid: 'gid://shopify/ProductVariant/3001',
          shopify_variant_id: '3001',
          shopify_inventory_item_gid: 'gid://shopify/InventoryItem/7001',
          shopify_inventory_item_id: '7001',
          title: 'Fixture Protein',
          variant_title: 'Vanilla',
          custom_text: null,
          sku: 'FIX-PRO-VAN',
          barcode: '012345678905',
          vendor: 'Fixture Brand',
          quantity: 2,
          price: '59.99',
          currency: 'CAD'
        });
        assert.deepEqual(pendingReq.lines[1], {
          source_line_id: 'gid://shopify/DraftOrderLineItem/9002',
          shopify_line_item_id: '9002',
          is_custom: true,
          shopify_product_gid: null,
          shopify_product_id: null,
          shopify_variant_gid: null,
          shopify_variant_id: null,
          shopify_inventory_item_gid: null,
          shopify_inventory_item_id: null,
          title: 'Special request peanut butter bar',
          variant_title: null,
          custom_text: 'Special request peanut butter bar',
          sku: null,
          barcode: null,
          vendor: null,
          quantity: 3,
          price: '4.50',
          currency: 'CAD'
        });
        assert.deepEqual(pendingReq.lines[2], {
          source_line_id: null,
          shopify_line_item_id: null,
          is_custom: true,
          shopify_product_gid: null,
          shopify_product_id: null,
          shopify_variant_gid: null,
          shopify_variant_id: null,
          shopify_inventory_item_gid: null,
          shopify_inventory_item_id: null,
          title: 'Custom item without source line id or price',
          variant_title: null,
          custom_text: 'Custom item without source line id or price',
          sku: null,
          barcode: null,
          vendor: null,
          quantity: 1,
          price: null,
          currency: 'CAD'
        });
      });
    });

    const logText = capturedLogs.join('\n');
    assert.equal(logText.includes(OPS_TOKEN), false);
    assert.equal(logText.includes('alex@fixture.invalid'), false);
    assert.equal(logText.includes('Alex Fixture'), false);
    assert.equal(logText.includes('902-555-0100'), false);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
});

test('true empty observation returns complete terminal page with zero requests', async () => {
  resetOpsObservationSnapshotCache();
  await withMockFetch(({ url }) => {
    if (url.includes('/draft_orders.json')) {
      return jsonResp({ draft_orders: [] });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }, async calls => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 200);
    assertPrivateNoStoreHeaders(res);
    const body = await res.json();
    assert.equal(body.schema_version, OPS_SCHEMA_VERSION);
    assert.equal(body.store, ALLOWED_OPS_STORE);
    assert.match(body.observation_id, /^obs_/);
    assert.ok(Number.isFinite(Date.parse(body.observed_at)));
    assert.deepEqual(body.requests, []);
    assert.equal(body.next_cursor, null);
    assert.equal(body.complete, true);
    assert.equal(calls.length, 1);
  });
});

test('multi-page Shopify enumeration and stable cursor pagination, replay, tampering, mismatch, and expiry', async () => {
  resetOpsObservationSnapshotCache();
  const makeDraft = (id, createdAt) => ({
    id,
    name: `#D${id}`,
    status: 'open',
    tags: 'order-request, pending',
    created_at: createdAt,
    updated_at: createdAt,
    currency: 'CAD',
    line_items: [{ id: id * 10, title: `Custom ${id}`, quantity: 1, price: '10.00', custom: true }]
  });

  const startMs = Date.parse('2026-12-02T08:00:00.000Z');
  await withMockClock(startMs, async clock => {
    await withMockFetch(({ url }) => {
      if (url.includes('page_info=page2')) {
        return jsonResp({
          draft_orders: [
            makeDraft(103, '2026-11-03T00:00:00Z'),
            makeDraft(104, '2026-11-04T00:00:00Z'),
            makeDraft(105, '2026-11-05T00:00:00Z')
          ]
        });
      }
      if (url.includes('/draft_orders.json')) {
        return jsonResp(
          {
            draft_orders: [
              makeDraft(101, '2026-11-01T00:00:00Z'),
              makeDraft(102, '2026-11-02T00:00:00Z')
            ]
          },
          200,
          {
            Link: `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/draft_orders.json?limit=250&page_info=page2>; rel="next"`
          }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    }, async calls => {
      const env = { ...BASE_ENV, OPS_OBSERVATION_SNAPSHOT_TTL_MS: '60000' };

      // Page 1 (limit=2): triggers 2 Shopify REST fetches (no GraphQL since all custom)
      const p1Res = await worker.fetch(opsRequest('limit=2'), env);
      assert.equal(p1Res.status, 200);
      const p1 = await p1Res.json();
      assert.equal(calls.length, 2);
      assert.equal(p1.complete, false);
      assert.ok(p1.next_cursor);
      assert.deepEqual(
        p1.requests.map(r => r.shopify_draft_order_id),
        ['105', '104']
      );

      // Page 2 via cursor: zero additional Shopify reads
      const p2Res = await worker.fetch(opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}`), env);
      assert.equal(p2Res.status, 200);
      const p2 = await p2Res.json();
      assert.equal(calls.length, 2);
      assert.equal(p2.observation_id, p1.observation_id);
      assert.equal(p2.observed_at, p1.observed_at);
      assert.equal(p2.complete, false);
      assert.ok(p2.next_cursor);
      assert.deepEqual(
        p2.requests.map(r => r.shopify_draft_order_id),
        ['103', '102']
      );

      // Replay Page 2 cursor: exact identical payload, zero Shopify reads
      const p2Replay = await (await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}&limit=2`),
        env
      )).json();
      assert.deepEqual(p2Replay, p2);
      assert.equal(calls.length, 2);

      // Mismatched limit on continuation -> 400 cursor_mismatch
      const badLimitCont = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}&limit=5`),
        env
      );
      assert.equal(badLimitCont.status, 400);
      assert.equal((await badLimitCont.json()).error_code, 'cursor_mismatch');

      // Page 3 (terminal)
      const p3Res = await worker.fetch(opsRequest(`cursor=${encodeURIComponent(p2.next_cursor)}`), env);
      assert.equal(p3Res.status, 200);
      const p3 = await p3Res.json();
      assert.equal(calls.length, 2);
      assert.equal(p3.observation_id, p1.observation_id);
      assert.equal(p3.observed_at, p1.observed_at);
      assert.equal(p3.complete, true);
      assert.equal(p3.next_cursor, null);
      assert.deepEqual(p3.requests.map(r => r.shopify_draft_order_id), ['101']);

      // Replay terminal cursor within TTL -> identical terminal page
      const p3Replay = await (await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p2.next_cursor)}`),
        env
      )).json();
      assert.deepEqual(p3Replay, p3);

      // Tampered cursor -> 400 invalid_cursor
      const tamperedCursor = `${p1.next_cursor.slice(0, -1)}${p1.next_cursor.endsWith('a') ? 'b' : 'a'}`;
      const tamperedRes = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(tamperedCursor)}`),
        env
      );
      assert.equal(tamperedRes.status, 400);
      assert.equal((await tamperedRes.json()).error_code, 'invalid_cursor');

      // Cursor after token rotation -> 400 invalid_cursor
      const rotatedRes = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}`, {
          Authorization: 'Bearer rotated-ops-token'
        }),
        { ...env, OPS_REQUEST_OBSERVATIONS_TOKEN: 'rotated-ops-token' }
      );
      assert.equal(rotatedRes.status, 400);
      assert.equal((await rotatedRes.json()).error_code, 'invalid_cursor');

      // Snapshot integrity drift -> 409 inconsistent_observation
      const cached = getOpsObservationSnapshotCacheForTest().get(p1.observation_id);
      const originalSha = cached.snapshotSha256;
      cached.snapshotSha256 = '0'.repeat(64);
      const driftRes = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}`),
        env
      );
      assert.equal(driftRes.status, 409);
      assert.equal((await driftRes.json()).error_code, 'inconsistent_observation');
      cached.snapshotSha256 = originalSha;

      // Cursor expiry -> 410 cursor_expired
      clock.advance(61000);
      const expiredRes = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}`),
        env
      );
      assert.equal(expiredRes.status, 410);
      assert.equal((await expiredRes.json()).error_code, 'cursor_expired');

      // Cache eviction (cold isolate) -> 410 cursor_expired
      clock.advance(-60000);
      resetOpsObservationSnapshotCache();
      const evictedRes = await worker.fetch(
        opsRequest(`cursor=${encodeURIComponent(p1.next_cursor)}`),
        env
      );
      assert.equal(evictedRes.status, 410);
      assert.equal((await evictedRes.json()).error_code, 'cursor_expired');
      assert.equal(calls.length, 2);
    });
  });
});

test('upstream cap, source errors, and inconsistent Shopify pagination fail explicitly without partial truncation', async () => {
  resetOpsObservationSnapshotCache();

  // 1. Upstream pagination cap reached while Link rel="next" remains
  await withMockFetch(() => jsonResp(
    { draft_orders: [{ id: 1, status: 'open', tags: 'order-request, pending', line_items: [] }] },
    200,
    { Link: `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/draft_orders.json?page_info=more>; rel="next"` }
  ), async () => {
    const res = await worker.fetch(opsRequest(), {
      ...BASE_ENV,
      OPS_OBSERVATION_MAX_SHOPIFY_PAGES: '1'
    });
    assert.equal(res.status, 502);
    assertPrivateNoStoreHeaders(res);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.complete, false);
    assert.equal(body.error_code, 'upstream_pagination_cap_exceeded');
    assert.equal('requests' in body, false);
  });

  // 2. Duplicate draft across upstream pages -> 409 inconsistent_observation
  await withMockFetch(({ url }) => {
    const dup = { id: 500, status: 'open', tags: 'order-request, pending', line_items: [] };
    if (url.includes('page_info=p2')) {
      return jsonResp({ draft_orders: [dup] });
    }
    return jsonResp(
      { draft_orders: [dup] },
      200,
      { Link: `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/draft_orders.json?page_info=p2>; rel="next"` }
    );
  }, async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error_code, 'inconsistent_observation');
    assert.equal(body.complete, false);
  });

  // 3. Foreign host Link rel="next" -> 409 inconsistent_observation
  await withMockFetch(() => jsonResp(
    { draft_orders: [{ id: 501, status: 'open', tags: 'order-request, pending', line_items: [] }] },
    200,
    { Link: '<https://evil.example/admin/api/2026-07/draft_orders.json?page_info=x>; rel="next"' }
  ), async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error_code, 'inconsistent_observation');
  });

  // 4. Conflicting draft id vs admin_graphql_api_id -> 409 inconsistent_observation
  await withMockFetch(() => jsonResp({
    draft_orders: [{
      id: 601,
      admin_graphql_api_id: 'gid://shopify/DraftOrder/602',
      status: 'open',
      tags: 'order-request, pending',
      line_items: []
    }]
  }), async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error_code, 'inconsistent_observation');
  });

  // 5. Shopify REST 500 error -> 502 shopify_upstream_error (no raw body leak)
  await withMockFetch(() => new Response('secret-customer@fixture.invalid internal trace', { status: 500 }), async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 502);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.error_code, 'shopify_upstream_error');
    assert.equal(body.complete, false);
    assert.equal(text.includes('secret-customer@fixture.invalid'), false);
  });

  // 6. Shopify network rejection -> 502 shopify_upstream_error
  await withMockFetch(() => Promise.reject(new Error('network down')), async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error_code, 'shopify_upstream_error');
  });

  // 7. GraphQL variant enrichment error -> 502 shopify_upstream_error
  await withMockFetch(({ url }) => {
    if (url.includes('/draft_orders.json')) {
      return jsonResp({
        draft_orders: [{
          id: 700,
          status: 'open',
          tags: 'order-request, pending',
          line_items: [{ id: 7001, variant_id: 8001, title: 'Protein', quantity: 1, price: '40.00' }]
        }]
      });
    }
    return jsonResp({ errors: [{ message: 'Throttled' }] });
  }, async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error_code, 'shopify_upstream_error');
    assert.equal(body.complete, false);
  });
});

test('source disappearance produces clean absence in next complete observation without inferred completion', async () => {
  resetOpsObservationSnapshotCache();
  let drafts = [
    {
      id: 801,
      name: '#D801',
      status: 'open',
      tags: 'order-request, pending',
      created_at: '2026-11-10T10:00:00Z',
      updated_at: '2026-11-10T10:00:00Z',
      currency: 'CAD',
      line_items: [{ id: 8010, title: 'Custom A', quantity: 1, price: '15.00', custom: true }]
    },
    {
      id: 802,
      name: '#D802',
      status: 'open',
      tags: 'order-request, pending',
      created_at: '2026-11-11T10:00:00Z',
      updated_at: '2026-11-11T10:00:00Z',
      currency: 'CAD',
      line_items: [{ id: 8020, title: 'Custom B', quantity: 2, price: '25.00', custom: true }]
    }
  ];

  await withMockClock(Date.parse('2026-12-02T09:00:00.000Z'), async clock => {
    await withMockFetch(() => jsonResp({ draft_orders: drafts }), async () => {
      const obs1 = await (await worker.fetch(opsRequest(), BASE_ENV)).json();
      assert.equal(obs1.complete, true);
      assert.deepEqual(obs1.requests.map(r => r.shopify_draft_order_gid), [
        'gid://shopify/DraftOrder/802',
        'gid://shopify/DraftOrder/801'
      ]);

      // Draft 802 is hard-deleted in Shopify
      drafts = [drafts[0]];
      clock.advance(60_000);

      const obs2 = await (await worker.fetch(opsRequest(), BASE_ENV)).json();
      assert.equal(obs2.complete, true);
      assert.equal(obs2.next_cursor, null);
      assert.notEqual(obs2.observation_id, obs1.observation_id);
      assert.ok(Date.parse(obs2.observed_at) > Date.parse(obs1.observed_at));
      assert.deepEqual(obs2.requests.map(r => r.shopify_draft_order_gid), [
        'gid://shopify/DraftOrder/801'
      ]);
      // Producer never fabricates fulfilled/paid/completed entries for missing drafts
      assert.equal(JSON.stringify(obs2).includes('802'), false);
    });
  });
});

test('existing form and staff dashboard continue working independently without Ops secret', async () => {
  const envWithoutOps = { ...BASE_ENV };
  delete envWithoutOps.OPS_REQUEST_OBSERVATIONS_TOKEN;

  await withMockFetch(({ url, method }) => {
    if (url.includes('/draft_orders.json') && method === 'GET') {
      return jsonResp({
        draft_orders: [{
          id: 901,
          name: '#D901',
          status: 'open',
          tags: 'order-request, pending',
          created_at: '2026-11-30T12:00:00Z',
          customer: { first_name: 'Sam', last_name: 'Buyer', email: 'sam@fixture.invalid' },
          line_items: [{ title: 'Custom Tea', quantity: 1, price: '9.99' }]
        }]
      });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  }, async () => {
    const health = await worker.fetch(new Request('https://w.test/health'), envWithoutOps);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');

    const dashboard = await worker.fetch(new Request('https://w.test/api/dashboard/orders', {
      headers: { 'CF-Connecting-IP': '142.177.77.123' }
    }), envWithoutOps);
    assert.equal(dashboard.status, 200);
    const data = await dashboard.json();
    assert.equal(data.orders.length, 1);
    assert.equal(data.orders[0].name, '#D901');
  });
});

test('review hardening: malformed Link headers, redirects, strict continuation URLs, deleted catalog variants, and edge numeric parsing', async () => {
  resetOpsObservationSnapshotCache();

  // Malformed Link rel="next" fails closed instead of silently truncating
  for (const badLink of [
    '<>; rel="next"',
    'not-angle-brackets; rel=next',
    `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/customers.json?page_info=p2>; rel="next"`,
    `<https://${ALLOWED_OPS_STORE}:8443/admin/api/2026-07/draft_orders.json?page_info=p2>; rel="next"`,
    `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/draft_orders.json?status=open>; rel="next"`
  ]) {
    await withMockFetch(() => jsonResp(
      { draft_orders: [{ id: 910, status: 'open', tags: 'order-request, pending', line_items: [] }] },
      200,
      { Link: badLink }
    ), async () => {
      const res = await worker.fetch(opsRequest(), BASE_ENV);
      assert.equal(res.status, 409, `expected 409 for Link: ${badLink}`);
      const body = await res.json();
      assert.equal(body.error_code, 'inconsistent_observation');
      assert.equal(body.complete, false);
    });
  }

  // Unquoted RFC 8288 rel=next is followed properly
  await withMockFetch(({ url, init }) => {
    assert.equal(init.redirect, 'manual');
    if (url.includes('page_info=unquoted2')) {
      return jsonResp({
        draft_orders: [{ id: 912, status: 'open', tags: 'order-request, pending', line_items: [] }]
      });
    }
    return jsonResp(
      { draft_orders: [{ id: 911, status: 'open', tags: 'order-request, pending', line_items: [] }] },
      200,
      { Link: `<https://${ALLOWED_OPS_STORE}/admin/api/2026-07/draft_orders.json?page_info=unquoted2>; rel=next` }
    );
  }, async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.complete, true);
    assert.equal(body.requests.length, 2);
  });

  // 3xx redirect fails closed without following
  await withMockFetch(({ init }) => {
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
  }, async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error_code, 'shopify_upstream_error');
  });

  // Invalid SHOPIFY_API_VERSION fails closed before fetch
  await withMockFetch(() => {
    throw new Error('Shopify must not be called');
  }, async () => {
    const res = await worker.fetch(opsRequest(), { ...BASE_ENV, SHOPIFY_API_VERSION: '../bad' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error_code, 'shopify_unconfigured');
  });

  // Deleted-variant catalog line (custom: false, variant_id: null) keeps product ID;
  // GID-only variant is enriched; fractional qty/comma price/hex price/draft.email/empty GraphQL errors handled cleanly
  await withMockFetch(({ url, init, body }) => {
    assert.equal(init.redirect, 'manual');
    if (url.includes('/draft_orders.json')) {
      return jsonResp({
        draft_orders: [{
          id: 920,
          name: '#D920',
          status: 'open',
          tags: 'order-request, pending',
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:00:00Z',
          currency: 'CAD',
          presentment_currency: 'USD',
          email: 'draft-top-level@fixture.invalid',
          customer: null,
          line_items: [
            {
              id: 9201,
              custom: false,
              product_id: 4401,
              variant_id: null,
              title: 'Discontinued Flavor',
              quantity: 0.5,
              price: '1,234.56'
            },
            {
              id: 9202,
              variant_admin_graphql_api_id: 'gid://shopify/ProductVariant/4502',
              title: 'GID Only Line',
              quantity: 2,
              price: '0x10'
            }
          ]
        }]
      });
    }
    if (url.includes('/graphql.json')) {
      assert.deepEqual(body.variables.ids, ['gid://shopify/ProductVariant/4502']);
      return jsonResp({
        errors: [],
        data: {
          nodes: [{
            id: 'gid://shopify/ProductVariant/4502',
            legacyResourceId: '4502',
            sku: 'GID-SKU',
            barcode: '000999888777',
            title: null,
            inventoryItem: { id: 'gid://shopify/InventoryItem/4602', legacyResourceId: '4602' },
            product: { id: 'gid://shopify/Product/4702', legacyResourceId: '4702', title: 'GID Product', vendor: 'GID Vendor' }
          }]
        }
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }, async () => {
    const res = await worker.fetch(opsRequest(), BASE_ENV);
    assert.equal(res.status, 200);
    const body = await res.json();
    const [req] = body.requests;
    assert.equal(req.currency, 'CAD');
    assert.equal(req.customer.email, 'draft-top-level@fixture.invalid');

    const [deletedVarLine, gidLine] = req.lines;
    assert.equal(deletedVarLine.is_custom, false);
    assert.equal(deletedVarLine.shopify_product_gid, 'gid://shopify/Product/4401');
    assert.equal(deletedVarLine.shopify_product_id, '4401');
    assert.equal(deletedVarLine.shopify_variant_gid, null);
    assert.equal(deletedVarLine.custom_text, null);
    assert.equal(deletedVarLine.quantity, 1);
    assert.equal(deletedVarLine.price, '1234.56');

    assert.equal(gidLine.is_custom, false);
    assert.equal(gidLine.shopify_variant_gid, 'gid://shopify/ProductVariant/4502');
    assert.equal(gidLine.shopify_inventory_item_gid, 'gid://shopify/InventoryItem/4602');
    assert.equal(gidLine.variant_title, null);
    assert.equal(gidLine.sku, 'GID-SKU');
    assert.equal(gidLine.barcode, '000999888777');
    assert.equal(gidLine.price, null);
  });
});
