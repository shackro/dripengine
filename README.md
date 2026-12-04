# restaurant-engine

Express + PostgreSQL API for the public menu, menu media, canonical guest/staff
orders, and restaurant operations. PostgreSQL is the source of truth for menu
names, prices, add-ons, availability, and showcase content. The engine does not
accept submitted prices.

## Local setup

1. Install Node and pnpm, then run `pnpm install --frozen-lockfile`.
2. Install PostgreSQL, create a local development role/database, and start the
   server listening on loopback. The sample `.env.example` uses port `5433`.
3. Copy `.env.example` to `.env`, set `DATABASE_URL`, and set a random
   `STAFF_JWT_SECRET` of at least 32 characters. Keep `.env` private.
4. Run `pnpm db:setup` to apply the PostgreSQL-compatible baseline and seed the
   development restaurant/branch. The setup command accepts only a localhost
   database URL and does not alter a remote database.
5. To create the initial local owner, set `STAFF_ADMIN_EMAIL` and
   `STAFF_ADMIN_PASSWORD` in `.env`, then run `pnpm bootstrap:manager`.
6. Set `CORS_ORIGINS` to a comma-separated exact list of deployed frontend
   origins. HTTP `localhost` and `127.0.0.1` origins with an explicit port are
   allowed for local Vite development.
7. Start the server with `pnpm dev` (or `pnpm build && pnpm start`). `PORT`
   defaults to `4000`. `/health` is a liveness check; `/ready` verifies the
   database connection and required catalog tables. The start command applies
   pending migrations before the server begins accepting traffic.

Menu media is stored in PostgreSQL `bytea` (JPEG/PNG/WebP, 8 MiB maximum).
For local development, set `PUBLIC_API_BASE_URL=http://127.0.0.1:4000/api/v1`;
production uses the service URL in the Render blueprint.

The one-time legacy catalog importer is dry-run by default:
`pnpm db:import-cms --dry-run`. It reads `SOURCE_CMS_API_URL` and the
server-only `SOURCE_CMS_API_TOKEN`; it writes only when explicitly passed
`--apply` and `CONFIRM_PRODUCTION_CATALOG_IMPORT=YES`. It imports existing
menu/category/showcase data and verified image bytes once per restaurant.
The legacy CMS is not part of runtime menu, checkout, or staff traffic.

### Render deployment

The repository includes a Render Blueprint in `render.yaml`. Create a dedicated
PostgreSQL database (for example, on Neon), then set the Render environment
variables marked **sync false** in the dashboard. Choose the production
`STAFF_RESTAURANT_ID` and a new UUID for `DEFAULT_BRANCH_ID`. Set
`CORS_ORIGINS` to the exact Vercel site origin, and keep database URLs, source
CMS import tokens, and staff passwords out of Git and Vercel. The legacy CMS
URL/token are needed only for the guarded one-time catalog import.

The pre-deploy command applies versioned SQL migrations and creates the
configured restaurant/branch only when absent; it does not run the local demo
seed. Before the production server begins accepting traffic, it applies any
remaining migrations and performs the guarded catalog import once; later
starts skip the import marker without contacting the source CMS. After the
first successful deploy, open the Render Shell and run `pnpm bootstrap:manager`
once with `STAFF_ADMIN_USERNAME` (or set only
`STAFF_ADMIN_EMAIL` instead), `STAFF_ADMIN_PASSWORD`, and
`STAFF_RESTAURANT_ID` set.
Bootstrap never resets an existing password. Keep `STAFF_JWT_SECRET` stable
across deploys: rotating it invalidates staff sessions and saved Daraja credentials.

Set `DATABASE_URL` to the production PostgreSQL provider's connection string.
The engine enables TLS automatically for production and remote database
connections; local loopback PostgreSQL stays unchanged. Do not reuse the CMS
database. Before accepting orders, verify `/ready`, the Vercel site's CORS
origin, the public menu endpoint, and production Daraja settings. Sandbox
credentials must not be used for live payments.

### First owner

Set `STAFF_ADMIN_USERNAME` (or `STAFF_ADMIN_EMAIL`), `STAFF_ADMIN_PASSWORD`
(12+ characters), and `STAFF_RESTAURANT_ID` in the private local environment,
then explicitly run `pnpm bootstrap:manager`. The bootstrap creates an owner.
Username-based accounts sign in with their username; email-based accounts keep using their email.
Bootstrap is never automatic and will not overwrite an existing password.
If the configured account already exists as an active manager and needs to
become the first owner, run `pnpm bootstrap:manager -- --promote-existing-manager`
explicitly. This changes only that account's role and does not change its
password; ordinary bootstrap runs never promote an existing manager.
Further staff accounts are created by an authenticated owner or manager; password
hashes are stored in PostgreSQL. Staff can sign in with their username or work
email. Owners and managers can assign a **menu admin** role that can edit menu
items, categories, and images, but cannot administer staff, payments, or
operations.

The schema is PostgreSQL-compatible and can use a managed PostgreSQL provider
by configuring `DATABASE_URL`. This engine uses app-managed scrypt password
hashes and JWTs; it does not use Supabase Auth or the Supabase client SDK.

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
  Catalog data is always resolved against PostgreSQL; submitted prices are ignored.
- `GET /tabs/:orderId`, `POST /tabs/:orderId/append`, and
  `POST /tabs/:orderId/settle` require that token in
  `X-Order-Tracking-Token`. Each appended round is priced against the live database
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
  `is_available` from the PostgreSQL catalog. Items without a confirmed price
  cannot be ordered. Totals include each add-on quantity and are stored server-side.

### Public catalog and media

- `GET /menu?restaurantId=<UUID>` returns published categories and items. Items
  without catalog media use a category-matched Unsplash image as an illustration
  until restaurant photos are uploaded in the catalog admin.
- `GET /showcase?restaurantId=<UUID>` returns featured items.
- `GET /homepage-showcase?restaurantId=<UUID>` returns active homepage slides.
- `GET /media/:mediaId` returns a public, immutable cached image.
- Authenticated `GET /ops/catalog`, `POST/PATCH/DELETE /ops/catalog/categories`,
  `POST/PATCH/DELETE /ops/catalog/items`, and `POST/DELETE /ops/catalog/media`
  provide restaurant-scoped catalog administration.
- Menu-admin, manager, and owner roles can manage catalog content. Only owners
  and managers can manage staff, promotions, and financial settings.

### Staff authentication and operations

- `POST /auth/login` `{identifier,password}` (username or email) returns a staff access token and
  database-backed user profile; `GET /auth/me` returns the current profile.
- `GET /ops/orders`, `POST /ops/orders`, `PATCH /ops/orders/:id/status`
  `{status,riderName?,riderPhone?}`, `POST /ops/orders/:id/payment`
  `{method:"cash"|"manual_mpesa",receiptReference?}`.
- `GET /ops/payments/daraja`, `PUT /ops/payments/daraja` manage Daraja settings.
  Manager access is required; credential fields are never returned by the API.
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

Staff role policy: owners and managers can manage staff, promotions, showcase
content, and menu inventory; menu admins can edit only catalog data; cashiers
and kitchen staff receive only their assigned work screens. Owners and managers
have full access. Managers and cashiers can create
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

The source CMS importer is migration-only. Keep its credentials on the server
and remove them after importing and validating the catalog. Never put its
token in frontend `VITE_` variables or send it in chat.

## Validation

- `pnpm build`
- `pnpm test`

Run `pnpm db:setup` for a local development database. It applies the baseline,
all versioned migrations, and local seed data. Keep `.env` local/private; the
checked-in `.env.example` contains placeholders only. Render runs migrations
before bootstrapping its configured restaurant and branch.
