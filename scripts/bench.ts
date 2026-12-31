// What does it cost to be right? Times the same question asked three ways, on a bigger bookshop.
import { loadModel } from '../src/core/model.ts'
import { ordinarySql } from '../src/core/ordinary.ts'
import { makePlan } from '../src/core/plan.ts'
import { checkPromises } from '../src/core/promises.ts'
import { readQuery } from '../src/core/query.ts'
import { planToSql } from '../src/core/sql.ts'
import { SHOP_DATA, SHOP_MODEL } from '../src/data/shop.ts'
import { openDatabase } from '../src/node-db.ts'

const LINES = Number(process.env.LINES_ ?? 5_000_000)
const ROUNDS = 7
const db = await openDatabase()
await db.run(SHOP_DATA)
await db.run(`
  SET threads = 4;
  CREATE OR REPLACE TABLE customers AS SELECT 'C' || i AS customer_id, 'name ' || i AS name, 'city ' || (i % 200) AS city, 'reader' AS kind FROM range(${LINES / 50}) t(i);
  CREATE OR REPLACE TABLE orders AS SELECT 'O' || i AS order_id, 'C' || (hash(i) % ${LINES / 50}) AS customer_id, DATE '2026-10-01' + CAST(i % 92 AS INTEGER) AS ordered_on, CAST(i % 5 * 20 AS INTEGER) AS delivery_fee FROM range(${LINES / 4}) t(i);
  CREATE OR REPLACE TABLE order_lines AS SELECT 'L' || i AS line_id, 'O' || (hash(i) % ${LINES / 4}) AS order_id, 'B' || (i % 4 + 1) AS book_id, CAST(i % 3 + 1 AS INTEGER) AS copies, CAST(200 + i % 9 * 50 AS INTEGER) AS price FROM range(${LINES}) t(i);
  CREATE OR REPLACE TABLE refunds AS SELECT 'R' || i AS refund_id, 'O' || (hash(i * 7) % ${LINES / 4}) AS order_id, DATE '2026-12-01' AS refunded_on, 'late' AS reason, CAST(100 + i % 5 * 50 AS INTEGER) AS amount FROM range(${LINES / 20}) t(i);
`)
const model = loadModel(SHOP_MODEL).model!
const median = (times: number[]) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)]

async function time(work: () => unknown): Promise<number> {
  const times: number[] = []
  for (let i = 0; i < ROUNDS; i++) {
    const start = performance.now()
    await work()
    times.push(performance.now() - start)
  }
  return median(times)
}

const query = { metrics: ['order_lines.sales', 'refunds.refunded'], dimensions: ['customers.city'] }
const plan = makePlan(readQuery(query), model)
const checking = performance.now()
const { proven } = await checkPromises(db, model)
const checked = performance.now() - checking
const ways: [string, string][] = [
  ['Ordinary join (wrong)', ordinarySql(plan)!],
  ['Count Once, data checked first', planToSql(plan, { proven })],
  ['Count Once, nothing checked', planToSql(plan)],
]
console.log(`Sales and refunds by city: ${LINES.toLocaleString('en')} order lines, ${(LINES / 4).toLocaleString('en')} orders, ${(LINES / 20).toLocaleString('en')} refunds, 4 threads, median of ${ROUNDS}\n`)
for (const [name, sql] of ways) {
  const [[sales, refunds]] = await db.rows(`SELECT CAST(SUM(sales) AS DOUBLE), CAST(SUM(refunded) AS DOUBLE) FROM (${sql})`)
  console.log(`${name.padEnd(32)} ${(await time(() => db.rows(sql))).toFixed(0).padStart(6)} ms   sales ${Number(sales).toLocaleString('en')}, refunds ${Number(refunds).toLocaleString('en')}`)
}
const [[sales, refunds]] = await db.rows('SELECT (SELECT CAST(SUM(copies * price) AS DOUBLE) FROM order_lines), (SELECT CAST(SUM(amount) AS DOUBLE) FROM refunds)')
console.log(`${'The tables themselves'.padEnd(32)} ${''.padStart(6)}      sales ${Number(sales).toLocaleString('en')}, refunds ${Number(refunds).toLocaleString('en')}`)
console.log(`\nChecking the model’s 7 relationships against the data, once: ${checked.toFixed(0)} ms`)
console.log(`Planning and writing the SQL: ${(await time(() => planToSql(makePlan(readQuery(query), model)))).toFixed(2)} ms`)
