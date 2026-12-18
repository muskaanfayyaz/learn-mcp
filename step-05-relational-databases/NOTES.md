# Step 05 Notes — Relational design on Neon

Live `/mcp` URL: https://learn-mcp-step-05.muskaan-fayyaz.workers.dev/mcp

Environment rule for this step: D1 (`AUTH_DB`) holds authentication only;
Neon Postgres holds all business data. Local runs and migrations target the
Neon **`dev`** branch; the **`step-05`** branch is the graded snapshot and is
only migrated/deployed to at the end. Migrations run with the numbered
runner (`scripts/migrate.mjs`, `npm run db:migrate`), which records applied
files in `schema_migrations` with a SHA-256 checksum and runs each file in a
transaction. Applied migrations are never edited — changes are new files.

## The flat spreadsheet (migration 0001)

`staging.flat_sales` is one row per order line with the customer's name,
email and city and the product's name, category and price repeated on every
row: 240 rows of deterministic 2025 sales for the demo company `demo-org`.
Its primary key is a surrogate `row_id` (the spreadsheet has no business
key of its own), and it has no foreign keys — nothing stops rows from
disagreeing. Observed anomalies:

- **1NF violation:** rows 12, 87 and 154 put several products in one cell,
  e.g. `'Notebook A; Desk Pen (Blue); File Folder Pack'`.
- **Update anomaly:** `ali@karachifoods.example` appears with city Karachi
  on 58 rows and Multan on 2; `Notebook A` has two categories (Stationery
  38, Office Supplies 1); `Desk Pen (Blue)`/`Desk Pen - Blue` are one
  product under two names (39 rows / 1 row).
- **Insert anomaly:** customers and products exist only inside sales rows
  (4 customers, 10 distinct product cells), so a customer who has not
  ordered cannot be recorded without inventing a fake sale.
- **Delete anomaly:** `Desk Pen - Blue` and each multi-product cell occur
  on exactly one row — deleting that row deletes the product fact itself.

## 1NF — atomic values (migration 0002)

**Rule:** every column value is atomic; no lists in a cell.
**Exact columns breaking it:** `product_names`, `category_names` and
`unit_prices` in `staging.flat_sales`, where a semicolon-separated list
stands for several products.
**Migration 0002** creates `staging.order_lines_1nf` and explodes the three
aligned cells (name[i] pairs with category[i] and price[i]) into one row
per product, with `unit_price` now a typed `NUMERIC(12, 2)`. 240 flat rows
become 246 order lines. Judgement call: on multi-product rows the
spreadsheet stored one total quantity with no per-product split, so each
exploded line gets quantity 1 and the original is kept in
`source_quantity` for audit; single-product rows keep their quantity.

## 2NF — no partial dependencies (migration 0003)

**Rule:** in a table with a composite key, every non-key column must depend
on the whole key, not on part of it.
**Exact columns breaking it:** in `order_lines_1nf` (key
`(source_row_id, line_no)`), `order_ref`, `order_date`, `customer_name`,
`customer_email` and `customer_city` depend only on the order part of the
row — adding a line to an order would restate, and could contradict, the
order's facts.
**Migration 0003** splits them: `staging.orders_2nf` (one row per
`(org_id, order_ref)`, PK `(org_id, order_ref)`) and
`staging.order_lines_2nf` (one row per line, PK
`(org_id, order_ref, line_no)`, FK back to the order). Product facts still
repeat per line at this stage.

## 3NF — no transitive dependencies (migration 0004)

**Rule:** non-key columns must not depend on other non-key columns; store
each fact once.
**Exact columns breaking it:** in `orders_2nf`, `customer_name` and
`customer_city` depend on `customer_email` (non-key); in
`order_lines_2nf`, `category_name` depends on `product_name` (non-key).
**Migration 0004** creates the final tables, one per thing:
`customers`, `categories`, `products`, `orders`, `order_items`.
Canonicalisation of the planted inconsistencies is explicit in the SQL:
`Desk Pen - Blue` is the same product as `Desk Pen (Blue)`, and a
customer's city / a product's category and price are the majority (modal)
value (Karachi over Multan 58:2; Stationery over Office Supplies 38:1).

### Why `order_items.unit_price` is a copy on purpose

`products.current_price` is today's catalog price and may change.
`order_items.unit_price` is the price actually charged on that line at
sale time, so historical revenue must not move when the catalog price
changes. The copy is the one deliberate piece of repetition 3NF keeps; it
is written once, at sale time, by the write tools in later steps.

### Keys, constraints and company ownership

Every row carries `org_id` (the company from Step 4, resolved from the
verified token), and **the company is in every key** (book lesson 19.7):

- `customers` PK `(org_id, customer_id)`, UNIQUE `(org_id, email)`
- `categories` PK `(org_id, category_id)`, UNIQUE `(org_id, name)`
- `products` PK `(org_id, product_id)`, UNIQUE `(org_id, name)`, FK
  `(org_id, category_id)` → `categories`
- `orders` PK `(org_id, order_id)`, UNIQUE `(org_id, order_ref)`, FK
  `(org_id, customer_id)` → `customers`
- `order_items` PK `(org_id, order_id, product_id)`, FKs
  `(org_id, order_id)` → `orders` and `(org_id, product_id)` → `products`

Because every foreign key includes `org_id`, no row can point at another
company's row. Verified on `dev` in a rolled-back transaction: inserting an
order for `other-org` referencing `demo-org`'s customer raised
`23503 … violates foreign key constraint "orders_org_id_customer_id_fkey"`.
`NOT NULL` is on every column — all columns are required;
`CHECK` enforces `quantity > 0` and prices `>= 0`; money is
`NUMERIC(12, 2)`, dates are `DATE`.

Observed on `dev` after 0002–0004: `customers` 4, `categories` 4,
`products` 6, `orders` 240, `order_items` 246 for `demo-org`; zero orphan
rows in every FK direction; revenue from `order_lines_1nf` and from the
normalized join both `26120.58`.

## ER diagram (final schema)

```mermaid
erDiagram
    customers ||--o{ orders : "places"
    categories ||--o{ products : "categorizes"
    orders ||--o{ order_items : "contains"
    products ||--o{ order_items : "appears in"

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email UK
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name UK
    }
    products {
        text org_id PK
        bigint product_id PK
        text name UK
        bigint category_id FK
        numeric current_price ">= 0, catalog price today"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_ref UK
        date order_date
        bigint customer_id FK
    }
    order_items {
        text org_id PK
        bigint order_id PK, FK
        bigint product_id PK, FK
        int quantity "> 0"
        numeric unit_price ">= 0, price charged (copy on purpose)"
    }
```

(Composite keys: `PK` pairs above are `(org_id, <id>)`; each `FK` on
`products`/`orders`/`order_items` is likewise `(org_id, <id>) →` the
referenced table's `(org_id, <id>)` key.)

## Seed script — demo company → my company

The migrations load all sample data under `demo-org`. To see it as your
signed-in company, copy it into your own `org_id` (the company id from
Step 4; get it from the `list_company_members` tool result):

```bash
npm run db:seed -- --org-id=<your-org-id>
```

`scripts/seed.mjs` copies categories, customers, products, orders and
order items in one transaction, reusing the numeric ids per company (safe
because every key includes `org_id`), refuses `demo-org` itself, and is a
no-op if your company already has customers. Tested on `dev` with a
throwaway org: first run copied 4 customers / 6 products / 240 orders /
246 items, second run reported already seeded; the throwaway rows were
then deleted, leaving only `demo-org`.

## Reproduce

```bash
npm run db:migrate:status   # applied 0001–0004 on dev
npm run db:migrate          # no pending migrations
```

## Deployment and connection status

The Worker is deployed at the live `/mcp` URL above. The unauthenticated
MCP endpoint returns `401`, as expected for this OAuth-protected server,
and its OAuth discovery metadata is available.

Claude sign-in is not yet verified end to end. A terminal request to the
sign-in page returns `200`, but Edge and Chrome report
`ERR_QUIC_PROTOCOL_ERROR` while opening the OAuth authorization page.
Until the browser issue is resolved and an authenticated `tools/list` and
tool call succeed, cross-client testing is incomplete.

## Reflection

_To complete in my own words before submitting: what I learned, what was
hard and how I got past it, what I will learn next on my own._
