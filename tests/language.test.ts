// What each part of the expression language means, checked by running it.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { substitute } from '../src/core/ast.ts'
import { ANSWERS_NULL, FUNCTIONS } from '../src/core/functions.ts'
import { parseExpression, SyntaxProblem } from '../src/core/parser.ts'
import { isNullWithoutRow, toSql, Unsupported } from '../src/core/print.ts'
import { execute, type Value } from '../src/core/run.ts'
import { openDatabase } from '../src/node-db.ts'
import { openWasmDatabase } from './wasm-db.ts'

// Every value is checked on the DuckDB for Node and on the one that the page uses.
let db: Awaited<ReturnType<typeof openDatabase>>
let page: typeof db
before(async () => {
  db = await openDatabase()
  page = await openWasmDatabase()
  for (const each of [db, page]) await each.run("CREATE TABLE t AS SELECT * FROM (VALUES (1, 10, 'a', DATE '2026-01-31'), (2, 20, 'b', DATE '2026-03-01'), (3, 30, NULL, NULL), (4, NULL, 'a', DATE '2025-12-29')) AS v(id, n, s, d)")
})
after(() => {
  db.close()
  page.close()
})

const sql = (text: string) =>
  toSql(substitute(parseExpression(text), (e) => (e.kind === 'ref' ? { kind: 'sql', text: e.parts[0].name, isDate: e.parts[0].name === 'd' } : undefined)))
const run = async (text: string, on: typeof db, from = '') => (await execute(on, `SELECT ${sql(text)}${from}`)).rows[0][0]

const VALUES: Record<string, Value> = {
  // Precedence survives being written out again
  '2 + 3 * 4': 14,
  '(2 + 3) * 4': 20,
  '10 - (4 - 3)': 9,
  '20 / (4 / 2)': 10,
  '-(-3)': 3,
  '- - 3': 3,
  '2 - -3': 5,
  "'a' || 'b' || 'c'": 'abc',
  "'n' || (1 + 2)": 'n3',
  'NOT (TRUE AND FALSE)': true,
  'NOT TRUE OR TRUE': true,
  'NOT (TRUE OR TRUE)': false,
  '(1 = 1) = TRUE': true,
  'FALSE = (NULL IS NULL)': false,
  '(1 = 2) IS NOT NULL': true,
  '1 BETWEEN 0 AND 2 AND FALSE': false,
  // Division keeps its fraction, and halves round away from zero
  '5 / 2': 2.5,
  '-10 / 8': -1.25,
  'ROUND(2.5, 0)': 3,
  'ROUND(-2.5, 0)': -3,
  'ROUND(0.125, 2)': 0.13,
  'TRUNC(5 / 2, 0)': 2,
  'TRUNCATE(1.567, 2)': 1.56,
  'MOD(7, 3)': 1,
  '7 % 3': 1,
  'LOG(2, 8)': 3,
  'POWER(2, 10)': 1024,
  // GREATEST and LEAST are NULL if anything is
  'GREATEST(1, 3, 2)': 3,
  'GREATEST(1, NULL)': null,
  'LEAST(NULL, 1)': null,
  // NULL
  'NULL = NULL': null,
  'NULL IS NOT DISTINCT FROM NULL': true,
  '1 IS DISTINCT FROM NULL': true,
  'NVL(NULL, 5)': 5,
  'IFNULL(NULL, 5)': 5,
  'NVL2(1, 2, 3)': 2,
  'NVL2(NULL, 2, 3)': 3,
  'ZEROIFNULL(NULL)': 0,
  'NULLIFZERO(0)': null,
  'IF(1 > 2, 3, 4)': 4,
  'IFF(NULL, 3, 4)': 4,
  // Text
  "CHARINDEX('c', 'abc')": 3,
  "POSITION('c' IN 'abc')": 3,
  "STARTSWITH('a_c', 'a_')": true,
  "STARTSWITH('abc', 'a_')": false,
  "ENDSWITH('abc', 'bc')": true,
  "CONTAINS('abc', 'd')": false,
  "'abc' LIKE 'A%'": false,
  "'abc' ILIKE 'A%'": true,
  "REGEXP_LIKE('abc', 'b.')": true,
  "REGEXP_COUNT('abab', 'a')": 2,
  "REGEXP_REPLACE('aaa', 'a', 'b')": 'bbb',
  "SPLIT_PART('a,b,c', ',', 2)": 'b',
  "'it''s'": "it's",
  // Dates: a day moved by a month is still a day, and Monday is 1
  "DATEADD(month, 1, DATE '2026-01-31')": '2026-02-28',
  "DATEADD(day, -1, DATEADD(month, 1, DATE '2026-01-01'))": '2026-01-31',
  "DATEADD(hour, 1, DATE '2026-01-01')": '2026-01-01 01:00:00',
  "DATE_TRUNC('week', DATE '2026-01-04')": '2025-12-29',
  "DATEDIFF(month, DATE '2025-12-31', DATE '2026-01-01')": 1,
  "DATEDIFF(month, DATE '2026-01-01', DATE '2026-01-31')": 0,
  "DATEDIFF(week, DATE '1981-02-22', DATE '1981-02-23')": 1,
  "DATEDIFF(year, DATE '2026-01-01', DATE '2025-12-31')": -1,
  "DATEDIFF(week, DATE '1981-02-23', DATE '1981-03-01')": 0,
  "DATEDIFF(quarter, DATE '2026-03-31', DATE '2026-04-01')": 1,
  "DATEDIFF(day, TIMESTAMP '2026-01-01 23:59:59', TIMESTAMP '2026-01-02 00:00:01')": 1,
  "DATEDIFF(hour, TIMESTAMP '2026-01-01 10:59:00', TIMESTAMP '2026-01-01 11:01:00')": 1,
  "DATEDIFF(minute, TIMESTAMP '2026-01-01 10:59:59', TIMESTAMP '2026-01-01 11:00:00')": 1,
  "EXTRACT(DAYOFWEEK FROM DATE '2026-01-04')": 7,
  "DATE_PART('dayofweek', DATE '2026-01-05')": 1,
  "QUARTER(DATE '2026-05-01')": 2,
  "TO_DATE('2026-05-01')": '2026-05-01',
  "CAST('2026-05-01 10:00:00' AS TIMESTAMP_NTZ)": '2026-05-01 10:00:00',
  "CAST(1.005 AS DECIMAL(10, 2))": 1.01,
  // DuckDB's own FLOAT would give 1234567.875
  'CAST(1234567.89 AS FLOAT)': 1234567.89,
  "TRY_CAST('x' AS INTEGER)": null,
  "CASE 2 WHEN 1 THEN 'one' WHEN 2 THEN 'two' END": 'two',
  "CASE WHEN FALSE THEN 1 END": null,
}
for (const [text, expected] of Object.entries(VALUES)) {
  test(`${text} is ${JSON.stringify(expected)}`, async () => {
    for (const on of [db, page]) assert.equal(await run(text, on), expected)
  })
}

const TOTALS: Record<string, Value> = {
  'SUM(n)': 60,
  'SUM(n) FILTER (WHERE s = \'a\')': 10,
  'COUNT(*)': 4,
  'COUNT(n)': 3,
  'COUNT(DISTINCT s)': 2,
  'AVG(n)': 20,
  'MEDIAN(n)': 20,
  'STDDEV_POP(n) * STDDEV_POP(n)': 66.66666666666666,
  'VAR_SAMP(n)': 100,
  'PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY n)': 15,
  'PERCENTILE_DISC(0.25) WITHIN GROUP (ORDER BY n DESC)': 30,
  'APPROX_COUNT_DISTINCT(s)': 2,
  'APPROX_PERCENTILE(n, 0.5)': 20,
  'MAX(DATEADD(day, 1, d))': '2026-03-02',
}
for (const [text, expected] of Object.entries(TOTALS)) {
  test(`${text} over four rows is ${JSON.stringify(expected)}`, async () => {
    for (const on of [db, page]) {
      const got = await run(text, on, ' FROM t')
      if (typeof expected === 'number') assert.ok(Math.abs((got as number) - expected) < 1e-9, String(got))
      else assert.equal(got, expected)
    }
  })
}

test('window functions put NULLs where the spec says, whatever DuckDB does', async () => {
  const order = async (text: string) => (await execute(db, `SELECT ${sql(text)} AS place FROM t ORDER BY id`)).rows.map(([place]) => place)
  assert.deepEqual(await order('ROW_NUMBER() OVER (ORDER BY n)'), [1, 2, 3, 4])
  assert.deepEqual(await order('ROW_NUMBER() OVER (ORDER BY n DESC)'), [4, 3, 2, 1])
  assert.deepEqual(await order('ROW_NUMBER() OVER (ORDER BY n DESC NULLS LAST)'), [3, 2, 1, 4])
  assert.deepEqual(await order('SUM(id) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)'), [1, 3, 5, 7])
})

// Calls that need more than the fewest arguments of one kind
const SPECIAL: Record<string, string> = {
  DATE_PART: "DATE_PART('day', d)", DATE_TRUNC: "DATE_TRUNC('day', d)", DATEADD: 'DATEADD(day, 1, d)', DATEDIFF: 'DATEDIFF(day, d, d)',
  PERCENTILE_CONT: 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY n)', PERCENTILE_DISC: 'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY n)',
  APPROX_PERCENTILE: 'APPROX_PERCENTILE(n, 0.5)', TO_DATE: "TO_DATE('2026-01-01')", TO_TIMESTAMP: "TO_TIMESTAMP('2026-01-01 10:00:00')",
  LEFT: 'LEFT(s, 1)', RIGHT: 'RIGHT(s, 1)', SUBSTRING: 'SUBSTRING(s, 1)', SPLIT_PART: "SPLIT_PART(s, ',', 1)", LAG: 'LAG(n) OVER (ORDER BY id)',
  ASIN: 'ASIN(0.5)', ACOS: 'ACOS(0.5)', NTILE: 'NTILE(2) OVER (ORDER BY id)', NTH_VALUE: 'NTH_VALUE(n, 2) OVER (ORDER BY id)', LOG: 'LOG(2, n)',
}
const DATES = ['YEAR', 'QUARTER', 'MONTH', 'DAY', 'DAYOFYEAR', 'HOUR', 'MINUTE', 'SECOND']
const TEXT = ['CONCAT', 'LENGTH', 'LOWER', 'UPPER', 'TRIM', 'LTRIM', 'RTRIM', 'REPLACE', 'CHARINDEX', 'CONTAINS', 'STARTSWITH', 'ENDSWITH', 'REGEXP_LIKE', 'REGEXP_EXTRACT', 'REGEXP_REPLACE', 'REGEXP_COUNT']

/** A call of a function with arguments of the kind it takes: n is a number, s is text, d is a date. */
function callOf(name: string): string {
  if (SPECIAL[name]) return SPECIAL[name]
  const { role, arity } = FUNCTIONS[name]
  const args = Array(arity[0]).fill(DATES.includes(name) ? "TIMESTAMP '2026-01-02 03:04:05'" : TEXT.includes(name) ? 's' : 'n') as string[]
  if (name === 'IF' || name === 'IFF') args[0] = 'n > 1'
  return `${name}(${args.join(', ')})${role === 'window' ? ' OVER (ORDER BY id)' : ''}`
}

test('every function in the table runs on DuckDB', async () => {
  for (const name of Object.keys(FUNCTIONS)) {
    for (const on of [db, page]) await assert.doesNotReject(execute(on, `SELECT ${sql(callOf(name))} FROM t`), name)
  }
})

test('an expression that is said to be NULL without a row really is', async () => {
  const others = ['n', '-n', 'n + 1', '1 || s', 'n > 1', 'NOT n > 1', 'n > 1 AND n < 5', 'n IN (1, 2)', 'n BETWEEN 1 AND 2', "s LIKE 'a'", "POSITION('a' IN s)", 'CAST(n AS VARCHAR)', 'EXTRACT(YEAR FROM d)',
    "REPLACE(s, 'a', 'b')", "REGEXP_EXTRACT(s, 'a')", "REGEXP_REPLACE(s, 'a', 'b')", "REGEXP_COUNT(s, 'a')", "CONTAINS(s, 'a')", "CHARINDEX('a', s)", 'GREATEST(n, 1)', 'ROUND(n, 1)', 'POWER(1, n)']
  const calls = Object.entries(FUNCTIONS)
    .filter(([name, { role }]) => role === 'scalar' && !ANSWERS_NULL.has(name))
    .map(([name]) => callOf(name).replace(/TIMESTAMP '[^']*'/, 'CAST(d AS TIMESTAMP)').replace(/^(TO_\w+)\(.*/, '$1(s)').replace(/^(ASIN|ACOS)\(.*/, '$1(n)'))
  for (const text of [...others, ...calls]) {
    assert.equal(isNullWithoutRow(parseExpression(text)), true, text)
    for (const on of [db, page]) assert.equal((await execute(on, `SELECT ${sql(text)} FROM (SELECT NULL::INTEGER AS n, NULL::VARCHAR AS s, NULL::DATE AS d)`)).rows[0][0], null, text)
  }
  for (const text of ['1', "COALESCE(s, 'x')", 'n IS NULL', 'n > 1 OR TRUE', 'CASE WHEN n > 1 THEN 1 ELSE 2 END', "CONCAT(s, 'x')", 'IF(n > 1, 1, 2)', 'n IS DISTINCT FROM 1', 'CURRENT_DATE']) {
    assert.equal(isNullWithoutRow(parseExpression(text)), false, text)
  }
})

test('what isn’t in the language is refused, not passed on to the database', () => {
  const refused: Record<string, RegExp> = {
    "read_csv('/etc/passwd')": /isn’t a function/,
    'constructor(1)': /isn’t a function/,
    'SUM(1, 2)': /takes 1 argument, not 2/,
    'COALESCE()': /at least 1 argument, not 0/,
    'ROUND(1, 2, 3)': /takes 1 to 2 arguments/,
    'AVG(DISTINCT n)': /DISTINCT/,
    'SUM(*)': /only COUNT/,
    'LOWER(s) FILTER (WHERE TRUE)': /FILTER/,
    'RANK()': /needs OVER/,
    'LOWER(s) OVER ()': /can’t have OVER/,
    'PERCENTILE_CONT(0.5)': /WITHIN GROUP/,
    'SUM(n) WITHIN GROUP (ORDER BY n)': /WITHIN GROUP/,
    "DATE_TRUNC('fortnight', d)": /FORTNIGHT/,
    'EXTRACT(EPOCH FROM d)': /EPOCH/,
    'CAST(1 AS BLOB)': /BLOB/,
  }
  for (const [text, message] of Object.entries(refused)) {
    assert.throws(() => sql(text), (e: Error) => e instanceof Unsupported && message.test(e.message), text)
  }
})

test('text and names can’t break out of their quotes', () => {
  assert.equal(sql("'x''; DROP TABLE t; --'"), "'x''; DROP TABLE t; --'")
  assert.equal(sql('a -- DROP TABLE t'), 'a')
  for (const text of ['1; DROP TABLE t', "'x'; SELECT 1", '(SELECT 1)', 'a) FROM t --', '1 /* unfinished']) {
    assert.throws(() => sql(text), SyntaxProblem, text)
  }
})

test('syntax problems say where they are', () => {
  const at = (text: string) => {
    try {
      parseExpression(text)
    } catch (e) {
      return [(e as SyntaxProblem).at, (e as Error).message]
    }
    return undefined
  }
  assert.deepEqual(at('a = '), [4, 'expected a value, found the end'])
  assert.deepEqual(at('SUM(a'), [5, 'expected ")", found the end'])
  assert.deepEqual(at("a = 'x"), [4, 'this text is missing its closing quote'])
  assert.deepEqual(at('a ? b'), [2, '"?" doesn’t belong in an expression'])
  assert.throws(() => parseExpression('('.repeat(5000) + '1' + ')'.repeat(5000)), /nested too deeply/)
})
