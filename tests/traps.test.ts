// Models and data that once gave a wrong answer, a crash or an endless wait.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { ask, explain, same } from '../src/core/answer.ts'
import { loadModel, type Model } from '../src/core/model.ts'
import { parseExpression, SyntaxProblem } from '../src/core/parser.ts'
import { sqlName } from '../src/core/print.ts'
import { checkPromises, findUnreadable } from '../src/core/promises.ts'
import { toJson, type Value } from '../src/core/run.ts'
import { openDatabase } from '../src/node-db.ts'
import { openWasmDatabase } from './wasm-db.ts'

let db: Awaited<ReturnType<typeof openDatabase>>
before(async () => void (db = await openDatabase()))
after(() => db.close())

function load(yaml: string): Model {
  const { model, problems } = loadModel(`version: 0.3.0.dev0\nname: m\n${yaml}`)
  assert.ok(model, problems.map((p) => p.message).join('\n'))
  return model
}

/** Sales in shops. Each test says what the tables hold, and which expression a field has. */
const sales = ({ city = 'city', key = 'id', total = 'SUM(amount)', from = '[shop]', to = '[id]' } = {}) =>
  load(`datasets:
  - name: sales
    source: sales
    fields:
      - {name: shop, expression: {sql: shop}}
      - {name: part, expression: {sql: part}}
      - {name: amount, expression: {sql: amount}}
    metrics:
      - {name: total, expression: {sql: ${JSON.stringify(total)}}}
      - {name: number, expression: {sql: COUNT(*)}}
  - name: shops
    source: shops
    primary_key: [part, id]
    fields:
      - {name: id, expression: {sql: ${JSON.stringify(key)}}}
      - {name: part, expression: {sql: part}}
      - {name: city, expression: {sql: ${JSON.stringify(city)}}}
    metrics:
      - {name: shop_count, expression: {sql: COUNT(*)}}
relationships:
  - {name: sales_to_shops, from: sales, to: shops, from_columns: ${from}, to_columns: ${to}}
`)

const BY_CITY = { metrics: ['sales.total', 'sales.number'], dimensions: ['shops.city'] }

/** The answer with the data checked first and without. They must be the same. */
async function answers(model: Model, setup: string, question: object = BY_CITY): Promise<Value[][]> {
  await db.run(setup)
  const { proven } = await checkPromises(db, model)
  const [checked, unchecked] = [await ask(db, model, question, proven), await ask(db, model, question)]
  assert.equal(checked.refusal, undefined)
  assert.deepEqual(checked.answer!.rows, unchecked.answer!.rows)
  return checked.answer!.rows
}

test('a row without a match has no city, even if the model has a name for shops without one', async () => {
  const setup = `CREATE OR REPLACE TABLE shops AS SELECT * FROM (VALUES (1, 0, 'Pune'), (2, 0, NULL)) t(id, part, city);
    CREATE OR REPLACE TABLE sales AS SELECT * FROM (VALUES (1, 0, 10), (2, 0, 20), (9, 0, 40), (NULL, 0, 80)) t(shop, part, amount)`
  const wanted = [['Pune', 10, 1], ['unknown', 20, 1], [null, 120, 2]]
  assert.deepEqual(await answers(sales({ city: "COALESCE(city, 'unknown')" }), setup), wanted)
  assert.deepEqual(await answers(sales({ city: "CASE WHEN city IS NULL THEN 'unknown' ELSE city END" }), setup), wanted)
  const filtered = { ...BY_CITY, filters: ["shops.city = 'unknown'"] }
  assert.deepEqual(await answers(sales({ city: "COALESCE(city, 'unknown')" }), setup, filtered), [['unknown', 20, 1]])
})

test('a key that is unique as text can still match twice as a number', async () => {
  const sale = (type: string, value: string) => `CREATE OR REPLACE TABLE sales AS SELECT ${value}::${type} AS shop, 0 AS part, 10 AS amount`
  const shops = (type: string, ...ids: string[]) => `CREATE OR REPLACE TABLE shops AS SELECT id::${type} AS id, 0 AS part, 'Pune' AS city FROM (VALUES ${ids.map((id) => `(${id})`).join(', ')}) t(id);`
  assert.deepEqual(await answers(sales(), shops('VARCHAR', "'7'", "'007'") + sale('INTEGER', '7')), [['Pune', 10, 1]])
  assert.deepEqual(await answers(sales(), shops('BIGINT', '9007199254740992', '9007199254740993') + sale('DOUBLE', '9007199254740992')), [['Pune', 10, 1]])
  // Whole numbers of different sizes compare as they are, so the short SQL is fine.
  await db.run(shops('BIGINT', '7') + sale('INTEGER', '7'))
  assert.equal((await checkPromises(db, sales())).proven.size, 1)
})

test('keys of two fields, one of them sometimes missing', async () => {
  const model = sales({ from: '[shop, part]', to: '[id, part]' })
  const setup = `CREATE OR REPLACE TABLE shops AS SELECT * FROM (VALUES (1, 1, 'Pune'), (1, 2, 'Kochi'), (1, NULL, 'Delhi'), (1, NULL, 'Agra')) t(id, part, city);
    CREATE OR REPLACE TABLE sales AS SELECT * FROM (VALUES (1, 1, 10), (1, 2, 20), (1, NULL, 40)) t(shop, part, amount)`
  assert.deepEqual(await answers(model, setup), [['Kochi', 20, 1], ['Pune', 10, 1], [null, 40, 1]])
  await db.run("INSERT INTO shops VALUES (1, 2, 'Surat')")
  const { broken } = await checkPromises(db, model)
  // The relationship lists id first and the key lists part first. Each example must follow its own order.
  assert.deepEqual(broken.map((b) => [b.kind, b.fields.map((f) => f.name), b.example]), [['relationship', ['id', 'part'], [1, 2]], ['key', ['part', 'id'], [2, 1]]])
})

test('a table may have a column called count_once_row', async () => {
  const model = load(`datasets:
  - {name: a, source: a, fields: [{name: b, expression: {sql: b}}], metrics: [{name: n, expression: {sql: COUNT(*)}}, {name: s, expression: {sql: SUM(source.count_once_row)}}]}
  - {name: b, source: b, fields: [{name: b, expression: {sql: b}}, {name: g, expression: {sql: "COALESCE(g, '-')"}}]}
relationships: [{name: r, from: a, to: b, from_columns: [b], to_columns: [b]}]`)
  const setup = "CREATE TABLE a AS SELECT 1 AS b, 5 AS count_once_row, FALSE AS count_once_found FROM range(3); CREATE TABLE b AS SELECT 1 AS b, 'x' AS g, FALSE AS count_once_found"
  assert.deepEqual(await answers(model, setup, { metrics: ['a.n'], dimensions: ['b.g'] }), [['x', 3]])
  assert.deepEqual(await answers(model, setup.replaceAll('CREATE', 'CREATE OR REPLACE'), { metrics: ['a.s'], dimensions: ['b.g'] }), [['x', 15]])
})

test('line breaks in names, text and comments stay as they are', async () => {
  const model = load(`datasets:
  - name: a
    source: |
      SELECT 'x
      y' AS "Net
      Sales", 5 AS v, 1 AS b -- it's a comment
    fields:
      - {name: net, expression: {sql: "\\"Net\\nSales\\""}}
      - {name: b, expression: {sql: b}}
      - {name: v, expression: {sql: v}}
    metrics:
      - {name: found, expression: {sql: "COUNT(*) FILTER (WHERE net = 'x\\ny')"}}
  - {name: b, source: SELECT 1 AS b, fields: [{name: b, expression: {sql: b}}], metrics: [{name: n, expression: {sql: COUNT(*)}}]}
relationships: [{name: r, from: a, to: b, from_columns: [b], to_columns: [b]}]`)
  assert.deepEqual(await answers(model, '', { metrics: ['a.found', 'b.n'], dimensions: ['b.b'], filters: [] }), [[1, 1, 1]])
  assert.deepEqual(await answers(model, '', { metrics: ['a.found'], dimensions: ['a.net', 'a.net'], filters: ["a.net = 'x\ny'"] }), [['x\ny', 'x\ny', 1]])
})

test('a date moved by a month is a date, wherever it is written', async () => {
  const model = load(`datasets:
  - name: a
    source: SELECT DATE '2026-01-31' AS d
    fields:
      - {name: due, datatype: Date, expression: {sql: "DATEADD(month, 1, d)"}}
    metrics:
      - {name: latest, expression: {sql: "MAX(DATEADD(day, 1, due))"}}`)
  assert.deepEqual(await answers(model, '', { metrics: ['a.latest'], dimensions: ['a.due'] }), [['2026-02-28', '2026-03-01']])
})

test('long numbers keep every digit', async () => {
  await db.run(`CREATE OR REPLACE TABLE sales AS SELECT * FROM (VALUES (1234567890123456788, 0, 1.50), (1234567890123456789, 0, 12345678901234567.89)) t(shop, part, amount);
    CREATE OR REPLACE TABLE shops AS SELECT 1 AS id, 0 AS part, 'Pune' AS city`)
  const model = sales()
  const result = await ask(db, model, { metrics: ['sales.total'], dimensions: ['sales.shop'] })
  assert.deepEqual(result.answer!.rows, [['1234567890123456788', 1.5], ['1234567890123456789', '12345678901234567.89']])
  assert.deepEqual([result.differences, result.lost, result.extra], [[], [], []])
  // In JSON they are numbers again.
  assert.match(JSON.stringify(toJson(result.question!, result.answer!)), /\{"sales\.shop":1234567890123456789,"sales\.total":12345678901234567\.89\}/)
})

test('two numbers are the same if only the last digits of a fraction differ', () => {
  const pairs: [number, number, boolean][] = [[0.1 + 0.2, 0.3, true], [5_000_000_000, 5_000_000_001, false], [NaN, NaN, true], [Infinity, 5, false], [Infinity, Infinity, true], [NaN, 0, false], [0, -0, true]]
  for (const [a, b, wanted] of pairs) assert.equal(same(a, b), wanted, `${a} and ${b}`)
})

test('a part that only one vendor can read is refused, and doesn’t crash', async () => {
  const text = `version: 0.3.0.dev0\nname: m\ndatasets:\n  - name: a\n    source: SELECT 1 AS id\n    primary_key: [strange]\n    fields:\n      - {name: city, expression: {nonportable_dialects: [{dialect: X, expression: city}]}}\n      - {name: strange, expression: {sql: MY_FUNCTION(id)}}\n    metrics:\n      - {name: n, expression: {sql: COUNT(*)}}\n`
  const { model } = loadModel(text)
  assert.equal(explain(model!, { metrics: ['a.n'], dimensions: ['a.city'] }).refusal!.code, 'E_UNSUPPORTED_QUERY')
  // A key that can't be worked out doesn't stop questions that don't use it.
  assert.deepEqual((await checkPromises(db, model!)).broken, [])
  assert.deepEqual((await ask(db, model!, { metrics: ['a.n'] })).answer!.rows, [[1]])
})

test('a field or metric that doesn’t work on the data is found without asking for it', async () => {
  await db.run('CREATE OR REPLACE TABLE sales AS SELECT 1 AS shop, 0 AS part, 10 AS amount; CREATE OR REPLACE TABLE shops AS SELECT 1 AS id, 0 AS part, 5 AS city')
  assert.deepEqual(await findUnreadable(db, sales()), [])
  const found = await findUnreadable(db, sales({ city: 'town' }))
  assert.deepEqual(found.map((f) => f.name), ['shops.city'])
  assert.match(found[0].message, /does not have a column named "town"/)
})

test('a model where everything is connected doesn’t take for ever', () => {
  const tables = Array.from({ length: 30 }, (_, i) => `t${i}`)
  const table = (name: string) => `  - {name: ${name}, source: ${name}, fields: [{name: id, expression: {sql: id}}], metrics: [{name: n, expression: {sql: COUNT(*)}}]}`
  const links = tables.flatMap((from, i) => tables.slice(0, i).map((to) => `  - {name: ${from}_${to}, from: ${from}, to: ${to}, from_columns: [id], to_columns: [id], cardinality: OneToOne}`))
  const model = load(`datasets:\n${[...tables, 'last'].map(table).join('\n')}\nrelationships:\n${links.join('\n')}\n  - {name: to_last, from: t0, to: last, from_columns: [id], to_columns: [id]}`)
  assert.equal(explain(model, { metrics: ['t0.n'], dimensions: ['last.id'] }).refusal, undefined)
  assert.equal(explain(model, { metrics: ['t0.n'], dimensions: ['t1.id'] }).refusal!.code, 'E_AMBIGUOUS_PATH')
})

test('expressions that would overflow the stack or take for ever are refused', () => {
  const long = [`${'- '.repeat(5000)}1`, `${'NOT '.repeat(5000)}TRUE`, Array(5000).fill('TRUE').join(' OR '), 'POSITION('.repeat(5000)]
  for (const text of long) assert.throws(() => parseExpression(text), (e: Error) => e instanceof SyntaxProblem && e.message.length < 200)
  assert.doesNotThrow(() => parseExpression(`${'POSITION('.repeat(100)}a${')'.repeat(100)}`))
  assert.doesNotThrow(() => parseExpression(`a IN (${Array(5000).fill('1').join(', ')})`))
})

test('every word that DuckDB keeps for itself can be a column', async () => {
  const page = await openWasmDatabase()
  for (const on of [db, page]) {
    for (const [word] of (await on.rows('SELECT DISTINCT keyword_name FROM duckdb_keywords()')) as string[][]) {
      const name = sqlName(word)
      await assert.doesNotReject(on.rows(`SELECT COUNT(${name}), ${name}.${name} AS ${name} FROM (SELECT 1 AS ${name}) AS ${name} GROUP BY 2`), word)
    }
  }
  page.close()
})

test('if several tables could be the start, the filter doesn’t matter', () => {
  // The spec leaves the order open here. Apache's own tool gives this code.
  const table = (name: string) => `  - {name: ${name}, source: ${name}, fields: [{name: id, expression: {sql: id}}]}`
  const model = load(`datasets:\n${['a', 'b', 'c'].map(table).join('\n')}\nrelationships: [{name: r, from: a, to: b, from_columns: [id], to_columns: [id], cardinality: OneToOne}]`)
  assert.equal(explain(model, { dimensions: ['a.id', 'b.id'], filters: ['c.id = 1'] }).refusal!.code, 'E_AMBIGUOUS_PATH')
})
