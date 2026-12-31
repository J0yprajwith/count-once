// The sample: a small bookshop with an online store. Every number is made up, and there are
// few enough rows to check an answer by hand.

export const SHOP_MODEL = `version: 0.3.0.dev0
name: banyan_books
description: A bookshop in India that sells online

datasets:
  - name: customers
    source: customers
    primary_key: [customer_id]
    fields:
      - {name: customer_id, datatype: String, expression: {sql: customer_id}, extended_metadata: {hidden: true}}
      - {name: customer, datatype: String, expression: {sql: name}}
      - {name: city, datatype: String, expression: {sql: city}}
      - {name: kind, display_name: kind of customer, datatype: String, expression: {sql: kind}}
    metrics:
      - {name: customer_count, display_name: customers, datatype: Integer, expression: {sql: COUNT(*)}}

  - name: orders
    source: orders
    primary_key: [order_id]
    fields:
      - {name: order_id, datatype: String, expression: {sql: order_id}, extended_metadata: {hidden: true}}
      - {name: customer_id, datatype: String, expression: {sql: customer_id}, extended_metadata: {hidden: true}}
      - {name: ordered_on, display_name: order date, datatype: Date, expression: {sql: ordered_on}}
      - {name: delivery_fee, datatype: Integer, expression: {sql: delivery_fee}}
    metrics:
      - {name: order_count, display_name: orders, datatype: Integer, expression: {sql: COUNT(*)}}
      - {name: delivery_fees, display_name: delivery fees, datatype: Integer, expression: {sql: SUM(delivery_fee)}}

  - name: order_lines
    source: order_lines
    primary_key: [line_id]
    fields:
      - {name: line_id, datatype: String, expression: {sql: line_id}, extended_metadata: {hidden: true}}
      - {name: order_id, datatype: String, expression: {sql: order_id}, extended_metadata: {hidden: true}}
      - {name: book_id, datatype: String, expression: {sql: book_id}, extended_metadata: {hidden: true}}
      - {name: copies, datatype: Integer, expression: {sql: copies}}
      - {name: amount, datatype: Integer, expression: {sql: copies * price}}
    metrics:
      - {name: sales, datatype: Integer, expression: {sql: SUM(amount)}}
      - {name: books_sold, display_name: books sold, datatype: Integer, expression: {sql: SUM(copies)}}

  - name: books
    source: books
    primary_key: [book_id]
    fields:
      - {name: book_id, datatype: String, expression: {sql: book_id}, extended_metadata: {hidden: true}}
      - {name: title, datatype: String, expression: {sql: title}}
      - {name: genre, datatype: String, expression: {sql: genre}}

  - name: refunds
    source: refunds
    primary_key: [refund_id]
    fields:
      - {name: refund_id, datatype: String, expression: {sql: refund_id}, extended_metadata: {hidden: true}}
      - {name: order_id, datatype: String, expression: {sql: order_id}, extended_metadata: {hidden: true}}
      - {name: refunded_on, display_name: refund date, datatype: Date, expression: {sql: refunded_on}}
      - {name: reason, display_name: refund reason, datatype: String, expression: {sql: reason}}
      - {name: amount, datatype: Integer, expression: {sql: amount}}
    metrics:
      - {name: refunded, display_name: refunds, datatype: Integer, expression: {sql: SUM(amount)}}

  - name: calls
    source: support_calls
    primary_key: [call_id]
    fields:
      - {name: call_id, datatype: String, expression: {sql: call_id}, extended_metadata: {hidden: true}}
      - {name: customer_id, datatype: String, expression: {sql: customer_id}, extended_metadata: {hidden: true}}
      - {name: minutes, datatype: Integer, expression: {sql: minutes}}
    metrics:
      - {name: call_minutes, display_name: minutes on support calls, datatype: Integer, expression: {sql: SUM(minutes)}}

  - name: calendar
    # A source can be a query instead of a table.
    source: SELECT CAST(day AS DATE) AS day FROM generate_series(DATE '2026-10-01', DATE '2026-12-31', INTERVAL 1 DAY) AS days(day)
    primary_key: [day]
    fields:
      - {name: day, datatype: Date, expression: {sql: day}, extended_metadata: {hidden: true}}
      - {name: month, datatype: Integer, expression: {sql: MONTH(day)}, dimension: {is_time: true}}

relationships:
  - {name: orders_to_customers, from: orders, to: customers, from_columns: [customer_id], to_columns: [customer_id]}
  - {name: order_lines_to_orders, from: order_lines, to: orders, from_columns: [order_id], to_columns: [order_id]}
  - {name: order_lines_to_books, from: order_lines, to: books, from_columns: [book_id], to_columns: [book_id]}
  - {name: refunds_to_orders, from: refunds, to: orders, from_columns: [order_id], to_columns: [order_id]}
  - {name: calls_to_customers, from: calls, to: customers, from_columns: [customer_id], to_columns: [customer_id]}
  - {name: orders_to_calendar, from: orders, to: calendar, from_columns: [ordered_on], to_columns: [day]}
  - {name: refunds_to_calendar, from: refunds, to: calendar, from_columns: [refunded_on], to_columns: [day]}

metrics:
  - name: sales_per_customer
    display_name: sales per customer
    datatype: Float
    expression: {sql: "SUM(order_lines.amount) / NULLIF(COUNT(customers.customer_id), 0)"}
  - name: refund_rate
    display_name: refunds as % of sales
    datatype: Float
    expression: {sql: "100 * AGG(refunds.refunded) / NULLIF(AGG(order_lines.sales), 0)"}
`

export const SHOP_DATA = `
CREATE OR REPLACE TABLE customers (customer_id VARCHAR, name VARCHAR, city VARCHAR, kind VARCHAR);
INSERT INTO customers VALUES
  ('C1', 'Asha',   'Hyderabad',  'reader'),
  ('C2', 'Ravi',   'Hyderabad',  'school'),
  ('C3', 'Meera',  'Pune',       'reader'),
  ('C4', 'Imran',  'Pune',       'school'),
  ('C5', 'Divya',  'Kochi',      'reader'),
  ('C6', 'Kabir',  'Jamshedpur', 'reader');

CREATE OR REPLACE TABLE orders (order_id VARCHAR, customer_id VARCHAR, ordered_on DATE, delivery_fee INTEGER);
INSERT INTO orders VALUES
  ('O1', 'C1', '2026-10-04', 60),
  ('O2', 'C1', '2026-11-12', 40),
  ('O3', 'C2', '2026-10-21', 60),
  ('O4', 'C3', '2026-11-03',  0),
  ('O5', 'C4', '2026-11-28', 80),
  ('O6', 'C5', '2026-12-15', 60),
  ('O7', 'C5', '2026-12-20', 40),
  ('O8', NULL, '2026-12-22', 60);

CREATE OR REPLACE TABLE books (book_id VARCHAR, title VARCHAR, genre VARCHAR);
INSERT INTO books VALUES
  ('B1', 'The Monsoon Clock',   'fiction'),
  ('B2', 'Rivers of the Deccan', 'travel'),
  ('B3', 'Counting to Crore',   'maths'),
  ('B4', 'Night Train to Puri', 'fiction');

CREATE OR REPLACE TABLE order_lines (line_id VARCHAR, order_id VARCHAR, book_id VARCHAR, copies INTEGER, price INTEGER);
INSERT INTO order_lines VALUES
  ('L1',  'O1', 'B1',  1, 400),
  ('L2',  'O1', 'B2',  1, 650),
  ('L3',  'O1', 'B4',  2, 300),
  ('L4',  'O2', 'B4',  1, 300),
  ('L5',  'O3', 'B3', 10, 250),
  ('L6',  'O4', 'B2',  1, 650),
  ('L7',  'O5', 'B3',  8, 250),
  ('L8',  'O5', 'B1',  2, 400),
  ('L9',  'O6', 'B1',  1, 400),
  ('L10', 'O6', 'B2',  1, 650),
  ('L11', 'O7', 'B4',  1, 300),
  ('L12', 'O8', 'B1',  1, 400);

CREATE OR REPLACE TABLE refunds (refund_id VARCHAR, order_id VARCHAR, refunded_on DATE, reason VARCHAR, amount INTEGER);
INSERT INTO refunds VALUES
  ('R1', 'O1', '2026-10-11', 'damaged',     400),
  ('R2', 'O1', '2026-10-19', 'late',         60),
  ('R3', 'O5', '2026-12-02', 'wrong book',  800),
  ('R4', 'O6', '2026-12-21', 'damaged',     650);

CREATE OR REPLACE TABLE support_calls (call_id VARCHAR, customer_id VARCHAR, minutes INTEGER);
INSERT INTO support_calls VALUES
  ('K1', 'C1', 12),
  ('K2', 'C1',  5),
  ('K3', 'C4', 20),
  ('K4', 'C6',  8);
`

/** Imran was imported twice, so one customer has two rows. */
export const DUPLICATE_CUSTOMER = `INSERT INTO customers VALUES ('C4', 'Imran', 'Pune', 'school');`

export interface Example {
  question: string
  metrics: string[]
  dimensions: string[]
  filters?: string[]
}

export const EXAMPLES: Example[] = [
  { question: 'Sales and refunds in each city', metrics: ['order_lines.sales', 'refunds.refunded'], dimensions: ['customers.city'] },
  { question: 'Books sold and delivery fees each month', metrics: ['order_lines.books_sold', 'orders.delivery_fees'], dimensions: ['calendar.month'] },
  { question: 'Sales per customer in each city', metrics: ['sales_per_customer'], dimensions: ['customers.city'] },
  { question: 'Sales by genre', metrics: ['order_lines.sales'], dimensions: ['books.genre'] },
  { question: 'Refunds by genre', metrics: ['refunds.refunded'], dimensions: ['books.genre'] },
  { question: 'Refunds each month', metrics: ['refunds.refunded'], dimensions: ['calendar.month'] },
]
