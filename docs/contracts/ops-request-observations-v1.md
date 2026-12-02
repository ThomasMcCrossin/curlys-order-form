# Ops Request Observations Producer Contract (`order_form_request_observations/v1`)

Implemented under [Order Form #5](https://github.com/ThomasMcCrossin/curlys-order-form/issues/5)
([producer handoff](https://github.com/ThomasMcCrossin/curlys-order-form/issues/5#issuecomment-7299316046))
for [Curlys Ops #588](https://github.com/ThomasMcCrossin/curlys-ops/issues/588).

## Endpoint & Access Control

- **Method & Path:** `GET /api/v1/ops/request-observations` (all other HTTP methods, including `OPTIONS`, return `405` without wildcard CORS).
- **Authentication:** `Authorization: Bearer <OPS_REQUEST_OBSERVATIONS_TOKEN>` (constant-time comparison).
  - Dedicated read-only service identity separate from staff PIN/sessions (`x-order-form-auth`), work-IP allowlist, and Shopify Flow (`x-flow-secret`).
  - Audience: `curlys-order-form:ops-request-observations:v1`; Scope: `ops:request-observations:read` (optional `X-Ops-Audience` / `X-Ops-Scope` headers must match if supplied).
  - Missing or wrong credentials fail closed (`401`, or `503` when unconfigured) **before** any Shopify read.
- **Store Guard:** Fails closed (`403 store_not_allowed`) before any Shopify read unless `SHOPIFY_STORE` (and optional `?store=` query parameter) equals `curlys-sports-supplements.myshopify.com`.
- **Response Headers:** `Content-Type: application/json; charset=utf-8`, `Cache-Control: private, no-store`, `Pragma: no-cache`, `Vary: Authorization`, `X-Content-Type-Options: nosniff`. No `Access-Control-Allow-Origin` header.
- **Logging:** Service logs never record credentials, cursor tokens, or customer payloads.

## Query Parameters

| Parameter | Rules |
| --- | --- |
| `limit` | Optional integer `1..250` (default `100`). On continuation requests, must match the cursor's page size if supplied. |
| `cursor` | Optional opaque HMAC-signed continuation token from `next_cursor`. |
| `store` | Optional store host assertion; must equal `curlys-sports-supplements.myshopify.com`. |

Unknown or duplicate query parameters return `400 invalid_query_param`.

## Success Envelope (`200 OK`)

```json
{
  "schema_version": "order_form_request_observations/v1",
  "store": "curlys-sports-supplements.myshopify.com",
  "observation_id": "obs_<uuid>",
  "observed_at": "2026-12-02T07:00:00.000Z",
  "requests": [
    {
      "shopify_draft_order_gid": "gid://shopify/DraftOrder/1001",
      "shopify_draft_order_id": "1001",
      "draft_reference": "#D1001",
      "source_status": "open",
      "request_status": "pending",
      "source_tags": ["order-request", "pending"],
      "shopify_order_gid": null,
      "shopify_order_id": null,
      "created_at": "2026-11-01T12:00:00.000Z",
      "updated_at": "2026-11-02T15:30:00.000Z",
      "currency": "CAD",
      "customer": {
        "shopify_customer_gid": "gid://shopify/Customer/501",
        "shopify_customer_id": "501",
        "name": "Alex One",
        "first_name": "Alex",
        "last_name": "One",
        "email": "alex@fixture.invalid",
        "phone": "902-555-0100"
      },
      "note": "Call when in stock",
      "note_attributes": [
        { "name": "Request Source", "value": "In-store order form" }
      ],
      "reminder_controls": {
        "muted": false,
        "muted_at": null,
        "muted_reason": null,
        "snoozed": true,
        "snoozed_until": "2026-12-15T00:00:00.000Z",
        "suppressed": true
      },
      "lines": [
        {
          "source_line_id": "gid://shopify/DraftOrderLineItem/9001",
          "shopify_line_item_id": "9001",
          "is_custom": false,
          "shopify_product_gid": "gid://shopify/Product/2001",
          "shopify_product_id": "2001",
          "shopify_variant_gid": "gid://shopify/ProductVariant/3001",
          "shopify_variant_id": "3001",
          "shopify_inventory_item_gid": "gid://shopify/InventoryItem/7001",
          "shopify_inventory_item_id": "7001",
          "title": "Fixture Protein",
          "variant_title": "Vanilla",
          "custom_text": null,
          "sku": "FIX-PRO-VAN",
          "barcode": "012345678905",
          "vendor": "Fixture Brand",
          "quantity": 2,
          "price": "59.99",
          "currency": "CAD"
        }
      ]
    }
  ],
  "next_cursor": null,
  "complete": true
}
```

### Selection & Preservation Rules

- Includes only open (`status: "open"`, no `completed_at`) drafts with exact tag token `order-request` AND exact tag token `pending` or `ready`.
- `request_status` is `"ready"` when exact tag `ready` is present, otherwise `"pending"`.
- Draft (`shopify_draft_order_gid`), line (`source_line_id`), and final Shopify Order (`shopify_order_gid`) identifiers remain separate fields.
- Custom lines (`is_custom: true`) set `custom_text` and leave `shopify_product_*`, `shopify_variant_*`, and `shopify_inventory_item_*` as `null` without guessing catalog identity.
- Unavailable fields remain `null`. Unrelated Shopify customer history is excluded.
- Disappeared drafts are simply absent from subsequent complete observations; the producer never infers fulfillment, payment, or cancellation.

## Pagination, Replay & Failure Semantics

- Opening an observation reads all scoped open Shopify drafts up to the upstream page cap, verifies no duplicate draft IDs across upstream pages, enriches catalog variants, freezes a bounded producer snapshot bound to `(observation_id, store, audience, scope, observed_at, total_count, snapshot_sha256)`, and serves deterministic pages.
- **Per-isolate snapshot cache note:** The bounded snapshot cache lives in Worker isolate memory (no KV or Durable Object binding is required). Single-page observations (`<= 250` requests) return `complete: true` directly without storing a snapshot. For multi-page observations, continuations routed to a cold isolate or after snapshot eviction fail closed with `410 cursor_expired` rather than mixing pages across separate Shopify reads; Ops consumers should prefer `limit=250` and open a fresh observation on `410`.
- A terminal page has `next_cursor: null` and `complete: true` **only** after all scoped upstream results are accounted for.
- A true empty observation returns `requests: []`, `next_cursor: null`, `complete: true`.
- Replaying a valid cursor within the snapshot TTL returns the identical page without re-reading Shopify.
- Failures return `ok: false`, `complete: false`, and an explicit `error_code` (never a partial `requests` array):
  - `400 invalid_query_param` / `invalid_cursor` / `cursor_mismatch`
  - `401 unauthorized`
  - `403 insufficient_scope` / `store_not_allowed` / `cursor_mismatch`
  - `405 method_not_allowed`
  - `409 inconsistent_observation`
  - `410 cursor_expired`
  - `502 upstream_pagination_cap_exceeded` / `shopify_upstream_error`
  - `503 service_unconfigured` / `shopify_unconfigured`

## Live Activation Prerequisites (Held Separately)

1. Provision `OPS_REQUEST_OBSERVATIONS_TOKEN` in Cloudflare Worker secrets and the matching secret in `curlys-ops` host secret helpers.
2. Deploy the Worker only after PR review and explicit operator deployment authorization.
3. Reconcile producer totals against the live staff dashboard before enabling the scheduled Ops monitor.
