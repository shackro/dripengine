# restaurant-engine

Express + PostgreSQL API for canonical guest/staff orders and restaurant operations.
Strapi remains the authoritative source for menu names, prices, add-ons, and
availability. The engine does not accept submitted prices. It supports manual
M-Pesa verification by staff and optional Daraja STK Push collection.

## Local setup

1. Install Node and pnpm, then run `pnpm install --frozen-lockfile`.
2. Install PostgreSQL, create a local development role/database, and start the
   server listening on loopback. The sample `.env.example` uses port `5433`.
3. Copy `.env.example` to `.env`, set `DATABASE_URL`, and set a random
   `STAFF_JWT_SECRET` of at least 32 characters. Keep `.env` private.
4. Optionally configure `CMS_API_URL` (defaults to
   `https://dripbgcms.onrender.com/api`) and `STRAPI_API_TOKEN` as a private
   environment fallback. Managers and CMS
   admins can configure or replace the Strapi URL and token from the
   authenticated control room; the token is encrypted at rest and is never
   returned to the browser.
5. Run `pnpm db:setup` to apply the PostgreSQL-compatible baseline and seed the
   development restaurant/branch. The setup command accepts only a localhost
   database URL and does not alter a remote database.
6. To create the initial local manager, set `STAFF_ADMIN_EMAIL` and
   `STAFF_ADMIN_PASSWORD` in `.env`, then run `pnpm bootstrap:manager`.
7. Set `CORS_ORIGINS` to a comma-separated exact list of deployed frontend
   origins. HTTP `localhost` and `127.0.0.1` origins with an explicit port are
   allowed for local Vite development.
8. Start the server with `pnpm dev` (or `pnpm build && pnpm start`). `PORT`
   defaults to `4000`. `/health` is a liveness check; `/ready` also verifies the
   database connection and returns an error if PostgreSQL is unavailable.

### Render deployment

The repository includes a Render Blueprint in `render.yaml`. Create a dedicated
PostgreSQL database (for example, on Neon), then set the Render environment
variables marked **sync false** in the dashboard. Use the same
`STAFF_RESTAURANT_ID` as the published CMS menu and choose a new UUID for
`DEFAULT_BRANCH_ID`. Set `CMS_API_URL` to `https://dripbgcms.onrender.com/api`,
`CORS_ORIGINS` to the exact Vercel site origin, and keep the database URL,
Strapi token, and manager password out of Git and Vercel.

The pre-deploy command applies versioned SQL migrations and creates the
configured restaurant/branch only when absent; it does not run the local demo
seed. After the first successful deploy, open the Render Shell and run
`pnpm bootstrap:manager` once with `STAFF_ADMIN_USERNAME` (or set only
`STAFF_ADMIN_EMAIL` instead), `STAFF_ADMIN_PASSWORD`, and
`STAFF_RESTAURANT_ID` set.
Bootstrap never resets an existing manager password. Keep `STAFF_JWT_SECRET`
stable across deploys: rotating it invalidates staff sessions and prevents
decrypting saved CMS/Daraja credentials.

Set `DATABASE_URL` to the production PostgreSQL provider's connection string.
The engine enables TLS automatically for production and remote database
connections; local loopback PostgreSQL stays unchanged. Do not reuse the CMS
database. Before accepting orders, verify `/ready`, the Vercel site's CORS
origin, the CMS menu/API connection, and production Daraja settings. Sandbox
credentials must not be used for live payments.

### First manager

Set `STAFF_ADMIN_USERNAME` (or `STAFF_ADMIN_EMAIL`), `STAFF_ADMIN_PASSWORD`
(12+ characters), and `STAFF_RESTAURANT_ID` in the private local environment,
then explicitly run `pnpm bootstrap:manager`. Username-based manager accounts
sign in with their username; email-based accounts keep using their email.
Bootstrap is never automatic and will not overwrite an existing password.
Further staff accounts are created by an authenticated manager; password
hashes are stored in PostgreSQL. Staff can sign in with their username or work
email. Managers can assign the **CMS admin** role from the control room; that
account is limited to the CMS settings page at `/cms-settings`.

The schema is PostgreSQL-compatible and can be migrated to Supabase PostgreSQL
later by applying the migration there and configuring `DATABASE_URL`. This
engine uses app-managed scrypt password hashes and JWTs; it does not use
Supabase Auth or the Supabase client SDK.

## API

All routes below are under `/api/v1`.

### Guest

- `POST /orders/checkout`: camelCase checkout payload: `branchId?`,
  `customerName?`, `customerPhone?`, `fulfillment` (`dine_in`, `takeaway`, or
  `delivery`), `tableId?`, `deliveryAddress?`, `paymentMethod`
  (`manual_mpesa` or `stk_push`; required), `paymentReference` (required for
  manual M-Pesa), and
  `items` containing
  `dishId`, `quantity`, optional `spiceLevel`, `specialInstructions`, and
  `addons[{dishId,quantity}]`. `dine_in` requires `tableId`; delivery requires
  `deliveryAddress`; STK Push requires a Kenyan `customerPhone`. Set
  `Idempotency-Key` to make retries safe. Response is a normalized order
  (`id`, timestamps, customer/fulfillment/status/payment fields, `total`, and
  normalized items); it includes a tracking token, a payment message, and a
  WhatsApp handoff URL when applicable.
- `GET /orders/:orderId/track` reads order progress using the
  `X-Order-Tracking-Token` returned by checkout.
- `POST /tabs/open` opens one pay-after-meal tab for a branch/table. It accepts
  the normal menu item IDs and quantities, returns an order tracking token, and
  rejects another active tab at that table.
- `GET /tabs/:orderId`, `POST /tabs/:orderId/append`, and
  `POST /tabs/:orderId/settle` require that token in
  `X-Order-Tracking-Token`. Each appended round is priced against the live CMS
  catalog, stored separately with an idempotency key, and added to the running
  bill. The tab remains open until staff records cash/manual M-Pesa or a valid
  Daraja callback confirms the full STK amount. Customer requests for cash or
  manual M-Pesa are not treated as completed payments.
- `GET /payments/options` reports whether STK Push is configured for the
  default branch. `POST /payments/daraja/callback` accepts Daraja callbacks and
  confirms a payment only when checkout IDs, receipt, amount, and phone match.
- `POST /orders` remains available for the original snake_case
  `{branch_id,order_type,items:[{cms_item_id,qty}],table_number,
  delivery_address,customer_phone}` clients. `takeaway` is now supported too.
- Both paths resolve all item/add-on names, prices, restaurant ownership, and
  `is_available` from Strapi. Missing availability data is treated as
  unavailable. Items without a confirmed CMS price cannot be ordered. Totals
  include each add-on quantity and are stored server-side.

### Staff authentication and operations

- `POST /auth/login` `{identifier,password}` (username or email) returns a staff access token and
  database-backed user profile; `GET /auth/me` returns the current profile.
- `GET /ops/orders`, `POST /ops/orders`, `PATCH /ops/orders/:id/status`
  `{status,riderName?,riderPhone?}`, `POST /ops/orders/:id/payment`
  `{method:"cash"|"manual_mpesa",receiptReference?}`.
- `GET /ops/payments/daraja`, `PUT /ops/payments/daraja` manage Daraja settings.
  Manager access is required; credential fields are never returned by the API.
- `GET /ops/settings/cms`, `PUT /ops/settings/cms` manage the Strapi REST API
  URL and token. Manager or CMS admin access is required; CMS admins are
  restricted to the CMS settings screen and cannot manage staff, payments,
  inventory, or other control-room features. Saved tokens are encrypted with
  AES-256-GCM using a key derived from `STAFF_JWT_SECRET`, and are never
  returned. Rotating that secret requires the token to be entered again. Use an
  HTTPS URL ending in `/api`; HTTP is accepted only for localhost development.
  The API token must have the `find` and `update` permissions for the Menu Item
  and Homepage Showcase Slide content types in Strapi (or a full-access token).
- `GET /ops/inventory`, `PATCH /ops/inventory/:documentId`
  `{isAvailable?,stockQuantity?,parLevel?}`. Setting stock to zero
  automatically disables the published menu item; it cannot be re-enabled
  until stock is raised above zero.
- `GET /ops/content/showcase`,
  `PATCH /ops/content/showcase/:documentId` manage and publish homepage
  showcase copy, media, ordering, layout, height, and autoplay settings.
- `GET/POST /ops/promotions`, `PATCH /ops/promotions/:id`.
- `GET /ops/payments`, `GET/POST /ops/staff`,
  `PATCH /ops/staff/:id/active` `{active}`,
  `PATCH /ops/staff/:id/access` `{role?,workScreens?}`.
- Public `GET /promotions` lists active, date-valid promotions and accepts an
  optional `restaurantId` filter.

Staff role policy: managers can manage staff, promotions, showcase content,
and menu inventory; CMS admins can only manage the restaurant's Strapi
connection; cashiers and kitchen staff receive only their assigned work
screens. Managers always have full access. Managers and cashiers can create
orders and record payments; managers,
cashiers, and kitchen staff can view/update orders. Every staff lookup and
operation is scoped to the restaurant from `staff_profiles`, and order/payment
queries are additionally constrained to branches belonging to that restaurant.
Deactivated profiles are rejected on every request even while their access
token remains unexpired.

Manual M-Pesa orders remain `verification_pending` and are hidden from kitchen
queues until a staff member verifies the receipt. Daraja STK Push is only
offered when configured. Payment is marked paid only after a valid callback;
failed, duplicate, or mismatched callbacks do not confirm payment. Staff can
advance paid orders through preparation, delivery dispatch, and delivery
completion, assigning a rider at dispatch. Customer tracking uses a random
token whose SHA-256 hash is stored in the database.

Managers configure Daraja in the admin screen with consumer key, consumer
secret, passkey, shortcode, account type, environment, and a public HTTPS
callback URL ending in `/api/v1/payments/daraja/callback`. The three credentials
are encrypted at rest with AES-256-GCM using a key derived from
`STAFF_JWT_SECRET`; rotating that secret requires credentials to be re-entered.
The callback must be reachable by Safaricom. Test STK Push in sandbox before
enabling production.

Managers configure Strapi in the CMS access tab; CMS admins use the dedicated
CMS settings screen. In Strapi Admin, open **Settings → API Tokens**, create a
custom-scope token, and grant `find` and `update` for **Menu Item** and
**Homepage Showcase Slide**. Copy the token when Strapi displays it, then paste
it directly into the control room over HTTPS. Create a different token for
each Strapi instance (local and hosted); save each token in the matching engine
CMS settings page. Saving first verifies that the token can read Menu Items;
rejected credentials are not stored. After the new token is verified, revoke
the replaced token in that Strapi instance. Never put API tokens in frontend
`VITE_` variables or send them in chat.

Keep the browser's `VITE_STRAPI_URL` and the engine's `CMS_API_URL` pointed at
the same Strapi instance. For local development, the browser can use the
machine's LAN address while the engine uses `http://127.0.0.1:1337/api`. For a
hosted deployment, configure both sides for that hosted Strapi and use a token
created by that exact instance; local and hosted tokens are not interchangeable.

Each restaurant's CMS API token is encrypted at rest with AES-256-GCM and bound
to that restaurant; it is never returned by the settings API. Environment
variables remain a fallback until an administrator saves a
restaurant-specific configuration.

## Validation

- `pnpm build`
- `pnpm test`

Apply `supabase/migrations/202611250001_order_payments_daraja.sql` after the
baseline schema before using Daraja or the added order/payment fields. Apply
`supabase/migrations/202611300001_dine_in_tabs.sql` to enable tab state,
one-active-tab-per-table enforcement, and idempotent order-round history. Run
`pnpm db:setup` for a local development database. Keep `.env` local/private;
the checked-in `.env.example` contains placeholders only. The local setup
script applies every migration in filename order, including
`202611300002_admin_control_room.sql`; apply that migration to a remote
PostgreSQL database before using work-screen permissions. Apply
`202611300003_cms_api_settings.sql` before using CMS settings and
`202612010001_cms_admin_staff_role.sql` before creating CMS admin staff
accounts.
