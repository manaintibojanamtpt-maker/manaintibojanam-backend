# Kova House — Storefront Implementation Foundation

Status: discovery and architecture plan only. No tenant has been provisioned and no customer-facing production deployment has been created.

## Goal

Onboard Kova House (Marteru Palakova) as an isolated BhojanOS tenant and serve its branded storefront through the existing tenant storefront runtime. Do not fork the Inti Bojanam application or create a second Firebase project merely for branding.

## Repository audit

- Primary platform repository: `manaintibojanamtpt-maker/manaintibojanam-backend`.
- The platform is a React + TypeScript + Vite application with an Express/Firebase backend.
- `src/context/TenantContext.tsx` resolves tenant storefront paths using the existing `/k/:slug` convention and applies tenant-specific PWA manifest metadata.
- `src/pages/Menu.tsx` and `src/pages/Checkout.tsx` already consume the active tenant context.
- `src/services/api.ts` exposes tenant-aware menu access and the active tenant identifier.
- `firestore.rules` contains tenant membership and payment-settlement protections. Payment settlement must remain server-only.
- `server.ts` already registers marketplace, owner order, menu, category, coupon and payment services.
- The root `vite.config.ts` already configures the PWA plugin. Avoid changing shared hosting targets or global PWA behavior for a single tenant.

## Recommended tenant identity

The following values are proposed identifiers only. They are not provisioned in Firestore:

- Display name: Kova House
- Storefront slug: `kova-house`
- Brand line: The Taste of Marteru
- Business category: Traditional Andhra sweets
- Preferred locale: English + Telugu
- Theme: warm ivory, deep cocoa brown, muted gold

The owner must approve legal business name, phone, address, GST/FSSAI details (if applicable), product claims, prices, ingredients, allergens, shelf life, storage instructions, delivery coverage and policies before launch.

## Architecture decision

Use the existing tenant storefront route and owner portal. Provision a new tenant through the existing owner/platform onboarding workflow and assign owner membership through the established provisioning API. Do not manually write a tenant document or grant ownership from a client.

Use the existing catalogue/order/payment abstractions where they meet the requirements. Extend them through backwards-compatible optional fields and server-side validation. Do not alter existing tenant behavior.

## Product model extension required

Traditional sweets require variant-level stock and pricing. Model each product with:

- `tenantId`, `name`, `slug`, `description`, `categoryId`, `images`, `isPublished`
- `ingredients`, `allergens`, `storageInstructions`, `shelfLife` as owner-entered, approval-gated content
- `variants[]`: stable variant id, label (e.g. 250g/500g/1kg), net weight, price in paise, compare-at price (optional), SKU, stock quantity, stock mode (in_stock/sold_out/preorder), preorder lead time and dispatch-date rules
- Optional batch metadata: batch id, manufactured date, best-before date, packed date and dispatch eligibility

The backend must validate tenant ownership, variant availability, price and inventory in a transaction when creating an order. The client must never determine authoritative price, stock, payment status or delivery charge.

## Checkout and payments

- Reuse the platform's existing Cashfree/Razorpay payment factory and verified webhook handlers.
- Create payment intents server-side from server-resolved cart line items and prices.
- Verify provider signature, order id and amount on the server.
- Make webhook processing idempotent and preserve the existing payment audit trail.
- Keep payment settlement fields server-only under Firestore rules.
- Support guest order access only through the existing scoped guest-token mechanism.
- Delivery integrations must be enabled only after owner-selected courier/serviceability and rate rules are configured.

## Owner operations

Use existing owner order, menu, category, coupon and analytics surfaces. Add sweets-specific product variant and batch controls as additive features. Owner actions must be authenticated, tenant-scoped and audited.

Order lifecycle: placed → accepted/rejected → preparing → packed → dispatched → delivered, with cancellation/refund transitions governed by existing command services.

## Implementation sequence

1. Tenant onboarding: provision isolated tenant, owner membership, slug, branding and operating settings through trusted platform provisioning.
2. Storefront theme: tenant-specific Kova House theme, homepage sections, category presentation and SEO metadata.
3. Catalogue: variant pricing, variant stock, preorder scheduling, product details and owner-approved content.
4. Cart/checkout: server-authoritative quote, address/PIN validation, delivery methods, coupons and guest checkout.
5. Payments: existing provider abstraction, verified webhooks, idempotency and reconciliation.
6. Operations: owner order queue, status transitions, batch/expiry metadata, customer contact and analytics.
7. PWA/localization: tenant manifest, install experience, offline fallback, English/Telugu strings and mobile viewport verification.
8. Release: tenant isolation tests, payment tests, E2E checkout, accessibility, SEO, PWA audit, staging sign-off and controlled production rollout.

## Mandatory release gates

- Existing OrderBhojan and Inti Bojanam builds and critical tests remain green.
- Tenant A cannot read, mutate or subscribe to tenant B data.
- Public catalogue endpoints expose only published products for the requested tenant.
- Order creation recalculates price, discounts, tax, shipping and stock on the server.
- Duplicate checkout and duplicate payment webhook tests pass.
- Client cannot mark an order paid or alter payment verification fields.
- Preorder dispatch dates obey configured lead time and capacity.
- No fabricated FSSAI, ingredient, allergen, shelf-life or pricing claims.
- PWA manifest and service worker are verified on Android Chrome and desktop.
- Production deployment is not performed until Kova House owner approvals and tenant credentials/configuration are available.

## Explicitly not done yet

This foundation document does not claim that the Kova House tenant, product catalogue, payment credentials, WhatsApp sender, domain, or production deployment exist. No live Firestore data or production hosting configuration has been changed.


## Confirmed demo decisions

- Preferred URL: `kova-house.bhojanos.com` (requires DNS and hosting domain attachment before it can resolve publicly).
- Demo catalogue: placeholder entries only, with no prices or factual ingredient, allergen, FSSAI or shelf-life claims.
- Owner access: pending; no owner account or membership is provisioned.

## Phase 1 implementation status

- Added a premium responsive Kova House storefront preview at `/preview/kova-house`.
- Added a tenant-specific storefront renderer for the `kova-house` tenant slug.
- Added tenant slug resolution for BhojanOS-owned subdomains while preserving the existing `/k/:slug` path behavior.
- Added unit coverage for path-based slug resolution, tenant subdomain resolution and reserved/unrelated hostnames.
- The storefront uses illustrative visual placeholders rather than generated or unlicensed product photography.
- Product weights are demonstration selectors only. They do not create cart lines or represent live inventory or prices.
- Checkout, customer accounts, order placement, payment collection, owner dashboard provisioning and WhatsApp notifications are not enabled in this preview.

## Verification boundary

GitHub source files and commits were updated, but this environment did not execute the repository's Node test suite, TypeScript compiler, browser automation, Firestore emulator or hosting verification. Treat the code as an implementation preview awaiting CI/local verification, not as a production-ready release. No production deployment, DNS change, Firestore write, payment credential change or owner provisioning was performed.
