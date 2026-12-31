# Count Once

A join can count the same row twice, and the total still looks fine. Count Once gives you the right total, the SQL for it, and the rows an ordinary join would have counted more than once.

**[Try it in your browser](https://count-once.vercel.app)**, with nothing to install.

![Sales and refunds by city. Refunds for Hyderabad are 460, and an ordinary join says 1,380](docs/start.png)

You describe your tables once, in an [Apache Ossie](https://ossie.apache.org/) model: what they are, how they connect, and what each total means. Then you pick totals and how to split them. Count Once works out the joins, or refuses when there is no right answer.

It is tested against Ossie's own compliance suite and passes **all 69 cases** for this kind of query, on both of the DuckDB versions it runs on.

## The problem

One order has three books and two refunds. Join orders to books and to refunds, and that order becomes six rows. Each refund is now there three times and each book twice.

```sql
SELECT city, SUM(order_lines.amount), SUM(refunds.amount)   -- both wrong
FROM customers
LEFT JOIN orders      ON ...
LEFT JOIN order_lines ON ...
LEFT JOIN refunds     ON ...
GROUP BY city
```

Nothing fails and nothing warns you. `SUM(DISTINCT …)` doesn't fix it either, because it also drops two real refunds that happen to be the same amount.

Count Once adds up each table by itself first, and only then puts the results side by side.

## What you can do on the page

- **Ask a question** by picking totals and what to split them by. The right answer is shown with the ordinary join's crossed out next to it
- **See the rows.** Each one is a slip of paper, with a pink copy behind it for every extra time it was counted
- **See why a question has no answer.** Refunds can't be split by book genre, because a refund is for an order and an order can have several genres. An ordinary join gives numbers anyway: here they add up to 4,280 when only 1,910 was refunded
- **Break the data.** Import one customer twice and watch the ordinary join change while the answer doesn't
- **Use your own files.** Add CSV, TSV, Parquet or JSON files, with a model or without one. Without one, Count Once guesses a model from your columns and tells you to check it. Files are read in the browser and aren't sent anywhere, and the page's security policy stops even a model's own SQL from sending them. For Parquet and JSON the page first downloads DuckDB's reader from extensions.duckdb.org
- **Edit the model** and get mistakes with their line number and a suggestion

![Each row as a slip of paper, with pink copies for the extra times it was counted](docs/rows.png)

## Run it

You need [Node.js](https://nodejs.org) 22.18 or newer. These commands are the same in PowerShell, Git Bash and any other terminal.

```bash
npm install
npm run dev
```

Then open the address it prints.

### From the command line

```bash
node src/cli.ts ask examples/bookshop/model.yaml --data examples/bookshop/data -m order_lines.sales -m refunds.refunded -b customers.city
```

```
city       sales                       refunded
---------  --------------------------  ------------------------
Hyderabad  4,450  (a join says 6,100)  460  (a join says 1,380)
Kochi      1,350                       650  (a join says 1,300)
Pune       3,450                       800  (a join says 1,600)
-          400                         -

An ordinary join would have given 4 wrong numbers and 1 missing row.
  order_lines: it counts 3 of 12 rows more than once
  order_lines: it leaves out 1 of 12 rows
  refunds: it counts 4 of 4 rows more than once
It would also add 1 row with nothing in it.
```

| Command | What it does |
|---|---|
| `ask <model> --data <folder>` | Answers a question about the files in a folder |
| `sql <model>` | Prints the DuckDB SQL for a question, or the ordinary join with `--ordinary` |
| `check <model>` | Finds mistakes in a model. With `--data`, also finds columns that aren't there and data that breaks the model's promises. Exits with 1 if there are any, so it works in CI |
| `guess <folder>` | Writes a first model for a folder of files. To keep it, add `> model.yaml` |

Each command starts with `node src/cli.ts`, and `node src/cli.ts --help` lists the options.

## How it works

```mermaid
flowchart LR
    Model["Model file"] --> Loader --> Planner
    Question --> Planner
    Planner -->|"no right answer"| Refusal["Refusal, with the reason"]
    Planner --> Plan["Plan:<br/>one branch per table"]
    Plan --> SQL --> DuckDB
    Checks["Data checks:<br/>are the keys unique?"] --> SQL
    DuckDB --> Answer
    DuckDB --> Recount["Recount:<br/>copies of each row"]
```

1. **Every total has a home**, the table whose rows it adds up. Totals with the same home are worked out together, in a branch.
2. **A branch only joins towards one match.** From order lines to orders to customers is fine. From customers back to orders isn't, because that is where rows get repeated. If the split you asked for can only be reached backwards, the question is refused.
3. **Branches are put together last**, when each already has one row per group. A group that is missing from one branch gets what that total gives over no rows: nothing for `SUM`, 0 for `COUNT`.
4. **The model's promises are checked against the data.** If customers really are unique, the SQL is a plain join. If they aren't, or nobody checked, the SQL numbers the rows first and keeps one of each per group.
5. **A row without a match has no value there.** An order without a customer isn't an order from an "unknown" city, even if the model says `COALESCE(city, 'unknown')`.

[docs/how-it-works.md](docs/how-it-works.md) walks through one question from start to finish.

### The code

| Folder | What is in it |
|---|---|
| `src/core` | The engine: parser, model loader, planner, SQL, comparison. No dependencies apart from a YAML reader |
| `src/ui` | The page, in React |
| `src/cli.ts` | The command line |
| `tests` | The tests, including a second engine to compare with |
| `third_party/apache-ossie` | The standard's own test files, unchanged |

## How it is tested

```bash
npm test             # the engine and the command line, about half a minute
npm run test:page    # the page, in the Chrome you have (or Edge: set BROWSER to msedge)
npm run official     # the official cases, one line each
```

- **Official cases:** all 69 of Ossie's cases for the Wide Table Query Interface, and all 234 of its expressions to accept or reject. One test turns the safeguards off and checks that the right three cases fail, so a pass means something
- **Random questions:** 1,200 on every run, over random models and messy data: keys that repeat, keys of two fields, ids that are text in one table and numbers in the other. The answers are compared with a slow second engine in `tests/oracle.ts` that uses loops instead of SQL and shares no code with the first. I also ran 30,000 of them once, with no differences
- **Old mistakes:** `tests/traps.test.ts` has the models and data that once gave a wrong answer, a crash or an endless wait
- **By hand:** the bookshop has 12 order lines and 4 refunds, so its answers can be checked with a pencil

### What being right costs

Sales and refunds by city over 5 million order lines, 1.25 million orders and 250,000 refunds (`npm run bench`, 4 threads on 2 cores, median of 7):

| | Time | Refunds |
|---|---:|---:|
| Ordinary join | 401 ms | 249,995,100 |
| Count Once, data checked first | 414 ms | 50,000,000 |
| Count Once, nothing checked | 681 ms | 50,000,000 |
| True total | | 50,000,000 |

Checking the keys took 395 ms, once. This is one query on one machine with made-up data, so measure your own before relying on the ratio.

## Limits

- It covers Ossie's **Wide Table Query Interface** (draft 0.3.0.dev0), which means totals, splits and one filter. The standard's relational interface, with its own `AGG()` queries, isn't covered. The standard is a draft and will change
- No sorting, limits, running totals or filters on totals. The standard refuses these for now, so Count Once does too
- SQL is written for DuckDB only
- A total divided by zero is infinity, because DuckDB says so, and `null` with `--json`, because JSON has no infinity. In a model, use `NULLIF(…, 0)`
- Times with a time zone are turned into UTC when a file is loaded, so that everybody gets the same months
- An id that is text in one table and a number in the other is compared as a number, so `007` matches `7`. If the text isn't a number, DuckDB stops with an error
- If the data breaks a promise, a row still counts once per group, but it can be in two groups. A customer listed in two cities puts their orders in both
- The "ordinary join" is one reasonable way to write the query by hand, and the careful version of it. Yours may be wrong in a different way

## Similar tools

[ossiec](https://github.com/lakeops-org/ossiec) compiles Ossie models to SQL for many databases, in Rust. [grainlint](https://github.com/e-gregory/grainlint), [sqlsure](https://github.com/sqlsure/sqlsure) and [JoinLens](https://github.com/thejeshwarsriam/joinlens-2) look for the same bug in SQL you have already written. Count Once is for asking a question and seeing what goes wrong, row by row.

## Licence

MIT for this project. The files in `third_party/apache-ossie` belong to the Apache Software Foundation and are under the Apache License 2.0. Count Once is an independent project. Apache Ossie is a project of the Apache Software Foundation, which doesn't endorse this one.
