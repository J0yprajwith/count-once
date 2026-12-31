# One question, from start to finish

This follows *sales and refunds in each city* through the code. The data is the bookshop in `src/data/shop.ts`, which is small enough to check by hand.

## The bug

Order O1 has three lines (400, 650 and 600) and two refunds (400 and 60). Both tables point at orders:

```
order_lines ──► orders ──► customers
refunds     ──► orders
```

An ordinary query joins all four tables. For O1 the database pairs every line with every refund: 3 × 2 = 6 rows. Adding up the refund column over those six rows gives 3 × (400 + 60) = **1,380**. The real figure is **460**.

People call this a *fan-out* when one side repeats the other, and a *chasm trap* when two sides repeat each other, as here. It is hard to spot because:

- nothing fails
- it only happens to orders with more than one line or refund, so some rows of the answer are right
- the usual fix, `SUM(DISTINCT amount)`, is wrong too: two refunds of 400 would count as one

## 1. Read the model (`src/core/model.ts`)

The model says that `refunds.refunded` is `SUM(amount)` over `refunds`, and that each refund matches one order. The loader checks everything that can be checked without data, such as names that don't exist, and collects every mistake with its line number.

Expressions are parsed by hand in `src/core/parser.ts`. Nothing from a model or a filter is pasted into the SQL. It becomes a tree first, and only functions that the language has are written back out. (The one exception is a dataset whose source is a query, which is used as it is.)

## 2. Understand the question (`resolve` in `src/core/plan.ts`)

Names are looked up, and each total gets a **home**: the one table whose rows it adds up. `sales` lives in `order_lines`, `refunded` in `refunds`.

A metric such as *sales per customer* has two totals with different homes. They are kept apart until the very end.

## 3. Find a safe route (`src/core/graph.ts`)

A **step** goes from a table to one where each row has at most one match. Order lines to orders is a step. Orders to order lines isn't.

To split by city, each home needs a route of steps to `customers`. Three things can go wrong, and each one is a refusal instead of a guess:

| Question | Problem | Code |
|---|---|---|
| Refunds by genre | The only way from refunds to books goes backwards through order lines, so a refund has no single genre | `E_NO_PATH` |
| Refunds each month | Two routes to the calendar: the refund's own date, or its order's | `E_AMBIGUOUS_PATH` |
| Sales and refunds, only maths books | The filter means nothing for refunds | `E_UNSUPPORTED_FILTER_PATH` |

The standard fixes the order in which problems are checked, so every tool gives the same code for the same question.

## 4. Write the SQL (`src/core/sql.ts`)

There is one branch per home. Each starts from its home table and only takes steps, so no row of the home is repeated:

```sql
WITH by_order_lines AS (
  SELECT customers.city AS city, SUM(order_lines.copies * order_lines.price) AS sales
  FROM order_lines AS order_lines
  LEFT JOIN orders AS orders ON order_lines.order_id = orders.order_id
  LEFT JOIN customers AS customers ON orders.customer_id = customers.customer_id
  GROUP BY 1
),
by_refunds AS ( ... )
```

`LEFT JOIN` matters. Order O8 is from a guest and has no customer. It lands in a group with no city instead of disappearing.

Then the branches are lined up on the groups that either of them has. Four details are easy to get wrong:

- **Groups come from all branches.** If the list came from sales alone, a city with only refunds would be lost.
- **NULL has to match NULL**, so the join uses `IS NOT DISTINCT FROM`. With `=`, the guest order's group would lose its totals.
- **A missing group isn't always NULL.** No refunds means `SUM` gives nothing, but `COUNT` gives 0.
- **A missing row is always NULL.** If the model says that the city is `COALESCE(city, 'unknown')`, a customer without a city is in the group *unknown*. The guest order has no customer at all, so it isn't. The SQL marks the rows that a join found, and only gives those a city.

## 5. Don't trust the model (`src/core/promises.ts`)

All of this relies on each order matching *one* customer. The model says so, but a file can't make it true. If a customer was imported twice, the plain join above would count their orders twice.

So the keys are checked against the data first. If a relationship holds, and both sides have the same type, the SQL is as above. (The type matters because `7` and `007` are two ids as text and one as a number.) If not, the branch protects itself. It numbers the rows of its home and keeps one of each per group before adding up:

```sql
SELECT city, SUM(refunds.amount) AS refunded
FROM (
  SELECT DISTINCT customers.city AS city, refunds.count_once_row, refunds.amount
  FROM (SELECT row_number() OVER () AS count_once_row, * FROM refunds) AS refunds
  LEFT JOIN ...
) AS refunds
GROUP BY 1
```

The row number is what makes this right where `SUM(DISTINCT …)` isn't: two refunds of 400 have different numbers, and one refund seen twice has the same number.

`sql` on the command line has no data to check, so it always writes the protected form.

## 6. Recount the ordinary join (`src/core/ordinary.ts`)

To show what goes wrong, Count Once also writes the ordinary query and counts how often each row of each home turns up in it. Those numbers are the pink copies on the page.

The comparison is meant to be fair. The ordinary join counts a key instead of `COUNT(*)`, and follows the model's routes wherever it can. An early version didn't, and the random tests caught it: the join had taken another route between two tables, so its answer differed for a reason that had nothing to do with repeated rows.

## Things the tests found

- `GROUP BY ALL` returns one row when nothing matches and the only dimension is a constant. The right answer is no rows, so the SQL groups by position instead.
- DuckDB counts whole weeks in `date_diff`. The standard counts how many Mondays are passed.
- A column called `order` needs quotes in an expression, and in quotes its capitals count.
- Spreadsheets have column names with a line break in them. Indenting the SQL must not touch what is in quotes.
- An id of 18 digits doesn't fit in a JavaScript number, so two different ids can look the same. Numbers that long are kept as text.
