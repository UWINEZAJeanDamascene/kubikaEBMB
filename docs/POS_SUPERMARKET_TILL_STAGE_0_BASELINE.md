# Supermarket POS Till — Stage 0 Baseline and Design

## Status

**Stage 0 is complete and approved. Stage 1 is implemented. Stage 2 remains in progress pending Prisma client generation/migration and authenticated runtime checks. Stage 3 basket, quote, discount/approval, and tracked-stock checks are implemented with focused tests; Stage 3 remains in progress pending authenticated browser E2E.** The source inventory, user journeys, contract matrix, and wireframe are recorded below. The user approved the proposed design and resolved the workflow choices. The checked-out source tree is authoritative; a live visual E2E run is still needed to verify the browser is served from that tree.

This document records the checked source tree, not an assumption that an older development bundle or screenshot matches it.

## 1. Verified current-state inventory

| Area | Current evidence | Stage 0 finding |
|---|---|---|
| Frontend routes | `App.tsx` registers `/pos/auth` and `/pos/till`; `/pos/till` renders `SalesLegacyPage` inside `PosTillLayout`. | No dedicated Supermarket route or page exists in the checked source. |
| Navigation | The POS Till sidebar links to `/pos/till` and `/pos/auth`. | No Supermarket-specific navigation entry exists. |
| Domain backend | POS routes have explicit restaurant and pharmacy register guards and domain controllers. | No Supermarket controller, route, feature service, or feature registry was found. |
| Till type settings | System till types can include configured profile keys. | A `supermarket` profile key selects settings only; it does not add domain behavior or access control. |
| Session and shift | Shared POS device binding, cashier PIN session, shift, cash movement, and report services exist. | Reuse the shared lifecycle; do not make a new auth, shift, or financial ledger. |
| Catalog | `GET /api/sales-legacy/products` is protected by ERP authentication and catalog permission. The controller filters by company and validates a requested warehouse belongs to that company and is active. | The route does not require an active POS session or bind the requested warehouse to the register's assigned location. Do not expose an arbitrary warehouse selector in the new till. Add/verify server-side register-to-location enforcement before reuse. |
| Checkout and payments | `GET /api/sales-legacy/payment-flow` is session- and payment-permission-bound. `POST /api/sales-legacy/direct-sale` uses the existing checkout controller, online POS session/payment checks, audit middleware, action logging, and shared idempotency. `/api/pos/payments-v2/*` provides the configured V2 payment path. | Reuse the configured canonical checkout and payment path. Do not create a Supermarket sale-posting endpoint or trust browser totals. |
| Quantity and weighed goods | The product API exposes a normal product `unit`; checkout line quantity is numeric. The controller rejects non-finite, non-positive, and out-of-range quantities. `InvoiceLine.qty` is `Decimal(19,4)`. | The current numeric guard does not itself enforce the four-decimal persistence precision, and the checked generic checkout tests do not establish a weighed-item end-to-end contract. Stage 1/3 must align server limits with the database precision and add decimal-quantity tests. Rwanda workflow remains: weigh externally, then type the quantity in the product's catalog unit (`kg` or `g`); no scale or scale-label integration. |
| Held baskets | `GET/POST /api/sales-legacy/held-sales` and `DELETE` are behind ERP sale permission and idempotency for writes. The route chain does not require an active POS session. | Do not connect this feature to cashier UI until company, register, and cashier scoping is confirmed or enforced. |
| Offline | The signed snapshot binds cashier, device, register, warehouse, shift, expiry, and payment flow. The encrypted queue currently supports sale completion and limited cash movements only. | Keep current offline policy. Refunds, voids, discounts, price overrides, and unsupported operations remain online-only. Never bypass sync review or idempotency. |
| Receipt and recovery | The shared receipt and reprint routes/renderers exist. Reprint requires a POS session and `pos.receipt.reprint`; the receipt read route uses ERP sale-read permission. | Reuse the shared receipt renderer and print/reprint flow, with unit and quantity displayed accurately. A printer failure must not create another sale. |
| Tests | Generic POS auth, checkout-flow, receipt-renderer, offline-queue, and backend checkout tests exist. | No Supermarket-specific page, route, API, or end-to-end tests were found. Add tests against the dedicated feature rather than treating generic POS tests as its evidence. |
| Runtime/release | The earlier screenshot showed a retail-like “Direct Sale / POS” screen, but no current source route maps to a Supermarket path. | Source/runtime identity remains unverified. Confirm the tested browser is served from this checked tree before visual or release claims. No dedicated Supermarket release gate exists in the checked source. |

### Source references

- Frontend route and shell: [App.tsx](../../Stock_tenancy_bnd/src/app/App.tsx), [PosTillLayout.tsx](../../Stock_tenancy_bnd/src/app/pos-auth/PosTillLayout.tsx), [PosAuthProvider.tsx](../../Stock_tenancy_bnd/src/app/pos-auth/PosAuthProvider.tsx).
- Shared APIs and UI: [salesLegacyRoutes.js](../routes/salesLegacyRoutes.js), [salesLegacyController.js](../controllers/salesLegacyController.js), [posRoutes.js](../routes/posRoutes.js), [SalesLegacyPage.tsx](../../Stock_tenancy_bnd/src/app/pages/sales-legacy/SalesLegacyPage.tsx).
- Data shape and route inventory: [schema.prisma](../prisma/schema.prisma), [POS_ROUTE_SECURITY_INVENTORY.md](./POS_ROUTE_SECURITY_INVENTORY.md).
- Shared POS constraints: [POS_SHARED_TILL_TYPES.md](./POS_SHARED_TILL_TYPES.md), [POS_OFFLINE_SYNC.md](./POS_OFFLINE_SYNC.md), [POS_IDEMPOTENCY.md](./POS_IDEMPOTENCY.md).
- Product and staged scope: [POS_SUPERMARKET_TILL_INDEPENDENT_IMPLEMENTATION_GUIDE.md](./POS_SUPERMARKET_TILL_INDEPENDENT_IMPLEMENTATION_GUIDE.md).

## 2. Real-store journeys

### Cashier: start shift and serve a customer

1. Open the dedicated Supermarket Till and verify the assigned company, branch, register, stock location, cashier, shift, and connectivity.
2. If the register or stock location is unassigned, show a blocking setup message with a manager next step. Do not show an empty catalog that looks ready to trade.
3. Authenticate through the existing device-bound POS session and cashier PIN flow. Open or resume the authorized shift and enter the opening float if configured.
4. Scan an ordinary product barcode or search by name/SKU. Show the product, catalog unit, configured price, availability, and any reason it cannot be sold.
5. Add regular goods by scan/tap. For a `kg`/`g` product, the cashier weighs it on the shop's external scale, enters the measured quantity, reviews the computed line total, then confirms adding it.
6. Review the basket and server-authorized discounts. Proceed to payment using only methods enabled by the register's effective payment configuration.
7. Keep the basket until the server confirms completion or the durable offline queue confirms safe acceptance. Show the true transaction state and offer the appropriate receipt/recovery action.

### Manager: prepare and supervise a store

1. Configure the register's actual branch and stock location; assign the supermarket till profile and cashier permissions through protected POS administration.
2. Configure payment methods, discount/approval limits, tax behavior, receipt/printer settings, offline limits, and manager approval policy in the existing POS settings.
3. Review shift opening/closing, cash movements, sales/payment totals, variances, returns/voids, discount activity, offline queues, and unresolved transactions using existing reports or explicitly approved extensions.
4. Resolve offline conflicts and failed/ambiguous transactions through their existing audited workflows. Never ask a cashier to retry as a new sale when the original outcome is uncertain.

### Recovery: service loss, uncertain checkout, or printer failure

1. On connectivity loss, show which actions are allowed by the signed snapshot; do not silently switch payment flow or broaden offline permissions.
2. For a queued sale, retain the basket and operation identity until the server reports its per-operation result. A review/conflict state stays visible and blocks misleading completion.
3. If a checkout response is lost, recover or retry with the same idempotency identity; do not create a second sale attempt.
4. If payment succeeded but printing failed, preserve the completed sale and offer the protected reprint flow. Do not resend payment or checkout.
5. Block logout, cashier switching, register changes, and shift close when existing offline policy says unsynchronized operations remain.

## 3. Approval-ready wireframe

Proposed primary layout for a landscape till display. It is intentionally not the retail “Direct Sale / POS” layout: supermarket tasks are organized around scan/search, category browsing, and a persistent basket.

```text
+----------------------------------------------------------------------------------+
| KUBIKA  SUPERMARKET     Store: [assigned]  Register: [assigned]  Cashier: [name] |
| Shift: OPEN  |  Network: ONLINE / OFFLINE  |  Help  |  Lock                      |
+------------------+------------------------------------------+-------------------+
| CATEGORIES       | SCAN OR SEARCH                            | BASKET            |
| [All]            | [ Scan barcode or search name / SKU... ]  | 3 items           |
| [Produce]        | [Favorites] [Recent] [Category filters]   |                   |
| [Bakery]         |                                          | Apples             |
| [Dairy]          | +----------------+  +----------------+   | 0.750 kg x price  |
| [Household]      | | Product name  |  | Product name  |   | line total        |
|                  | | RWF / unit    |  | RWF / unit    |   |                   |
|                  | | Stock status  |  | Stock status  |   | Bread              |
|                  | +----------------+  +----------------+   | 1 x price         |
|                  |                                          |                   |
|                  |                                          | Subtotal          |
|                  |                                          | Tax / discount    |
|                  |                                          | TOTAL DUE          |
|                  |                                          | [TAKE PAYMENT]    |
+------------------+------------------------------------------+-------------------+
| [Park basket]  [Clear with confirmation]      Scanner focus / safe status       |
+----------------------------------------------------------------------------------+
```

### Interaction decisions in the proposal

- Store, register, and stock location are shown as assigned context, not arbitrary cashier-selected values.
- Search and scanner input remain available while browsing. A successful scan returns focus to the scanner field.
- Regular products use direct add and simple quantity controls. Selecting a `kg`/`g` item opens a dedicated manual quantity keypad/dialog that states “Weigh externally, then enter quantity.”
- Basket and total remain visible on desktop. Narrow screens retain a sticky total and one clear next action.
- Payment is a focused step using server-provided enabled methods; success, pending, offline-queued, and failed states are visually distinct.
- Park/restore controls appear only after their register/cashier access rules are approved and enforced by the server.
- No scale icon, scale connection state, measured PLU, or price-embedded barcode appears in the Rwanda flow.

## 4. Feature-to-contract matrix

| Cashier/manager action | Existing contract and permission | Required server validation / security | Offline and audit boundary | Required Supermarket evidence |
|---|---|---|---|---|
| Bind register and cashier session | Existing POS device binding, register activation, PIN login, and session-me APIs through shared POS auth. Till actions use the POS session and device token. | Company, active device, assigned register, cashier status, permission, and session expiry must be verified server-side. Supermarket route/API must reject a non-supermarket register where domain behavior is required. | Device enrollment/session events remain in the existing audit model. | Route access tests: allowed assigned cashier; wrong company/register/type, expired session, and missing permission are blocked. |
| Open, close, reconcile, or hand over shift | `POST /api/pos/shifts/open`, `POST /api/pos/shifts/:shiftId/close`, report and cash-movement routes; `pos.shift.open`, `pos.shift.close`, and relevant reporting/cash permissions. | Shift must be bound to the authenticated company/register and obey existing duplicate-open, cash-count, and close rules. | Existing idempotency and audit boundaries; unsynced operations block close when required. | Backend and UI flow tests for open, close, variance, permissions, duplicate retry, and unsynced queue block. |
| Browse, search, scan, or select category | `GET /api/sales-legacy/products`; route permission `canReadPosCatalog` (`pos.till.sell`, `point_of_sale:read`, or `products:read`). | Current controller is company-scoped and validates a requested warehouse is active/in-company, but route lacks POS-session and assigned-register/location binding. Add or prove server-side register-to-warehouse binding before Supermarket Till consumes this route. Never trust a client-selected warehouse. | Read outcome middleware exists; no sale audit event is created for browsing. Snapshot supplies the bounded offline catalog. | Tenant/register/location isolation tests, barcode exact match, duplicate/unknown scan, pagination, unavailable product, and catalog load failure. |
| Add, edit, or remove basket lines | Client basket state; final sale is submitted through the canonical checkout path. | Client values are previews. Server re-resolves product, unit price, taxes, stock, discount, shift, register, and warehouse. | Basket editing is not an offline financial mutation; supported checkout becomes a signed queued sale only after policy acceptance. | UI tests for scanner focus, quantities, repeated scans, stock state, recalculation, and preserving the basket on errors. |
| Sell an item weighed externally | Existing ordinary product/unit and numeric sale quantity; `InvoiceLine.qty` persists as `Decimal(19,4)`. | No scale integration. Validate positive finite quantity, enforce the persisted precision/range, reprice using the product's catalog unit price, and validate available stock. Current generic checkout bound is not by itself proof of a four-decimal supermarket contract. | A queued sale is subject to signed snapshot rules; no price override or special scale data. | E2E cases for `kg` and `g`, fractional quantity (including four-decimal boundary), rounding/tax, stock deduction, receipt quantity/unit, and invalid precision/quantity. |
| Load payment configuration and take payment | `GET /api/sales-legacy/payment-flow`; requires ERP sale access, POS session, and `pos.payment.take`. Configured V2 actions are under `/api/pos/payments-v2/*`; payment permissions are action-specific. | Use enabled methods, provider, references, confirmation modes, and effective payment flow from the server. Validate tender totals and payment state on the server. | Offline tenders/actions are limited by the signed policy. Payment, completion, and retries retain existing idempotency identities. | E2E tests for each enabled method, split tender if configured, partial/pending methods, invalid totals, duplicate submit, and lost response recovery. |
| Complete sale and show receipt | `POST /api/sales-legacy/direct-sale` or the configured V2 creation/completion path; canonical checkout converges on existing sale creation. | Existing session/payment checks, server-side totals and stock, tenant/register scope, audit, idempotency, inventory/accounting posting and recovery remain authoritative. No parallel Supermarket write path. | Offline completion is only via the signed queue/snapshot. A client timeout is not a failed sale until recovery resolves it. | Backend checkout E2E plus Supermarket UI tests for success, duplicate key, price/stock conflict, posting retry, and uncertain result. |
| Park and restore a basket | Existing `/api/sales-legacy/held-sales` read/write/delete handlers use ERP sale permission; writes use idempotency. | Current route does not require a POS session. Verify controller tenant scope and add register/cashier scope and ownership/visibility policy before use. | Keep online-only unless a separately approved offline contract exists; never store payment credentials in a held basket. | Access-isolation tests for owner/register/store visibility, restore, discard, expiry, and conflict; UI exposes only the approved scope. |
| Print, reprint, or recover receipt | Shared receipt renderer; `GET /api/sales-legacy/receipt/:invoiceId`; protected reprint route requires POS session and `pos.receipt.reprint`. | Receipt must reflect the committed server sale, correct unit/quantity/tax, and company access. Reprint must not repeat payment or sale posting. | Provisional offline receipt remains explicitly non-tax/final as documented by current offline policy. | Thermal/receipt renderer tests plus UI tests for print failure, reprint permission, and no duplicate checkout. |
| Process refund, void, or correction | Existing POS payment refund and correction services/routes; action-specific POS permissions and idempotency. | Online-only under current offline policy; require reason, approval, original-sale linkage, and audit as defined by each existing service. | Explicitly unavailable offline. | Manager/cashier permission tests, reason/approval requirements, ledger/inventory effects, and recovery tests. |
| Review offline exceptions and close shift | Existing signed offline queue, sync push/pull, exception and manager-resolution flows; shift/report permissions. | Verify device signature, sequence/dependency, current server policy, cashier/register/shift, and per-operation result. Never route a failure through a second checkout path. | Current supported operation types and caps remain unchanged. | Device/browser offline-to-online E2E, conflict retention, manager resolution, retry idempotency, and close blocking until queue is clear. |

## 5. Stage 0 decisions and exit gate

### Approved decisions

1. The user approved the proposed scan/category/persistent-basket wireframe and interaction rules.
2. Favorites will support both store-managed favorites and personal cashier favorites.
3. Held baskets are visible only to the same cashier on the same register. They remain online-only under current offline policy.
4. The current checked-out source tree is the implementation baseline. The older screenshot is not treated as a representation of the current route. Stage 1 must verify that its visual E2E browser is served from the checked tree.
5. Catalog warehouse assignment remains server-bound to the active register; cashier-controlled cross-store switching is not part of the design.
6. Preserve shared POS session, shift, payment, posting, receipt, audit, idempotency, and offline contracts. A Supermarket page may be new; a parallel financial system is not.

### Exit checks

- [x] Source, shared contracts, known route boundaries, and existing tests inventoried.
- [x] Cashier, manager, and recovery journeys documented.
- [x] Dedicated wireframe and interaction decisions proposed.
- [x] Feature-to-contract matrix records permission, server-validation boundary, offline rule, audit boundary, tests, and failure considerations.
- [x] User approved the wireframe and interaction rules.
- [x] User confirmed Favorites scope and held-basket visibility.
- [x] Current checked-out source tree selected as the implementation baseline; verify browser provenance during Stage 1 visual E2E.
- [x] Stage 0 approved.

**Stage 0 is complete. Stage 1 is implemented. Stages 2 and 3 remain in progress.**
