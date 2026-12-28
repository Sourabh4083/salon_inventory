# Salon Inventory & Billing

A web application for running the back office of a salon, hair-replacement and wig shop: stock, customer
billing, purchase orders, staff, expenses and sales reports, for two roles (Owner and Manager).

It is built for daily use at the counter on a phone, tablet or PC. Every stock change is recorded in a
ledger, money is handled in integer paise, and all permissions are enforced on the server.

![Next.js](https://img.shields.io/badge/Next.js-16-black)
![React](https://img.shields.io/badge/React-19-149eca)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791)
![Prisma](https://img.shields.io/badge/Prisma-7-2d3748)
![Tests](https://img.shields.io/badge/tests-Vitest-6e9f18)

## Contents

- [Features](#features)
- [Roles and permissions](#roles-and-permissions)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Environment variables](#environment-variables)
- [Scripts](#scripts)
- [Database and migrations](#database-and-migrations)
- [Business rules](#business-rules)
- [Testing](#testing)
- [Deployment](#deployment)
- [WhatsApp setup (Meta, free)](#whatsapp-setup-meta-free)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [License](#license)

## Features

### Inventory

- **Products** with auto-generated numbers (`PRD-000001`), category, unit, unique SKU and barcode, selling
  price, owner-only cost price, location and notes. Products are archived rather than deleted, so history
  is kept.
- **Stock ledger**: every quantity change writes one `StockMovement` (initial stock, stock in, sale,
  adjustment, bill cancelled, bill edited) with the previous and new quantity, a note and the user.
- **Low Stock** and **Out of Stock** screens, driven by a shop-wide threshold with an optional per-product
  override.
- **Barcode**: USB scanners (type and Enter), search by code, and phone-camera scanning at `/scan`.
- **Categories** are managed by the owner in Settings. A category can be marked **Needs servicing**, which
  starts servicing reminders on the Calls page when its products are sold.
- **Purchase orders** (`ORD-000001`): add products to an order (new products can be created while
  ordering), mark lines received as deliveries arrive (stock goes up on receipt), and the order stays
  active until everything is received or the owner closes it. Each order has a payment method and can
  record the CGST and SGST amounts from the supplier's bill. The money (including GST) leaves Cash or
  Bank when the order is placed; closing an order refunds what never arrived. Orders placed before this rule have no
  payment date and are paid on each delivery instead.
- **Prices & Margins** (owner): cost, selling price, profit per unit, margin and stock value, with inline
  price editing.

### Billing

- **New Bill**: scan or search products, tap saved salon services or add a one-off service, set quantity
  and price per line, discount, and payment by Cash, UPI or Card. Completing a bill saves it as
  `BILL-000001` and reduces stock in the same transaction. Prices are copied onto the bill, so later
  catalogue changes never alter old bills.
- **Split payment**: one bill can be paid by several methods (for example part Cash, part UPI). The
  parts must add up to the amount paid.
- **Handled by**: the employees who worked on the customer can be saved on the bill (several allowed).
- **Open bills**: for a customer still in the shop, the manager picks one or more employees handling
  them (shown as chips), adds products and services as they are used, and taps **Keep open**. Open bills
  show as cards on the Bills page; the bill is completed when the customer pays, or discarded. Stock
  changes only on completion.
- **Pay later**: part or nothing paid at the counter, with the balance tracked on the bill and collected
  in one or more later payments. Customer name and phone are required.
- **Returning customers**: customers are remembered from past bills by the last 10 digits of their
  phone number (there is no separate customer table). The bill screen suggests names and numbers as
  you type, shows the customer's visit history, and notes when a customer came after a call from the
  Calls page.
- **Safe retry**: a new bill (and a new purchase order) is kept as a draft on the device and saved with
  a one-time request key, so pressing Save again after a lost connection never creates it twice.
- **Bills list** with search, status and date filters, an "unpaid" view, customer, handled-by and
  billed-by columns, and a printable receipt sized for 80 mm thermal rolls or A4.
- **WhatsApp**: a button opens WhatsApp (`wa.me`) with a message for the customer that includes a secret
  bill link (`/b/<code>`). The link works for 10 days without a login and lets the customer view the bill
  and download it as a PDF. The owner can turn a link off.
- **Owner only**: edit a completed bill (stock, reports, profit and servicing reminders follow), cancel
  a bill (stock is put back), remove a payment, manage the services catalogue.

### Shop operations

- **Expenses**: day-to-day spending with amount, description and payment method.
- **Calls**: new-customer leads (phone numbers from JustDial, WhatsApp or callers), pasted several at a
  time; invalid numbers and numbers already in the list are flagged. Tap to dial or open WhatsApp, log
  the result (Coming, Call back, Will call us, No answer, Not interested) with a follow-up date and note.
  Numbers are sorted into To call today, Coming, Call later, No date and Closed. "I will come" without a
  day and "we will call you" wait under No date; after a month they show in To call today. A lead closes automatically as Visited when a
  bill is made for the same number.
- **Wig servicing reminders**: selling a product from a Needs servicing category adds a card to Calls,
  due 25 days later. A later bill from the same number (15 or more days on) counts as the servicing
  visit and starts the next 25 days. Seven months after purchase the same card becomes a replacement
  reminder. Editing or cancelling a bill updates its reminders.
- **Customers (CRM)**: one list of everyone who bought, called or messaged, made by itself from bills
  with a phone number, numbers added on Calls and incoming WhatsApp messages. Each customer has where
  they first came from (WhatsApp ad, WhatsApp, walk-in, JustDial, Instagram, ...; the first contact
  decides), tags, notes and birthday. Lists: Due for servicing / replacement, Owes money, Not visited
  in 60+ days, New this month, Messaged but never came; search and filter by source or tag; Excel
  export. Each customer's page shows visits, spending, what they owe and one timeline of WhatsApp
  messages, bills, payments and calls. Visits and money are always read from bills, never copied.
- **WhatsApp (free)**: incoming messages arrive through Meta's WhatsApp Cloud API webhook
  (receive-only). A message from a Click-to-WhatsApp ad is tagged with the ad; someone new is added
  to Calls. Replies and reminders go out through `wa.me` links with the text already typed (Servicing
  due, Replacement due, We miss you, Payment reminder; editable in Settings), so staff press Send in
  WhatsApp. Sending a servicing reminder is noted on Calls and the follow-up call moves 2 days on;
  "Send today's reminders" walks through everyone due. WhatsApp chats are kept for good.
- **WhatsApp chats**: the list and the open chat stay on screen while switching chats; only the messages
  are fetched, and new ones appear within about 8 seconds. Note what the customer said (with an optional
  note, shared with Calls). Filter by Waiting / Open / Done, by Follow up / Coming / No date, by campaign,
  or by dates: tap one day for that day, two days for everything between them.
- **WhatsApp templates and bulk messages** (Settings → WhatsApp settings, owner): write a message with an
  optional photo, send it to Meta for approval and see when it is approved. An approved offer goes to all
  billed customers, a tag, customers who have not come for 60+ days, WhatsApp chats without a bill, or
  pasted numbers. It sends while the page is open and can be continued later; nobody gets it twice. Every
  offer has a **Stop offers** button.
- **STOP**: a customer who taps Stop offers or writes STOP gets nothing more that the shop starts: no bulk
  messages, templates, servicing or replacement reminders, payment reminders or "we miss you" texts. The
  server refuses them too. Staff can still type an answer in the chat, call, and send a bill. Only staff can
  turn messages on again (customer page or chat), when the customer asks for it.
- **Employees**: staff records, masked Aadhaar number, document uploads (JPG, PNG, WebP or PDF up to
  4 MB, stored in PostgreSQL), monthly salary, salary payment log and cash advances.
- **Attendance**: a day list (Present, Holiday, Absent; Half day under More) with an All present
  button, a month grid to check and fix any day, a list of days nobody marked, Shop closed days
  (owner), and month totals with the pay cut and extra pay they produce.
- **Sales Reports** (owner): pick Today, Yesterday, 7 days, 30 days, This month or custom dates. Four
  clickable cards open their own view:
  - **Sales**: products sold, services done, discounts, sales by day and money received.
  - **Money spent**: cost of products sold or used in the shop, shop expenses and staff pay (a daily share of
    each salary).
  - **Profit**: Sales − Money spent, with where the money went.
  - **Cash vs Bank**: running balances from the opening amounts the owner counted, with every bill
    payment, expense, order and salary taken from Cash or Bank by its payment method, and a passbook
    of every entry.
  - **Marketing**: customers who came to the shop (counted on the day they were billed): from WhatsApp
    ads vs organic (everyone else, including bills without a phone), what they spent, new enquiries
    by source, results per ad, ad spend (expenses ticked "ad spend"), cost per ad customer and sales per
    ₹1 of ads, new vs returning customers, top customers, customers not seen for 60+ days.
- **Cash moved to bank**: record a deposit; Cash goes down and Bank goes up by the same amount. It is not
  spending, so profit does not change.
- **Owner withdrawals**: money one of the partners takes from the shop, with totals per owner. It lowers
  Cash or Bank but not profit. Owner names are set in Settings.
- **Excel export** (owner): products, bills, sales report, expenses, salaries, stock activity and customers.

### Platform

- **Dashboard** with stock KPIs, low-stock and out-of-stock lists, quick actions and, for the owner,
  sales and gross profit today.
- **Night mode**: a sun/moon button in the side menu, remembered per device. The night palette is a warm
  charcoal with soft off-white text and muted accents; receipts always print black on white.
- **Responsive**: sidebar on desktop and tablet, slide-out menu on phones, tables become cards.
- **Audit log** of important events (logins, product and user changes, bills, payments, discarded open
  bills, settings).

## Roles and permissions

| Capability | Owner | Manager |
| --- | :---: | :---: |
| Dashboard, product list and details, barcode scan | ✓ | ✓ |
| Add products, edit basic product information | ✓ | ✓ |
| Add stock, reduce stock | ✓ | ✓ |
| Adjust stock to a counted quantity | ✓ | – |
| See cost prices, change prices, Prices & Margins | ✓ | – |
| Archive, restore or delete products | ✓ | – |
| Stock Activity (movement ledger) | ✓ | – |
| Create bills, open bills, print receipts | ✓ | ✓ |
| Record payments on pay-later bills | ✓ | ✓ |
| Send a bill on WhatsApp | ✓ | ✓ |
| Turn WhatsApp messages on or off for a customer | ✓ | ✓ |
| Make WhatsApp templates, send bulk messages | ✓ | – |
| Edit or cancel bills, remove payments, turn off a bill link, manage services | ✓ | – |
| View purchase orders, mark deliveries received | ✓ | ✓ |
| Place purchase orders, adding new products while ordering (no costs for the manager) | ✓ | ✓ |
| Edit and close purchase orders, see order costs | ✓ | – |
| Record expenses | ✓ | ✓ (own entries, today only) |
| Note an employee advance | ✓ | ✓ (today only) |
| See, total or remove employee advances | ✓ | – |
| Calls (leads) | ✓ | ✓ |
| Mark attendance, see attendance days | ✓ | ✓ |
| Mark a Shop closed day, change a month after its salary is paid, see pay amounts | ✓ | – |
| Employee names, designation, phone and joining date | ✓ | ✓ |
| Salaries, personal details, documents, salary payments | ✓ | – |
| Sales Reports, Cash vs Bank, cash deposits, owner withdrawals, Excel export | ✓ | – |
| Users, business settings, categories, owner names, audit log | ✓ | – |

The matrix lives in [`src/lib/permissions.ts`](src/lib/permissions.ts). It is enforced in every server
action (`requirePermission`) and page (`requirePermissionPage`), in addition to the route proxy and the
hidden navigation. Cost prices are stripped on the server before a manager's page or action result is
sent to the browser.

## Tech stack

| Layer | Choice |
| --- | --- |
| Framework | Next.js 16 (App Router, Server Components, Server Actions), React 19, TypeScript 5 |
| UI | Tailwind CSS 4, shadcn/ui on Base UI, Lucide icons, Sonner toasts |
| Forms and validation | React Hook Form, Zod 4 |
| Database | PostgreSQL 18, Prisma 7 with the `@prisma/adapter-pg` driver adapter |
| Auth | Argon2id password hashing, signed HttpOnly session cookie (`jose`, HS256) |
| Barcode | `@zxing/browser` |
| Spreadsheets | `xlsx` (seed import and Excel export) |
| Tests | Vitest against a real PostgreSQL database |

## Architecture

```
Browser
  │
  ▼
src/proxy.ts            redirects anonymous visitors, blocks owner-only paths
  │
  ▼
Pages (Server Components)  ──►  src/lib/services/*  ──►  Prisma  ──►  PostgreSQL
Server Actions             ──►  (business rules,
src/app/actions/*               transactions, audit)
  ▲
  │ Zod schemas (src/lib/validation/schemas.ts)
```

- **Pages** read through the service layer and render on the server. There is no client-side data
  fetching library.
- **Server Actions** validate input with Zod, check the permission, call one service function and
  revalidate the affected paths. They return `{ ok, data }` or `{ ok: false, error, fieldErrors }`.
- **Services** hold every business rule. Anything that changes stock or money runs in a database
  transaction with row locks.
- **The proxy** is a first line of defence only. The real authorisation is a fresh database lookup of
  the user in layouts, pages and actions, so a disabled account loses access immediately.

## Project structure

```
prisma/
  schema.prisma            Data model
  migrations/              SQL migrations, including the number sequences
  seed.ts                  Demo users, categories, settings and inventory import
scripts/
  db-start.ts              Starts the embedded PostgreSQL server for development
data/
  Hair accesories.xlsx     Optional stock sheet imported by the seed
  db/                      Embedded PostgreSQL data (git-ignored)
src/
  proxy.ts                 Route protection
  app/
    login/                 Login page
    (app)/                 Authenticated area: dashboard, billing, inventory, orders, expenses,
                           calls, reports, pricing, employees, attendance, activity, users, settings, scan
    b/[token]/             Public bill page and PDF behind the secret WhatsApp link
    actions/               Server Actions
    api/                   File routes: Excel export, employee documents
    globals.css            Design tokens for the day and night palettes, print styles
  components/
    ui/                    shadcn/ui primitives
    app/                   Application components
  lib/
    auth/                  Password hashing, session cookie, token, guards
    services/              Business logic, one file per area
    validation/            Zod schemas
    permissions.ts         Role to permission matrix
    stock-status.ts        IN_STOCK / LOW_STOCK / OUT_OF_STOCK rule
    money.ts               Paise arithmetic
    timezone.ts            Salon timezone helpers (Asia/Kolkata)
  generated/prisma/        Generated Prisma client
tests/                     Vitest suites; tests/http runs against a live server
```

## Getting started

### Prerequisites

- Node.js 20.9 or newer (developed on Node 22) and npm
- No PostgreSQL install is needed for development; an embedded server is included

### Install and run

```bash
npm install                 # also generates the Prisma client
cp .env.example .env        # the defaults point at the embedded database

npm run db:start            # terminal 1: PostgreSQL on 127.0.0.1:5433, keep it running

npm run db:deploy           # terminal 2: apply migrations
npm run db:seed             # demo accounts, categories, inventory
npm run dev                 # http://localhost:3000
```

### Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Owner | `owner@salon.local` | `Owner@Salon2026!` |
| Manager | `manager@salon.local` | `Manager@Salon2026!` |

Set `SEED_OWNER_PASSWORD` and `SEED_MANAGER_PASSWORD` before seeding to use different passwords. Change
them before any real deployment.

The seed is idempotent. It creates the two accounts, 13 product categories, business settings (INR,
low-stock threshold 4) and the shop inventory, imported from `data/Hair accesories.xlsx` when that file
exists and from a built-in list otherwise.

## Environment variables

Copy `.env.example` to `.env`. The file is git-ignored; never commit secrets.

| Variable | Required | Purpose |
| --- | :---: | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string used by Prisma and the app |
| `SESSION_SECRET` | yes | Secret that signs session cookies. Use a long random value in production |
| `APP_URL` | yes | Public URL. When it starts with `https`, the session cookie is marked `Secure` in production |
| `TEST_DATABASE_URL` | no | Database used by the test suite. Defaults to `DATABASE_URL` with `_test` appended to the database name |
| `DB_POOL_MAX` | no | Connections per app instance. Defaults to 2 on Vercel and 5 elsewhere |
| `SEED_OWNER_PASSWORD`, `SEED_MANAGER_PASSWORD` | no | Passwords for the seeded demo accounts |
| `EMBEDDED_PG_PORT` | no | Port for the embedded development database (default 5433) |
| `WHATSAPP_VERIFY_TOKEN` | no | Any secret word; typed into Meta when saving the webhook. With `WHATSAPP_APP_SECRET` it turns WhatsApp intake on |
| `WHATSAPP_APP_SECRET` | no | Meta app's App Secret; every incoming webhook must be signed with it |
| `WHATSAPP_PHONE_NUMBER_ID` | no | Only accept messages to this WhatsApp number (Meta's Phone number ID); replies are sent from it |
| `WHATSAPP_ACCESS_TOKEN` | no | Permanent System User token (`whatsapp_business_messaging` + `whatsapp_business_management`). Turns on replying from the WhatsApp inbox |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | no | The WhatsApp Business Account id, used to load approved templates |
| `META_AD_ACCOUNT_ID` | no | The Meta ad account id (digits, `act_` optional). With a token that has `ads_read`, the Campaigns page shows campaign names and spend from Meta |
| `CRON_SECRET` | no | Turns on the 11 AM / 8 PM owner lead summary (`/api/cron/lead-summary`, run by Vercel Cron from `vercel.json`). Needs the approved `lead_summary` utility template: `{{1}} lead summary ({{2}}): {{3}}. Please open the app to reply to anyone waiting.` |

Generate a session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
```

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` | Production build (`prisma generate` then `next build`) |
| `npm start` | Run the production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit and integration tests (the database must be running) |
| `npm run test:http` | Route-protection tests against a running, seeded server |
| `npm run check` | Lint, typecheck, test and build |
| `npm run db:start` | Start the embedded PostgreSQL server |
| `npm run db:migrate` | `prisma migrate dev`: create and apply a migration in development |
| `npm run db:deploy` | `prisma migrate deploy`: apply pending migrations |
| `npm run db:seed` | Seed demo data |
| `npm run db:studio` | Prisma Studio |

## Database and migrations

### Development database

`npm run db:start` runs PostgreSQL from `./data/db` on port 5433 (user `postgres`, password `postgres`)
and creates the `salon_inventory` and `salon_inventory_test` databases. Stop it with Ctrl+C.

To use your own PostgreSQL instead (local install, Docker, Supabase, Neon, RDS), create a UTF-8 database
and set `DATABASE_URL`.

### Changing the schema

1. Edit `prisma/schema.prisma`.
2. Run `npm run db:migrate -- --name <short_name>` against the development database.
3. Run `npx prisma generate` if the client was not regenerated, and restart `npm run dev`.
4. Commit the new folder under `prisma/migrations/`.
5. Apply it to each hosted database with `npm run db:deploy`.

Migrations are plain SQL and are applied in order. Product, bill and order numbers come from PostgreSQL
sequences (`product_number_seq`, `bill_number_seq`, `order_number_seq`) created by the migrations.

### Data model overview

| Area | Models |
| --- | --- |
| Accounts | `User`, `AuditLog`, `BusinessSettings` |
| Inventory | `Category`, `Product`, `StockMovement`, `PurchaseOrder`, `PurchaseOrderItem` |
| Billing | `Service`, `Bill`, `BillItem`, `BillPayment`, `OpenBill` |
| Staff | `Employee`, `EmployeeDocument`, `SalaryPayment`, `EmployeeAdvance`, `Attendance` |
| Shop | `Expense`, `Enquiry` (leads and servicing reminders), `EnquiryCall` |
| WhatsApp bulk | `WhatsappTemplate`, `Broadcast`, `BroadcastRecipient`, `OffersOff` (numbers that asked to stop messages) |
| Money | `CashDeposit`, `OwnerWithdrawal`; opening balances and owner names live on `BusinessSettings` |

## Business rules

### Stock status

| Quantity | Status |
| --- | --- |
| Above the threshold | In stock |
| 1 up to the threshold | Low stock |
| 0 | Out of stock |

The shop-wide threshold (default 4) is set in Settings; the owner can override it per product. The rule
is implemented once in `src/lib/stock-status.ts` and mirrored as one SQL expression for filters and
dashboard counts.

### Stock integrity

- Every quantity change goes through `src/lib/services/inventory.ts` in a transaction that locks the
  product row, re-reads the quantity, validates and writes exactly one movement. Two simultaneous sales
  of the last unit cannot both succeed.
- Quantities never go negative. Adjustments record the difference and require a reason.
- Editing a product never changes its quantity. Movements have no delete path.

### Bills and money

- Amounts travel as decimal strings and are calculated in integer paise (`src/lib/money.ts`).
- A bill stores a snapshot of each line's name, price and cost. Reports and profit use the snapshot.
- A bill's balance is its total minus its payments. Payments, edits and cancellation of one bill are
  serialised with a row lock so the balance cannot drift.
- Completing an open bill deletes the open bill in the same transaction as creating the bill, so one
  open bill can never produce two bills.
- A split bill has several payments taken at the counter and no single payment method on the bill.
- New bills and purchase orders carry a unique request key, so a retried save returns the first result
  instead of making a duplicate.

### Cash and bank

- Profit is Sales − Money spent. Money spent is the cost of products sold or used in the shop, shop expenses
  and staff pay. Buying stock does not lower profit until it is sold or used.
- The Cash and Bank balances start from the opening amounts set by the owner. Bill payments go to Cash
  (Cash) or Bank (UPI, Card); expenses, orders, salaries, advances and owner withdrawals come out by
  their payment method.
- Moving cash to the bank and owner withdrawals change the balances but never profit.

### Attendance and pay cuts

- One day's pay is the monthly salary divided by the days in that month. Someone who joined or left
  during the month is paid only for the days they were with the shop.
- 4 paid Holidays every month, taken on any day. Someone who joined or left mid-month gets 1 for each
  full week (7 days) with the shop, at most 4: 6 days earn none. No more Holidays can be marked once
  they are used; Holidays taken beyond what was earned (e.g. by someone who then left early) are cut.
- Sunday is the shop's busiest day, so a Sunday off counts double: a Holiday on a Sunday uses 2 Holidays,
  an Absent Sunday uses 2 of the Holidays left or else cuts 2 days' pay, and a Half day on a Sunday cuts
  a full day. A Sunday Holiday can't be marked with only 1 Holiday left (mark Absent instead).
  Both numbers are settings in `src/lib/attendance-rules.ts`.
- Absent days use the Holidays still left first and are cut only after that. Holidays still left when
  the month ends are paid extra, one day's pay each ("Holidays worked"). A half day cuts half a day.
- A Shop closed day (e.g. Diwali) is paid for everyone and uses nobody's Holiday.
- A month's salary can be saved only after the month is over and every day of it is marked.
  After that, only the owner can change that month; the employee page shows any amount still due.
- The manager can edit the last 7 days; a Holiday can be entered up to 60 days ahead.

### Dates and times

All day boundaries, reports and bill dates use the salon's timezone, `Asia/Kolkata`
(`src/lib/timezone.ts`), regardless of where the server runs.

Every date column is `timestamptz`, so a stored time is an exact instant. Prisma's pg adapter
sends times as UTC text without an offset, so database sessions must run in UTC: the migrations
make UTC the database default and `src/lib/db.ts` asks for it on each connection. In raw SQL,
read a column as the salon's wall clock with `"createdAt" AT TIME ZONE 'Asia/Kolkata'`.

## Testing

```bash
npm run db:start      # the database must be running
npm test              # 21 test files

npm run dev           # then, in another terminal, against a seeded database:
npm run test:http     # redirects, forged cookies, owner-only routes
```

The suite covers authentication, permissions, products, the stock ledger, concurrency, billing, bill
edits, pay-later payments, open bills, bill sharing, returning customers, purchase orders, employees,
advances, expenses, enquiries, servicing reminders, attendance, profit, cash and bank, and timezones.

Integration tests run against a real PostgreSQL database, migrate it automatically and **wipe every
table in it**. They use `TEST_DATABASE_URL`, or `DATABASE_URL` with `_test` appended to the database
name. Never point either at a database whose data you need.

## Deployment

The app runs anywhere Node.js and PostgreSQL are available. The reference setup is Vercel with Supabase.

1. **Database**: provision PostgreSQL (UTF-8).
2. **Environment**: set `DATABASE_URL`, a strong `SESSION_SECRET` and `APP_URL` (https).
3. **Migrate**: run `npm run db:deploy` against the database. Run `npm run db:seed` once to create the
   first owner account, then change its password under Users.
4. **Build and start**: `npm run build`, then `npm start` behind HTTPS, or let the host run the build.
5. **On every release** that adds a migration, run `npm run db:deploy` before or with the deploy.

### Serverless hosts and connection pooling

Each serverless instance keeps its own small connection pool. On Supabase:

- Point the app's `DATABASE_URL` at the **transaction pooler** (port 6543).
- Run migrations through the **session pooler** or a direct connection (port 5432); `prisma migrate`
  does not work through the transaction pooler.
- Keep instances × `DB_POOL_MAX` below the pooler's client limit.

### Backups

The database is the only place stock history, bills and employee documents live. Schedule regular
backups and test a restore.

## WhatsApp setup (Meta, free)

Incoming WhatsApp messages are free to receive. Replies sent from the app's inbox go through Meta and may
be charged by Meta; replies typed on the phone and the `wa.me` buttons stay free.

1. The Meta app must belong to an approved **Tech Provider**, with Advanced access to
   `whatsapp_business_messaging` and `whatsapp_business_management`.
2. In **Facebook Login for Business → Settings**, turn on Login with the JavaScript SDK, and add the app's
   https address to Allowed Domains and Valid OAuth Redirect URIs. In **Configurations**, create one with the
   **WhatsApp Embedded Signup** login variation.
3. Set on the host (e.g. Vercel) and redeploy: `WHATSAPP_VERIFY_TOKEN` (any secret word),
   `WHATSAPP_APP_SECRET` (App settings → Basic), `META_APP_ID`, `META_LOGIN_CONFIG_ID` (from step 2).
   All must come from the same Meta app. `SESSION_SECRET` also encrypts the saved WhatsApp token: changing
   it means connecting again.
4. In **WhatsApp → Configuration → Webhook**: Callback URL `https://<your app>/api/whatsapp/webhook`, the
   same verify token, and subscribe to **messages**, **smb_message_echoes**, **history**,
   **smb_app_state_sync** and **account_update**. Do this before connecting: old chats are sent only once.
   Then, as the owner, press **Settings → WhatsApp settings → Connect WhatsApp** and choose the existing WhatsApp Business app
   (coexistence). Until a number is connected, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` and
   `WHATSAPP_BUSINESS_ACCOUNT_ID` can point at Meta's test number.
5. Run ads with **Click to WhatsApp** (destination: WhatsApp). Messages from those ads carry the ad's
   id and headline, which the app uses to count customers per ad.
6. Test: send "hi" to the number from another phone; it appears in the WhatsApp inbox.

### Templates and bulk messages

- Meta checks each template (up to 24 hours). Text and status always come from Meta; the photo is also kept
  in the app because it is sent again with every message.
- Meta charges for each delivered template message and needs a payment method on the WhatsApp account.
- A new account can write first to about 250 people in 24 hours; Meta raises this over time. When the limit
  is reached the bulk message pauses, and **Continue** sends the rest later.
- Send only to people who agreed to hear from the shop. Reports from strangers can get the number blocked.
- Try a new setup with one text template, then one with a photo, then a bulk message to your own numbers.

Record ad spend as an expense with **This is ad spend** ticked, so the Marketing report can work out
the cost per ad customer.

## Security

- Passwords are stored only as Argon2id hashes.
- Sessions are a signed (HS256) HttpOnly cookie, `SameSite=Lax`, `Secure` over https, valid for 7 days.
  Every request re-checks the user in the database, so disabling an account takes effect at once.
- Authorisation is checked on the server in every action, page and file route. Hidden buttons are a
  convenience, not a control.
- All input is validated with Zod on the server.
- Employee documents are stored in the database and served through an owner-only route.
- The only pages open without a login are the shared bill page and its PDF (`/b/<code>`). The code is
  random and secret, the link expires after 10 days, and the owner can turn it off at any time.
- Important actions are written to the audit log, visible to the owner in Settings.

To report a security issue, contact the repository owner privately instead of opening a public issue.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `npm run db:start` fails after a crash | Delete the stale `data/db/postmaster.pid` and start again |
| A new table or column is "missing" in the running app | Restart `npm run dev` after `prisma generate`; the dev server caches the old client |
| `prisma migrate dev` hangs | `DATABASE_URL` points at a transaction pooler. Use the local database or a session/direct connection |
| `npm ci` fails with `EPERM` on Windows | Another Node process (dev server, editor) is holding a native module. Stop it, or use `npm install` |
| Camera scanning does not start | Browsers allow camera access only on HTTPS or `localhost` |
| A second `next dev` refuses to start | Next.js allows one dev server per folder. Use `npm run build` and `npx next start -p 3001` for a second instance |

## Roadmap

Not in the current version: suppliers, GST invoices, returns and refunds, a separate customer list
page, appointments, multiple branches, per-employee sales reports, a configurable shop logo, and SMS.

## License

No open-source license has been chosen. This is a private project; all rights are reserved by the
repository owner.
