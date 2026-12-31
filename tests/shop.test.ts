// The sample bookshop, with answers worked out by hand from the rows in src/data/shop.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { ask, type Result } from '../src/core/answer.ts'
import { loadModel } from '../src/core/model.ts'
import { checkPromises } from '../src/core/promises.ts'
import { DUPLICATE_CUSTOMER, EXAMPLES, SHOP_DATA, SHOP_MODEL } from '../src/data/shop.ts'
import { openDatabase } from '../src/node-db.ts'
import { headline } from '../src/ui/words.ts'

const { model, problems } = loadModel(SHOP_MODEL)
let db: Awaited<ReturnType<typeof openDatabase>>
before(async () => {
  db = await openDatabase()
  await db.run(SHOP_DATA)
})
after(() => db.close())

const example = async (n: number, on = db): Promise<Result> => {
  const { metrics, dimensions } = EXAMPLES[n]
  return ask(on, model!, { metrics, dimensions }, (await checkPromises(on, model!)).proven)
}
const copies = (result: Result, home: string) =>
  Object.fromEntries(result.recounts.find((r) => r.home.name === home)!.rows.map((row) => [row.values[0], row.copies]))

test('the model has no problems, and the data keeps its promises', async () => {
  assert.deepEqual(problems, [])
  const { broken, proven } = await checkPromises(db, model!)
  assert.deepEqual(broken, [])
  assert.equal(proven.size, 7)
})

test('sales and refunds in each city', async () => {
  const result = await example(0)
  assert.deepEqual(result.answer!.rows, [['Hyderabad', 4450, 460], ['Kochi', 1350, 650], ['Pune', 3450, 800], [null, 400, null]])
  // Order O1 has three lines and two refunds, so a join makes six rows out of five.
  assert.deepEqual(result.ordinary!.answer!.rows[0], ['Hyderabad', 6100, 1380])
  assert.deepEqual(copies(result, 'refunds'), { R1: 3, R2: 3, R3: 2, R4: 2 })
  assert.deepEqual([copies(result, 'order_lines').L1, copies(result, 'order_lines').L4, copies(result, 'order_lines').L12], [2, 1, 0])
  assert.deepEqual([result.lost, result.extra], [[3], [['Jamshedpur', null, null]]])
  assert.deepEqual(headline(result), {
    lead: 'Refunds, Hyderabad: ',
    right: '460',
    wrong: '1,380',
    detail: 'An ordinary join counts 3 of 12 rows of order lines more than once, leaves out 1 of 12 rows of order lines, and counts 4 of 4 rows of refunds more than once.',
  })
})

test('books sold and delivery fees each month', async () => {
  const result = await example(1)
  assert.deepEqual(result.answer!.rows, [[10, 14, 120], [11, 12, 120], [12, 4, 160]])
  // The books are right in the ordinary join too. Only the fee, which is once per order, is repeated.
  assert.deepEqual(result.differences.map((d) => [d.row, d.column, d.ordinary]), [[0, 2, 240], [1, 2, 200], [2, 2, 220]])
})

test('sales per customer divides by all customers, also those who bought nothing', async () => {
  assert.deepEqual((await example(2)).answer!.rows, [['Hyderabad', 2225], ['Jamshedpur', null], ['Kochi', 1350], ['Pune', 1725], [null, null]])
})

test('sales by genre is right either way, and says so', async () => {
  const result = await example(3)
  assert.deepEqual(result.answer!.rows, [['fiction', 3200], ['maths', 4500], ['travel', 1950]])
  assert.deepEqual([result.differences, result.lost, result.extra], [[], [], []])
  assert.match(headline(result).lead, /gets this one right/)
})

test('refunds by genre has no answer, and an ordinary join gives one anyway', async () => {
  const result = await example(4)
  assert.equal(result.refusal!.code, 'E_NO_PATH')
  assert.match(result.refusal!.message, /One row of orders can match many rows of order_lines/)
  assert.deepEqual(result.inflated, { metric: 'refunds', ordinary: 4280, right: 1910 })
  assert.equal(result.answer, undefined)
})

test('refunds each month could mean two things', async () => {
  const { refusal } = await example(5)
  assert.equal(refusal!.code, 'E_AMBIGUOUS_PATH')
  assert.match(refusal!.message, /refunds to orders to calendar, or refunds to calendar/)
})

test('a customer imported twice changes the ordinary join and not the answer', async () => {
  const messy = await openDatabase()
  await messy.run(SHOP_DATA + DUPLICATE_CUSTOMER)
  const { broken } = await checkPromises(messy, model!)
  assert.deepEqual([...new Set(broken.map((b) => `${b.dataset.name} ${b.example} ${b.exampleRows}`))], ['customers C4 2'])
  const result = await example(0, messy)
  assert.deepEqual(result.answer!.rows, (await example(0)).answer!.rows)
  assert.deepEqual(result.ordinary!.answer!.rows.find(([city]) => city === 'Pune'), ['Pune', 6250, 3200])
  assert.match(result.sql!, /SELECT DISTINCT/)
  assert.doesNotMatch((await example(0)).sql!, /SELECT DISTINCT/)
  messy.close()
})

test('a filter applies to every total', async () => {
  const result = await ask(db, model!, { metrics: ['order_lines.sales', 'refunds.refunded'], filters: ["customers.kind = 'school'"] })
  assert.deepEqual(result.answer!.rows, [[5300, 800]])
  const none = await ask(db, model!, { metrics: ['order_lines.sales', 'orders.order_count'], filters: ["customers.city = 'Delhi'"] })
  assert.deepEqual(none.answer!.rows, [[null, 0]])
})
