-- 0003_2nf_split_orders_lines.sql
-- 2NF: no non-key column may depend on only part of a composite key.
--
-- Rule broken by staging.order_lines_1nf, whose key is the composite
-- (source_row_id, line_no): the order facts (order_ref, order_date and the
-- customer name/email/city on that order) depend only on the order part of
-- the row, not on which product line it is. Repeating them on every line
-- is a partial dependency — a line added to an order would have to restate
-- (and could contradict) the order's facts.
--
-- Fix: split order facts from line facts. orders_2nf holds one row per
-- (org_id, order_ref) with the order's date and the customer facts stated
-- on its lines; order_lines_2nf holds one row per product line of an
-- order. Product facts are still repeated per line here — removing that
-- transitive dependency is 3NF (0004).

CREATE TABLE staging.orders_2nf (
	org_id TEXT NOT NULL,
	order_ref TEXT NOT NULL,
	order_date DATE NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	PRIMARY KEY (org_id, order_ref)
);

INSERT INTO staging.orders_2nf (
	org_id, order_ref, order_date, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_ref)
	org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf
ORDER BY org_id, order_ref, source_row_id, line_no;

CREATE TABLE staging.order_lines_2nf (
	org_id TEXT NOT NULL,
	order_ref TEXT NOT NULL,
	line_no INT NOT NULL,
	product_name TEXT NOT NULL,
	category_name TEXT NOT NULL,
	unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
	quantity INT NOT NULL CHECK (quantity > 0),
	PRIMARY KEY (org_id, order_ref, line_no),
	FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

INSERT INTO staging.order_lines_2nf (
	org_id, order_ref, line_no, product_name, category_name, unit_price, quantity
)
SELECT org_id, order_ref, line_no, product_name, category_name, unit_price, quantity
FROM staging.order_lines_1nf
ORDER BY org_id, order_ref, line_no;
