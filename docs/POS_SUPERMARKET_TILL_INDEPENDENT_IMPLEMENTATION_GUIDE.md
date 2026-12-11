# Independent Supermarket POS Till — Implementation Guide

## 1. Purpose and status

Build a cashier experience designed for a supermarket's daily work: fast scanning, clear product and stock information, reliable basket editing, straightforward payment, accurate receipts, and safe recovery when the network or a device fails.

This is a product and delivery specification, not evidence that the feature is already complete.

**Verified source baseline:** The user approved the checked-out source tree as the implementation baseline and approved the Stage 0 wireframe and workflow choices; see the [Stage 0 baseline](./POS_SUPERMARKET_TILL_STAGE_0_BASELINE.md). **Stage 0 and Stage 1 are complete; Stage 2 remains in progress pending Prisma client generation/migration and authenticated runtime checks; Stage 3 implementation and focused tests are in place, but its authenticated browser E2E gate remains unverified; Stage 4 online checkout is implemented through canonical sale/payment/receipt services and focused tests, but authenticated browser E2E and environment-backed release checks remain outstanding.** Stage 1 added an independent cashier route and access shell. A live visual E2E run has not yet verified that its browser runtime matches the source tree.

## 2. Product rules that must not change

1. **Independent experience:** Supermarket Till has its own page, layout, terminology, interaction design, and supermarket-specific components. Do not implement it as a mode, renamed copy, embedded view, or forked copy of `SalesLegacyPage`.
2. **Reuse services, not another till's screen:** Reuse validated POS session, inventory, payment, receipt, audit, idempotency, and offline services where their contracts fit. Add a typed supermarket adapter or explicit contract extension when necessary. Do not duplicate financial rules in the browser.
3. **Rwanda weighing model:** A weighed item is an ordinary catalog product with unit `kg` or `g`. Staff weigh it on the shop's external scale, then enter the measured quantity into Kubika. Kubika does not connect to a scale, parse scale labels, or create a measured sale from a scale barcode.
4. **No unsupported weighing features:** Do not expose scale integration, scale-label reading, measured-PLU checkout, or other blocked hardware features in the Rwanda cashier screen. Product barcodes may still identify ordinary catalog products.
5. **Server authority:** The server validates company, register, cashier, shift, product, price, tax, discount, stock, tender, and sale state. A client total is a preview, never authorization to post a sale.
6. **No false success:** A pending, offline, failed, or ambiguous transaction must be labelled accurately. Never clear a basket or print a final receipt merely because a request was sent.
7. **Tenant boundaries:** Every read and mutation is scoped to the authenticated company and permitted register/store. UI hiding is not authorization.
8. **No silent fallback:** Missing store assignment, invalid session, insufficient stock, unavailable payment configuration, stale offline data, and uncertain sale outcomes each have a visible explanation and a safe next action.

The existing POS architecture and its boundaries are documented in `POS_SHARED_TILL_TYPES.md`, `POS_OFFLINE_SYNC.md`, `POS_IDEMPOTENCY.md`, `POS_ACCOUNTING_POSTINGS.md`, and `POS_ROUTE_SECURITY_INVENTORY.md`. This guide specializes the cashier experience without weakening those controls.

## 3. Who uses it

| Role | Main responsibilities |
|---|---|
| Cashier | Sign in, scan/search products, enter weighed quantities, manage the basket, take configured payments, and provide receipts. |
| Supervisor/manager | Approve permitted overrides, handle returns or voids, resolve exceptions, and support handover. |
| Store manager | Assign registers to a branch and stock location, configure staff and store operations, review shifts, and monitor sales/stock. |
| Company administrator | Configure company-level POS settings, payment methods, taxes, offline policy, and permitted features. |

Actual permissions must come from the server's existing POS permission model. Do not infer access from these role labels alone.

## 4. Scope of a real supermarket till

### Required cashier capabilities

- Dedicated supermarket landing state showing the assigned register, branch/store, cashier, shift status, connectivity, and active stock location.
- Barcode scanning with a keyboard-wedge scanner and manual search by product name, SKU, or standard product barcode.
- Fast supermarket catalog browsing by category and cashier favorites; search remains available while browsing.
- Product cards with name, price and sale unit, available stock, and clear unavailable/blocked states.
- A persistent basket with line editing, quantity changes, removals, discounts when authorized, and a continuously visible total.
- Manual quantity entry for ordinary `kg` and `g` products, using the product's catalog price per unit. The weighed quantity is entered by the cashier after external weighing.
- Store-configured taxes, promotions, prices, and eligible discounts, with server-side revalidation at checkout.
- Optional customer selection, loyalty, or account features only when the company enables them and the cashier has permission.
- Configured payment methods, including supported split tenders and applicable manual mobile-money confirmation. Never display hard-coded payment options.
- Sale completion, change due, a final receipt, and safe receipt reprint/recovery.
- Held baskets where the existing policy permits them, plus explicit restore, discard, and conflict states.
- Accessible keyboard, barcode-scanner, touch, and supported small-screen interactions.
- Online/offline status and a clearly visible indication of whether an action is available offline.

### Required store and manager operations

- Bind each register to an active branch and stock location. An unassigned register must show a blocking setup message, not an empty product grid that looks ready to trade.
- Assign cashiers to registers and manage cashier PINs through existing protected workflows.
- Configure and audit payment methods, discount policy, tax behavior, receipt settings, and offline limits through the established POS settings.
- Support shift opening, opening float where configured, cash in/out and safe drops where permitted, shift close, cash reconciliation, X/Z or equivalent reports supported by the existing POS services, and handover.
- Support authorized voids, returns/refunds, and correction workflows with reason, approval, audit, and original-sale linkage where required. These are online-only unless a separately reviewed server policy explicitly supports them offline.
- Provide manager visibility into sales, payment totals, stock exceptions, discounts/voids, offline queue state, shift variance, and unresolved transactions using existing reports or an approved extension.

### Explicitly not in this Rwanda release

- Scale connectivity, scale drivers, scale-label parsing, or weighed-label barcode interpretation.
- Measured-PLU or price-embedded barcode checkout.
- Offline refunds, voids, discounts, price overrides, or other actions excluded from the current signed offline contract.
- Any shortcut that bypasses POS session, register assignment, branch/store scope, permission, shift, idempotency, or audit checks.

Do not silently expand this list. A future country or device integration needs a separate requirement, threat review, API contract, release gate, and end-to-end evidence.

## 5. Cashier experience and screen specification

### Main till screen

Use the Kubika design system, but give Supermarket Till its own visual hierarchy and language. The first screen after an active cashier session should make these questions immediately answerable:

1. Which supermarket/register and stock location am I using?
2. Is the shift open and is the till online or safely offline?
3. Where do I scan or search?
4. What is in the basket and what is the exact total due?
5. What do I need to do next?

Recommended desktop structure:

- **Compact status/header:** store, register, cashier, shift, network state, lock/session actions.
- **Scan/search area:** autofocus the product search when safe; include a visible scanner instruction and a clear reset action.
- **Catalog area:** category chips, Favorites, product tiles, stock state, and pagination/virtualization for large catalogs.
- **Basket area:** selected items, quantities and units, line totals, discount state, tax/subtotal/total, and a clear “Take payment” action.
- **Payment step:** focused checkout view/modal with payable amount, configured methods, split tender if enabled, cash tendered/change, required references/confirmation, and disabled/error states.
- **Completion step:** unambiguous paid/pending status, receipt options, and a deliberate “Next customer” action.

On narrow screens, prioritize scan/search, a sticky basket summary, and one obvious primary action. Do not hide the total or leave the cashier with a dead-end page when a panel is out of view.

### Interaction rules

- A scan adds exactly one matching sale unit unless the product requires manual quantity entry. Duplicate or unknown barcodes must not add an unintended item.
- A successful scan returns focus to the scan/search control. Dialog dismissal, sale completion, and recoverable errors restore focus predictably.
- Selecting a `kg`/`g` item opens a quantity dialog with product name, unit, price per unit, entered quantity, calculated line amount, validation, and an explicit add/cancel choice.
- Show weighing instructions at the point of entry: weigh externally, then type the measured quantity. Do not imply that Kubika read the scale.
- Quantity must be positive, finite, within the server limit, and at most four decimal places. Repeated additions use exact scaled arithmetic rather than binary floating-point accumulation.
- Basket edits recalculate subtotal, discounts, tax, and total consistently. Server recalculation remains authoritative.
- Switching stores while a basket exists requires an explicit safe decision; never silently reprice an existing basket.
- Completion cannot be triggered twice by repeated clicks, Enter, scanner input, or network retries.
- Do not clear the basket until the server confirms the sale or the durable offline queue confirms it was safely accepted.
- A lost response after a sale request must use the original idempotency identity and recovery flow. The UI must not encourage a new sale submission.
- Errors identify the affected item/action and offer only safe next steps. Keep the basket intact unless a completed/explicitly discarded transition occurs.

### Visual and accessibility requirements

- Large, well-spaced touch targets and readable text at supported till resolutions.
- Strong contrast, visible keyboard focus, semantic labels, screen-reader announcements for basket totals and errors, and no color-only status.
- Clear empty, loading, no-store, no-products, out-of-stock, no-results, permission-denied, offline, and service-error states.
- No placeholder control that looks enabled but has no working behavior.
- No retail-only headline or irrelevant aggregate, such as a customer-directory count in the cashier's primary summary.
- Translate all cashier-facing copy into English, French, and Kinyarwanda. Kinyarwanda must be natural in its actual supermarket context; retain standard codes such as SKU only where they are understood and useful.

## 6. Domain and transaction rules

### Product and inventory

- Use the company's existing product and stock records; do not create a parallel supermarket product catalog.
- Each item has a defined selling unit, price, tax treatment, availability, and applicable tracking requirements.
- A sale line records the product identity, selected store/warehouse, unit, quantity, effective price, tax/discount inputs accepted by the server, and any required lot/serial allocation.
- For a weighed line, `kg` and `g` are the product's normal catalog units. Do not convert an arbitrary unit or accept a PLU-supplied price.
- Stock is checked at the assigned location. Aggregate repeated lines for a product before client-side warnings; the server performs the final atomic stock validation and decrement.
- Respect quarantine, expiry, reservation, lot/FEFO, serial, and non-stockable rules already required by the product type.
- A stale product price or changed stock state is presented before final confirmation where possible; the server rejects an invalid checkout.

### Pricing, taxes, promotions, and approvals

- Resolve effective price and promotions using current company, register, customer, store, and time policy where those contracts exist.
- Apply configured tax inclusivity, tax code/rate, and rounding exactly once; receipts and accounting must reconcile to the posted sale.
- Discounts, price overrides, manager approvals, restricted items, and no-discount products follow the server's effective till policy. A hidden or disabled button is not a security control.
- Do not add a supermarket-only pricing formula in the browser. Shared pricing/tax contracts should be called through a typed supermarket use case.
- Record the actor, approval, reason, and before/after values for sensitive overrides using existing audit mechanisms.

### Payment, receipt, and accounting

- Load the effective payment configuration for the company, till type, and register. Display only enabled methods and providers.
- Validate tender totals, references, customer requirements, mobile-money provider/receiver requirements, change, credit eligibility, and split tender using existing payment contracts.
- Follow the active `LEGACY` or `PAYMENTS_V2` flow; do not silently fall back if it is unavailable or changes mid-checkout.
- Keep sale creation, payment recording/completion, stock movement, invoice, and accounting posting on established transactional and idempotent paths.
- Distinguish paid, partially paid, pending provider confirmation, offline accepted, failed, and needs-review states.
- Final receipts use the approved receipt renderer and canonical sale data. Provisional offline receipts must be clearly marked and must not be represented as fiscal/tax invoices unless policy explicitly authorizes that status.
- Reprinting is authorized, audited where required, and does not create another sale or payment.

## 7. Offline and recovery contract

Offline mode is a constrained operating mode, not a local replacement for the server.

- Use the existing encrypted POS IndexedDB queue, signed device capability, device sequence/dependency, offline snapshot, and synchronization protocol.
- The snapshot must bind the active company, cashier, device, register, warehouse, shift/session, expiry, catalog, stock, price, tax, payment flow, and permitted limits as required by the server contract.
- Admit only actions the current server policy explicitly allows. The existing offline contract supports sale completion and limited cash movements; discounts, price overrides, refunds, and voids remain blocked.
- Queue a sale atomically with its outbox operation, dependency, and device sequence. Use stable operation IDs and idempotency keys through sync and retry.
- Offline checkout uses only the signed snapshot's allowed products, prices, taxes, stock, and tenders. Do not use stale arbitrary cache values as authorization.
- Preserve queued sales when storage is constrained, the browser closes, sync fails, the cashier signs out, the register changes, or a remote wipe is requested.
- Export/review safeguards must run before destructive device lifecycle operations. Do not delete the signing key or queue while operations remain.
- Conflicts, expired snapshots, stock shortages, changed payment flow, missing shift, signature failures, and ambiguous server outcomes remain visible and auditable for manager review.
- Offline operations must not be replayed by a generic service worker. Use the existing POS client protocol.

Authoritative existing behavior and limitations are documented in `POS_OFFLINE_SYNC.md`; this guide does not authorize broadening that contract.

## 8. Required architecture

### Frontend

Create a dedicated supermarket feature area. Exact file names may follow repository conventions, but ownership must be clear and tests must import the dedicated page rather than `SalesLegacyPage`.

Recommended components/use cases:

- `SupermarketTillPage`: route owner and page-level state orchestration.
- `SupermarketTillHeader`: register/store/cashier/shift/network state.
- `SupermarketScanSearch`: barcode and text search, scanner focus, exact-match behavior.
- `SupermarketCategoryBar` and `SupermarketFavorites`: fast catalog navigation.
- `SupermarketProductGrid` / `SupermarketProductCard`: price, unit, available stock, and add action.
- `SupermarketBasket` / `SupermarketBasketLine`: quantity, discounts, totals, edit/remove actions.
- `SupermarketWeighedQuantityDialog`: manual kg/g quantity workflow.
- `SupermarketPaymentFlow`: configured tenders and payment status.
- `SupermarketReceiptCompletion`: final receipt, reprint, and next-customer actions.
- `useSupermarketCatalog`, `useSupermarketBasket`, `useSupermarketCheckout`, and `useSupermarketOfflineState` or equivalent small, testable use cases.

The dedicated page may use the established `PosTillLayout` for verified session/shift/device-shell responsibilities, and may import low-level POS services, API clients, receipt rendering, scanner primitives, quantity arithmetic, and accessible UI primitives. It must not import or render `SalesLegacyPage` as its screen.

### Backend

- Inspect existing POS session, direct-sale, payment, inventory, receipt, offline-sync, audit, and reporting contracts before proposing new endpoints.
- Reuse a current controller/service when its semantics and authorization fit. If supermarket-specific validation is needed, extend a typed service boundary and test tenant/register/shift ownership.
- Do not add a second sale-posting implementation that can bypass the existing atomic sale/stock/tax/payment/accounting path.
- Add migrations only when an actual persisted supermarket-specific concept is required and cannot be represented safely by existing models/settings. Document rollout, backfill, rollback, and tenant safety.
- Keep all mutations idempotent and all object lookups company/register scoped. Every route must be reviewed through the POS route-security inventory.

### Separation rules

- Supermarket route, sidebar identity, components, localization keys, tests, and feature gates are supermarket-owned.
- Retail, restaurant, and pharmacy pages must not gain supermarket-specific conditionals or route dependencies.
- A shared backend contract is acceptable when it represents the same business action. A shared retail screen with a supermarket flag is not.
- Any shared utility extracted from legacy code must be UI-agnostic, typed, independently tested, and behavior-preserving for existing tills.

## 9. Staged implementation plan

Stages are sequential. A stage is not complete because code exists or a component renders. Complete its implementation, tests, and stated evidence before starting the next dependent stage.

### Stage 0 — Baseline, requirements, and design approval

**Deliver**

- Inventory existing route, register/session lifecycle, catalog/stock APIs, payment flows, receipt renderer, offline protocol, feature registry, current tests, and release gates.
- Map cashier, manager, and recovery journeys from the real store workflow.
- Approve a dedicated desktop/touch/mobile wireframe and interaction specification.
- Create a feature-to-contract matrix: each screen action names its API/service, permission, server validation, offline eligibility, audit event, and tests.
- Record non-goals, especially external weighing and no scale-label/PLU integration in Rwanda.

**Exit checks**

- No unknown financial or security contract is hidden behind a mock.
- The design clearly differs from retail and does not depend on a retail page mode.
- Every MVP action has an owner, acceptance criteria, test plan, and safe failure state.

### Stage 1 — Independent route, shell, and access

**Deliver**

- A dedicated Supermarket Till page and supermarket-specific component tree.
- A stable supermarket route and its own launcher/sidebar identity within the supermarket feature.
- Register setup and active-session behavior that stays on the intended route and shows actionable setup when the store, branch, register, or cashier assignment is missing.
- Dedicated loading, unavailable, permission-denied, session-expired, and no-store states.
- Server-side company, register type, active device, cashier, shift, and permission enforcement.

**Exit checks**

- The supermarket route no longer imports/renders `SalesLegacyPage`.
- Retail, restaurant, and pharmacy routes are unchanged.
- Tests prove unauthorized tenants/register types cannot view or mutate supermarket operations and that missing package/device configuration never silently falls back to Dashboard.
- The signed-in, unpaired, wrong-register, and no-branch UI states are tested.

**Implementation evidence**

- The independent route, launcher/sidebar entry, access-context API, and dedicated setup/access states are implemented.
- Focused frontend tests pass for routing, pairing, sign-in, permission denial, wrong register, package exclusion, missing store/shift, and the independent checkout shell.
- Focused backend tests pass for POS-session/device enforcement, tenant-scoped store/shift lookup, till-type enforcement, package exclusion, and route permission declarations.
- The production frontend build succeeds.
- The repository-wide POS route-security suite still reports unrelated legacy findings for `GET /api/tills/restaurant-mode` and `GET /api/tills/pharmacy-mode`; the Supermarket route-specific security test passes. Repository-wide frontend typecheck also remains blocked by existing diagnostics outside the new Supermarket implementation. These broader baseline issues are not changed by this stage.

### Stage 2 — Catalog, scanning, and supermarket navigation

**Deliver**

- Store/warehouse-bound product catalog with server-authorized availability.
- Barcode scanning, exact-match handling, text/SKU search, category navigation, Favorites, and clear loading/no-result/no-stock states.
- Fast product tiles designed for touch and keyboard use; focus returns to scanning after add/cancel/error.
- Catalog refresh and safe stale-data signaling.
- Store favorites are scoped to the register's assigned store and editable only with the existing POS settings permission; personal favorites follow the signed-in cashier across stores within the company. Both lists use bounded cursor pagination.
- Scanned `kg`/`g` products are not added at a default quantity; manual measured-quantity entry belongs to Stage 3.

**Exit checks**

- Exact barcode matches add only the correct sellable product.
- Unknown, duplicate, inactive, wrong-store, zero-price, and unavailable products cannot be silently added.
- Catalog pagination/search is bounded and tested with a large catalog.
- Keyboard, wedge scanner, touch, and supported screen sizes pass.

**Implementation evidence**

- A Supermarket-only session route binds catalog access to the register's active assigned warehouse; client-selected warehouse mismatches are rejected.
- The catalog adapter reuses the established product availability, price-list, and stock enrichment path without exposing the ERP product endpoint directly. Exact barcode/SKU lookup is isolated from prefix/text search.
- Company-scoped categories, store-managed favorites, and cashier personal favorites are persisted and served through POS-session routes. Store favorite writes require POS settings permission; personal favorites are cashier-scoped across stores.
- The dedicated page supports category and favorite navigation, exact scanner lookup with duplicate/unknown/unavailable guards, text/SKU fallback, bounded paging, catalog refresh/stale-data warning, and a removable in-memory basket. `kg`/`g` items remain blocked until Stage 3 adds quantity entry.
- Focused UI/controller and route-security tests have been added. Stage 2 remains `IN_PROGRESS` until the build/typecheck, migration/client generation, and all relevant exit checks are verified.

### Stage 3 — Basket, quantity, pricing, tax, and stock

**Deliver**

- Independent supermarket basket with add/remove, line edit, safe store switching, totals, and an explicit next action.
- Manual `kg`/`g` quantity dialog for externally weighed ordinary products.
- Exact four-decimal input and arithmetic, configured price per unit, catalog price tiers where supported, and correct line previews.
- Effective tax, promotion, discount, lot/serial, quarantine, expiry, reservation, and stock rules.
- Permission/approval flow for restricted discounts or overrides.

**Exit checks**

- Tests cover integer, fractional, boundary, invalid, repeated-add, edit, and stock-shortage cases.
- Client display reconciles with the authoritative server sale calculation, including tax and discounts.
- A store/price change cannot silently mutate an existing basket.
- No scale/label/PLU flow appears in the Rwanda cashier experience.

**Implementation evidence**

- The dedicated Supermarket page now owns a persistent editable basket, exact 4-decimal measured quantities for ordinary `kg`/`g` products, discrete quantity controls, removal, line previews, tax/subtotal/total estimates, and explicit stock-limit feedback.
- Quantity additions use scaled integer units; configured product quantity-price tiers and the shared checkout line rounding rules are reflected in the preview. The shared canonical checkout now rejects quantities that cannot be represented within four decimal places.
- A changed register/store/shift clears the previous basket with a visible notice. A repeated product with a changed base price, tax, unit, or tier configuration is blocked until the cashier removes and re-adds it.
- `POST /api/pos/supermarket/quote` now re-resolves products, price tiers, tax, store availability, eligible lot stock, and selected serial numbers on the server. It is bound to the active Supermarket register, assigned store, active shift, POS session, and sell permission; lot previews follow the canonical FEFO ordering and exclude reserved, quarantined, recalled, and expired quantities.
- Serialized lines require one unique, currently available serial per unit. The till sends scanned/entered serials for server validation; the canonical sale still rechecks them atomically. Batch lines display the server's FEFO allocation preview and the canonical sale selects eligible lots again.
- Supermarket-specific discount-settings and discount-application endpoints expose configured reasons/features, enforce the assigned store and active shift, and delegate price, no-discount, discount-cap, and approval-context checks to the established discount service. Manager approval is requested through the existing POS approval service and is attached only after the server returns `APPROVAL_REQUIRED`.
- Basket and discount quotes are fingerprinted to the current basket inputs and invalidated on basket, serial, percentage, or reason changes. The UI displays server totals when a matching quote exists and labels local totals as estimates otherwise. A matching quote is now carried into the canonical checkout input; the sale service revalidates price, stock, serials, and lots before posting.
- Supermarket checkout routes bind the assigned store, active register, cashier, and shift, then delegate sale creation and posting to the existing legacy or Payments V2 paths. Server-quoted serials and FEFO batch allocations are sent to those canonical paths. The UI loads register-effective payment methods, supports single-tender cash/card/bank/cheque and manual mobile-money confirmation where Payments V2 is configured, and reuses an idempotent pending sale after an interrupted payment attempt.
- Focused UI tests cover measured-item entry, exact repeated fractional additions, server quote reconciliation, serial validation, configured discounts and manager approval, stock-shortage rejection, tracked allocations at checkout, and both legacy and Payments V2 sale paths. Backend tests cover quote scoping, price/tax/tier calculation, lot filtering/allocation, serial availability, discount settings, server-bound shift/store approval context, and Supermarket checkout binding. New Supermarket routes pass the route-security inventory check; that suite still reports existing Pharmacy and Restaurant mode route findings unrelated to these routes.
- Stage 3 remains `IN_PROGRESS` until authenticated browser E2E confirms the running app and backend session. Stage 2 also remains `IN_PROGRESS` pending Prisma client generation/migration and authenticated runtime checks.

### Stage 4 — Payment, posting, receipt, and recovery

**Deliver**

- A focused supermarket payment flow using only effective configured payment methods.
- Cash/change, supported split tender, configured card/bank/mobile-money/reference requirements, customer eligibility, and exact confirmation steps.
- Safe pending-payment, retry, lost-response, duplicate-submit, cancellation, and needs-review behavior.
- One atomic authoritative sale outcome covering invoice, stock, tax, tender, shift, and accounting records through existing backend services.
- Final receipt, approved print/share options, reprint, and next-customer handoff.

**Current implementation status**

- `POST /api/pos/supermarket/checkout` delegates legacy payment sales to the established atomic direct-sale controller. The Payments V2 path creates a pending sale, records a configured tender, and invokes the canonical completion endpoint.
- Lot and serial data submitted at checkout comes from the current authoritative quote; the canonical sale still performs its own transaction-time inventory checks.
- UI retries reuse the same idempotency request for an unchanged payload. On Payments V2, the till reloads server-side pending sales for the active shift, resumes eligible unpaid/partially paid sales using only the remaining balance, and blocks unresolved/provider or otherwise non-resumable payments for manager review. If pending-sale recovery fails, the cashier sees the error and cannot start another sale until the check succeeds. Configured split tenders are supported for enabled cash/card/bank-transfer/cheque methods, validated against the server amount due, and submitted as one idempotent payment allocation request; mobile money remains a single manual-confirmation tender. Sale completion offers the existing canonical POS receipt view/print route, which retains receipt reprint controls.
- Focused Supermarket Till coverage exercises split-tender allocation, recovery-query failure gating, pending-sale reload/retry, canonical sale posting, and navigation to the existing canonical receipt/print page. Manual mobile-money manager confirmation and payment reconciliation use the existing audited POS shift/approval workflow; a duplicate Supermarket-only resolution path is intentionally not introduced.
- Validation from this implementation pass: all 21 Supermarket Till UI tests pass, the 23 focused Supermarket controller tests pass, and the production frontend build succeeds. The combined route-security run still fails on the previously identified Pharmacy/Restaurant till-mode route findings, while the Supermarket-specific controller suite passes. Full frontend typecheck reports existing errors across unrelated modules; it reported no diagnostics in the changed Supermarket Till page, its tests, service contracts, or locale files.
- The authenticated browser run is blocked: the shared browser is at `/login` with unauthorized API requests, and the test company does not have the Supermarket package/sidebar assignment. Do not bypass authentication or entitlement; an administrator must provide an authorized test session and assign the correct package before browser E2E.

**Exit checks**

- End-to-end tests prove sale, stock, tax, payment, invoice, journal/posting status, receipt, and idempotent replay agree.
- Failures at every payment boundary preserve enough state for safe retry/recovery.
- A printed/shared receipt is based on canonical posted data and has the correct fiscal/provisional status.

### Stage 5 — Offline continuity and synchronization

**Deliver**

- Signed offline catalog/stock/settings snapshot and clear age/connectivity state.
- Encrypted durable queue, stable IDs/sequences, safe provisional receipt, queue review/export, sync status, retry, and conflict recovery.
- Strict enforcement of the current offline allowlist and caps.

**Exit checks**

- Browser restart, network loss during request/after commit, duplicate sync, expired snapshot, stock conflict, session/shift loss, full storage, and device wipe scenarios are tested.
- No forbidden action is queued; no success is shown without durable acceptance.
- Existing POS offline tests remain green; database integration tests use an isolated local `_test` database, or an explicitly approved loopback test database through the opt-in local-database guard.

**Implementation status: IN_PROGRESS — automated checks pass; environment-dependent release gates remain**

- Supermarket Till obtains and encrypts the signed catalog/stock snapshot while connected; the cashier can refresh it and see its age, expiry, connectivity, queue state, and sync outcomes.
- Offline checkout uses the snapshot’s price, tax, availability, batch allocation, policy, and receipt-number block. It queues only walk-in cash sales through the shared encrypted outbox; serial/wholesale products, discounts, customers, split/other tenders, and pending payments remain online-only.
- Queue acceptance is atomic in the shared POS store. The page shows provisional receipts, exposes every unsynchronized register sale for review/export, supports safe retry, and syncs using the existing signed device operation and ordered outbox.
- Snapshot issuance and queued-sale dispatch bind the Supermarket cashier, register, warehouse, cashier till, active shift, payment flow, and expiry. Snapshot issuance is authenticated by the bound POS session and permissions rather than relying on an ERP user token.
- Automated evidence from this verification pass: 82 frontend tests pass across the Supermarket Till, catalog, encrypted IndexedDB outbox/storage, wipe/export, offline policy, and service-worker safety suites; 103 backend tests pass across offline auth, capability, policy, snapshot, sync, routes, and settings. The POS-session route-security assertion for `/api/sales-legacy/offline-snapshot` passes. The production frontend build has passed.
- A broader route-security run still reports the existing Pharmacy and Restaurant till-mode findings; it is not evidence of a Supermarket route failure. The frontend typecheck still reports existing diagnostics in unrelated modules and none in the changed Supermarket/offline files.
- Both PostgreSQL offline-sync integration tests pass against the explicitly approved loopback test database using `POS_TEST_ALLOW_LOCAL_DATABASE=true`. Their fixtures create signed, policy-enabled snapshots and clean up their operation, exception, and snapshot rows; the batch test stubs only the unrelated device-heartbeat update. Use a dedicated local `_test` database for routine or CI runs, and never substitute an unverified database.
- Authenticated browser/network-interruption and real browser-restart qualification remain unverified. During the qualification attempt, Chrome's Network throttling was set to Offline and `/api/pos/shifts/current` returned `net::ERR_INTERNET_DISCONNECTED`; the till later showed a signed snapshot and open shift. A single Logitech K120 keyboard (RWF 15,000) was placed in the basket, but payment did not produce an observed provisional receipt or queue entry: the payment dialog closed, the basket remained, and the queue still showed 0. No payment retry was made. DevTools still showed Offline at the final observation; restoring network mode and closing DevTools were interrupted by user interaction. Storage quota thresholds and safe device wipe/export behavior have automated unit coverage, but still need device/browser qualification.
- The reported live snapshot `403` is `POS_OFFLINE_DISABLED` when the effective company/till-type/register policy is disabled. A company administrator must explicitly enable the intended scope before a cashier can refresh a snapshot; this verification pass did not alter a live company's operating policy.

### Stage 6 — Store operations and manager controls

**Deliver**

- Shift open/close, cash float/movements, handover, daily reports, sales/stock/payment reconciliation, void/return/refund workflow, manager approvals, and audit review as applicable to configured services.
- Store-specific configuration for register, branch/warehouse, cashiers, taxes, payment methods, receipt output, and offline policy.
- Actionable manager exception queues for pending/failed payments, stock conflicts, and ambiguous/idempotency outcomes.

**Exit checks**

- Each operation has correct permissions, register/store scope, audit evidence, idempotency, and applicable online-only restrictions.
- Daily totals reconcile across the receipt, sale, stock ledger, tender records, shift, and accounting report.

### Stage 7 — Real-store qualification and release

**Deliver**

- A repeatable release checklist, test data, staff quick guide, rollback plan, monitoring/alerting, and support runbook.
- Qualification on the supported production browser/device sizes and approved scanner/printer setup. Do not qualify or imply a scale integration.
- Release manifest evidence for every enabled feature and explicit blocked status for anything not qualified.

**Exit checks**

- All focused frontend/backend tests, required integration tests, production build, route-security review, and full relevant suites pass.
- Cashier, manager, offline, recovery, receipt, stock, and accounting scenarios are demonstrated end to end using an authorized test store/register.
- No open blocker, fake integration, placeholder action, or unverified production assumption remains.
- Feature registry remains blocked until its own required evidence is complete. A local demo is not release approval.

## 10. Acceptance scenarios required before release

### Cashier and catalog

1. Open a correctly assigned supermarket register; confirm the store, branch, cashier, open shift, stock location, and network state are accurate.
2. Scan an ordinary barcode, search by name/SKU, select a category, and use Favorites. Confirm each adds the expected product once.
3. Scan an unknown, inactive, wrong-store, quarantined, expired, or out-of-stock product. Confirm no unintended basket change and a useful next action.
4. Add a `kg` product and a `g` product. Weigh them externally, enter quantities, verify price/unit and line totals, edit quantities, and verify exact arithmetic.
5. Add the same product repeatedly and verify aggregate stock validation and stable totals.

### Pricing, payment, and receipts

1. Verify configured taxes, price tier, promotion, discount, no-discount restrictions, and manager approval.
2. Complete a cash sale with exact cash and overpayment/change; complete each enabled tender and permitted split tender.
3. Verify invalid references, missing confirmation, insufficient payment, excess non-cash tender, disabled method, and unauthorized credit are rejected safely.
4. Complete a sale, intentionally retry its original request, and prove no duplicate invoice, stock movement, payment, journal, or receipt is created.
5. Verify receipt totals, tax, product units/quantities, cashier/store/register details according to privacy policy, print output, and reprint.

### Reliability, security, and operations

1. Lose connectivity before submission, during submission, after server commit, and during sync; verify the correct queued/pending/completed state each time.
2. Restart the browser with a queued sale and verify the queue remains, ordering is maintained, and the same operation identity is used.
3. Attempt cross-company, cross-register, missing-shift, revoked-device, unauthenticated, and insufficient-permission operations; confirm server rejection and audit behavior.
4. Run returns/voids, cash movement, shift close, and manager approvals through authorized workflows; reconcile expected versus counted cash.
5. Verify a damaged/expired snapshot, stock conflict, payment ambiguity, and accounting posting failure produce a visible manager-review outcome without replaying the sale.
6. Test supported touch targets, keyboard-only operation, scanner behavior, browser refresh, zoom, and smaller supported screen dimensions.

## 11. Test strategy and evidence

Every stage must include tests at the layer where the rule lives:

- **Frontend unit/component:** dedicated supermarket UI states, basket transitions, quantity parsing/arithmetic, focus management, payment validation, localization, and offline presentation.
- **Backend unit/controller/service:** tenant/register/shift ownership, permissions, price/tax/stock validation, payment state, idempotency, audit, and error mapping.
- **API security:** route middleware inventory plus controller/service review for every object ID and mutation.
- **End-to-end:** browser action through authenticated POS API to database result, stock/tax/payment/accounting changes, and receipt.
- **Offline/integration:** signed snapshot, queue, sync, conflict, idempotency, and restart using only an isolated local test database for database integration tests.
- **Visual/device:** desktop till, touch device, scanner wedge, approved receipt printer, accessible keyboard focus, and English/French/Kinyarwanda.

Use the repository's existing runners: frontend focused tests with `npm run test:unit -- <test files>`, frontend production build with `npm run build`, backend focused tests with `npm test -- --runInBand <test files>`, then the relevant full suites. Never run destructive integration fixtures against production or a shared database.

For each stage, retain:

- test command and pass/fail output,
- UI/browser evidence for each required state,
- request/response or database evidence with secrets and personal data removed,
- route/security review result,
- unresolved limitations and owner,
- explicit stage decision: `IN_PROGRESS`, `BLOCKED`, or `DONE`.

Do not mark a stage `DONE` while any listed exit check is unverified.

## 12. Delivery checklist

- [ ] Dedicated Supermarket Till page and component ownership; no `SalesLegacyPage` screen reuse.
- [ ] Supermarket-specific design reviewed against cashier tasks and the current Kubika design system.
- [ ] Every required flow has server contract, permission, audit, offline eligibility, error state, and tests documented.
- [ ] English, French, and Kinyarwanda reviewed in context.
- [ ] Rwanda weighing rules followed; no scale, label, or measured-PLU checkout.
- [ ] Online, offline, payment, stock, tax, receipt, shift, and recovery scenarios pass end to end.
- [ ] Frontend build, focused tests, backend tests, security review, and supported-device checks pass.
- [ ] Release gates and feature registry match actual evidence; unsupported capabilities remain blocked.
- [ ] Store staff can complete an ordinary day without a developer: open, scan, weigh externally/enter quantity, take payment, issue receipt, handle permitted exception, close, and reconcile.
