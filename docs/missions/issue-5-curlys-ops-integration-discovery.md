# Curlys Order Form mission: issue #5

**Task.** Define a target-aware, minimal integration boundary between the Order
Form and Curlys Ops.

**Status.** Producer endpoint implemented on 2026-12-02 (see below); live
secret provisioning and Cloudflare deployment remain held pending PR review and
operator activation approval. Earlier discovery record (2026-10-07,
`docs/integration-curlys-ops.md`) is preserved as provenance.

**Scope.** After the target project and review path are explicitly authorized,
inspect its existing data model, API/auth boundary, deployment, and operator
workflow. Update the concept with evidence-backed ownership, identifiers,
allowed data, transport, deduplication/replay, access controls, and one bounded
read-only first-slice acceptance plan.

**Non-goals.** No runtime code, credentials, customer-data transfer, Shopify
mutation, email changes, deployment, or change to draft completion/reconciliation.
Do not assume the illustrative payload in the concept is an existing or approved
Curlys Ops contract.

**Output.** Updated concept and a concise record of target evidence, unresolved
operator decisions, and an implementation-ready acceptance packet (if the
operator approves proceeding).

**Readiness.** Owner answer `orderform5-request-visibility-v1` (2026-10-07)
chooses full captured request/customer visibility, including names and data;
the raw answer is preserved in the discovery document. Do not re-ask or strip
that context. The owner challenged the premature retention question; no horizon
was selected and no re-ask is due. Expiry remains out of scope unless a concrete
approved storage design needs it. Tom approved the dedicated read-only producer
export on 2026-11-30 (`curlys-ops#588#issuecomment-7299310444`), recorded the
producer handoff at `#5#issuecomment-7299316046`, and authorized building it on
2026-12-02; live activation remains separately gated.

**Source integration — 2026-11-08.** Fleet cleanup issue #676 explicitly authorizes
merge/deployment tonight. The retained discovery commits are integrated on top of
current `main`, without changing `public/`, `worker/` or deployment configuration;
never push the historical branch alone because its old runtime could auto-deploy.
This supersedes the historical local-only source delivery hold for this scoped
documentation integration, not the implementation or customer-data boundaries.

**Verification.** Check that all proposed interfaces are backed by target
source, that data ownership/security decisions are explicit, and that the
read-only scope does not imply cross-system writes; run `git diff --check`.

**Producer implementation — 2026-12-02.** Following Tom's Nov 30 approval
(`curlys-ops#588#issuecomment-7299310444`), the approved producer handoff
(`#5#issuecomment-7299316046`), and Tom's 2026-12-02 build authorization,
`GET /api/v1/ops/request-observations` (`order_form_request_observations/v1`)
is implemented in `worker/src/ops-request-observations.js` and documented in
[`docs/contracts/ops-request-observations-v1.md`](../contracts/ops-request-observations-v1.md).
Live secret provisioning (`OPS_REQUEST_OBSERVATIONS_TOKEN`) and Cloudflare
Worker deployment remain explicitly gated pending PR review and operator
activation approval.

**Escalation.** Stop before writing target/runtime changes if the target, owner,
access boundary, or data authority is unclear; preserve the discovery findings
and identify the exact missing decision.
