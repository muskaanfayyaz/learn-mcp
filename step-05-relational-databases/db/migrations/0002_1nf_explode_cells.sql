-- 0002_1nf_explode_cells.sql
-- 1NF: every column value must be atomic — one value, no lists.
--
-- Rule broken by staging.flat_sales: product_names, category_names and
-- unit_prices each hold semicolon-separated lists in rows 12, 87 and 154.
-- A value such as 'Notebook A; Desk Pen (Blue); File Folder Pack' is three
-- products pretending to be one, so no query can count, price or join them
-- individually.
--
-- Fix: explode the three aligned cells into one row per product and store
-- the price as a typed NUMERIC. The lists are joined by position, which
-- the anomaly rows were written to respect (name[i] pairs with
-- category[i] and price[i]).
--
-- Quantity judgement call, recorded here because 1NF forces it: on a
-- multi-product row the spreadsheet stored one total unit count with no
-- per-product split. Each exploded line therefore gets quantity 1 (one of
-- each named product), and source_quantity keeps the original total for
-- audit. Single-product rows keep their real quantity unchanged.
-- Expected result: 240 flat rows become 246 order lines.

CREATE TABLE staging.order_lines_1nf (
	source_row_id BIGINT NOT NULL,
	line_no INT NOT NULL,
	org_id TEXT NOT NULL,
	order_ref TEXT NOT NULL,
	order_date DATE NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	product_name TEXT NOT NULL,
	category_name TEXT NOT NULL,
	unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
	quantity INT NOT NULL CHECK (quantity > 0),
	source_quantity INT NOT NULL,
	PRIMARY KEY (source_row_id, line_no)
);

INSERT INTO staging.order_lines_1nf (
	source_row_id, line_no, org_id, order_ref, order_date,
	customer_name, customer_email, customer_city,
	product_name, category_name, unit_price, quantity, source_quantity
)
SELECT
	f.row_id,
	u.ord::int,
	f.org_id,
	f.order_ref,
	f.order_date,
	f.customer_name,
	f.customer_email,
	f.customer_city,
	btrim(u.product),
	btrim(u.category),
	btrim(u.price)::numeric(12, 2),
	CASE
		WHEN array_length(string_to_array(f.product_names, '; '), 1) = 1 THEN f.quantity
		ELSE 1
	END,
	f.quantity
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
	string_to_array(f.product_names, '; '),
	string_to_array(f.category_names, '; '),
	string_to_array(f.unit_prices, '; ')
) WITH ORDINALITY AS u(product, category, price, ord)
ORDER BY f.row_id, u.ord;
