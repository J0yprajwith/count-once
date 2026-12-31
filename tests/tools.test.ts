// The command line, the guessed model, and tables with awkward names.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ask } from '../src/core/answer.ts'
import { guessModel } from '../src/core/guess.ts'
import { makeRoomFor } from '../src/core/load.ts'
import { loadModel } from '../src/core/model.ts'
import { SHOP_DATA, SHOP_MODEL } from '../src/data/shop.ts'
import { openDatabase } from '../src/node-db.ts'

const root = join(import.meta.dirname, '..')

/** A new folder with these files in it. */
function folderWith(files: Record<string, string | Buffer>): string {
  const folder = mkdtempSync(join(tmpdir(), 'count-once-'))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content)
  return folder
}
const SHOP = join(root, 'examples/bookshop')
const cli = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-warnings', join(root, 'src/cli.ts'), ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Kolkata' } })
  return { status, stdout, stderr }
}

test('the example folder is the sample from the page', () => {
  assert.equal(readFileSync(join(SHOP, 'model.yaml'), 'utf8'), SHOP_MODEL)
})

test('ask answers a question and shows what a join gets wrong', () => {
  const { status, stdout } = cli('ask', join(SHOP, 'model.yaml'), '--data', join(SHOP, 'data'), '-m', 'order_lines.sales', '-m', 'refunds.refunded', '-b', 'customers.city')
  assert.equal(status, 0)
  assert.match(stdout, /Hyderabad +4,450 {2}\(a join says 6,100\) +460 {2}\(a join says 1,380\)/)
  assert.match(stdout, /4 wrong numbers and 1 missing row/)
})

test('ask --json gives the standard’s JSON form', () => {
  const { stdout } = cli('ask', join(SHOP, 'model.yaml'), '--data', join(SHOP, 'data'), '-m', 'order_lines.sales', '-b', 'books.genre', '--json')
  const answer = JSON.parse(stdout) as { columns: unknown[]; rows: unknown[] }
  assert.deepEqual(answer.columns[1], { name: 'order_lines.sales', expression: 'order_lines.sales', sql_name: 'sales' })
  assert.deepEqual(answer.rows[0], { 'books.genre': 'fiction', 'order_lines.sales': 3200 })
})

test('exit codes: 1 for a refusal or a mistake, 2 for a wrong command', () => {
  const refused = cli('sql', join(SHOP, 'model.yaml'), '-m', 'refunds.refunded', '-b', 'books.genre')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /E_NO_PATH/)
  const folder = mkdtempSync(join(tmpdir(), 'count-once-'))
  writeFileSync(join(folder, 'bad.yaml'), 'version: 0.3.0.dev0\nname: m\ndatasets: []\n')
  assert.equal(cli('check', join(folder, 'bad.yaml')).status, 1)
  for (const args of [[], ['nonsense'], ['check'], ['check', 'missing.yaml'], ['ask', join(SHOP, 'model.yaml'), '--bogus'], ['ask', join(SHOP, 'model.yaml'), '-m', 'order_lines.sales']]) {
    assert.equal(cli(...args).status, 2, args.join(' '))
  }
})

test('check --data finds a key that isn’t unique', () => {
  const folder = mkdtempSync(join(tmpdir(), 'count-once-'))
  writeFileSync(join(folder, 'model.yaml'), 'version: 0.3.0.dev0\nname: m\ndatasets:\n  - name: a\n    source: a\n    primary_key: [id]\n    fields:\n      - {name: id, expression: {sql: id}}\n')
  writeFileSync(join(folder, 'a.csv'), 'id\n1\n2\n2\n')
  const { status, stdout } = cli('check', join(folder, 'model.yaml'), '--data', folder)
  assert.equal(status, 1)
  assert.match(stdout, /id is a key of a, but 2 rows of a have id 2/)
})

const SMALL = `version: 0.3.0.dev0
name: small
datasets:
  - name: orders
    source: orders
    fields:
      - {name: month, expression: {sql: MONTH(placed)}}
      - {name: year, expression: {sql: YEAR(placed)}}
      - {name: fee, expression: {sql: fee}}
    metrics:
      - {name: fees, expression: {sql: SUM(fee)}}
`
const PLACED = 'placed,fee\n2026-10-31T22:00:00Z,1000\n2026-11-01T10:00:00Z,7\n'

test('check --data finds a column that isn’t there', () => {
  const folder = folderWith({ 'model.yaml': SMALL.replace('SUM(fee)', 'SUM(source.fees)'), 'orders.csv': PLACED })
  const { status, stdout } = cli('check', join(folder, 'model.yaml'), '--data', folder)
  assert.equal(status, 1)
  assert.match(stdout, /orders\.fees doesn’t work on this data.*does not have a column named "fees"/)
  assert.doesNotMatch(stdout, /is fine/)
})

test('times with a time zone are UTC on every computer, and a year isn’t written 2,026', () => {
  const folder = folderWith({ 'model.yaml': SMALL, 'orders.csv': PLACED })
  const { stdout } = cli('ask', join(folder, 'model.yaml'), '--data', folder, '-m', 'orders.fees', '-b', 'orders.year', '-b', 'orders.month')
  assert.match(stdout, /^2026 +10 +1,000\n2026 +11 +7$/m)
})

test('a problem with the files is one sentence, not a crash', () => {
  const problem = (files: Record<string, string | Buffer>, ...args: string[]) => {
    const folder = folderWith(files)
    const { status, stderr } = cli(...args.map((arg) => arg.replace('$', folder)))
    assert.doesNotMatch(stderr, /node:internal|\n {4}at /)
    return `${status} ${stderr}`
  }
  const QUESTION = ['ask', '$/model.yaml', '--data', '$', '-m', 'orders.fees']
  assert.match(problem({ 'model.yaml': SMALL.replace('SUM(fee)', 'SUM(source.fees)'), 'orders.csv': PLACED }, ...QUESTION), /^1 Binder Error.*named "fees"/)
  assert.match(problem({ 'model.yaml': SMALL, 'orders.csv': PLACED, 'Orders.tsv': PLACED }, ...QUESTION), /^1 .*would both be the table orders/)
  assert.match(problem({ 'a.csv': PLACED, 'a.tsv': PLACED }, 'guess', '$'), /^1 .*would both be the table a/)
  assert.match(problem({ 'a.csv': Buffer.from('id,name\n1,José\n2,Müller\n', 'latin1') }, 'guess', '$'), /^1 .*isn’t saved as UTF-8/)
  assert.match(problem({}, 'check', '$'), /^2 There is no file called/)
})

test('an option that would do nothing is a mistake', () => {
  const model = join(SHOP, 'model.yaml')
  const folder = folderWith({ 'question.json': '{"metrics": ["order_lines.sales"]}' })
  assert.match(cli('check', model, '-m', 'x').stderr, /check doesn’t take --metric/)
  assert.match(cli('sql', model, '-m', 'order_lines.sales', '--data', 'x').stderr, /sql doesn’t take --data/)
  const both = cli('sql', model, '--query', join(folder, 'question.json'), '-b', 'customers.city')
  assert.deepEqual([both.status, /not both/.test(both.stderr)], [2, true])
})

test('ask --json gives JSON for a refusal too', () => {
  const { status, stdout } = cli('ask', join(SHOP, 'model.yaml'), '--data', join(SHOP, 'data'), '-m', 'refunds.refunded', '-b', 'books.genre', '--json')
  assert.equal(status, 1)
  assert.equal((JSON.parse(stdout) as { error: { code: string } }).error.code, 'E_NO_PATH')
})

test('files that Windows writes can be read: with a mark at the start, or in UTF-16', () => {
  const folder = folderWith({
    'utf16.yaml': Buffer.from(`\ufeff${SMALL}`, 'utf16le'),
    'marked.yaml': `\ufeff${SMALL}`,
    'marked.json': '\ufeff{"metrics": ["order_lines.sales"]}',
  })
  assert.equal(cli('check', join(folder, 'utf16.yaml')).status, 0)
  assert.equal(cli('check', join(folder, 'marked.yaml')).status, 0)
  assert.equal(cli('sql', join(SHOP, 'model.yaml'), '--query', join(folder, 'marked.json')).status, 0)
})

test('a model can’t read files through its own SQL', () => {
  const folder = mkdtempSync(join(tmpdir(), 'count-once-'))
  writeFileSync(join(folder, 'secret.txt'), 'password\n')
  writeFileSync(
    join(folder, 'model.yaml'),
    `version: 0.3.0.dev0\nname: m\ndatasets:\n  - name: a\n    source: SELECT * FROM read_csv('${join(folder, 'secret.txt')}', header = false)\n    fields:\n      - {name: x, datatype: String, expression: {sql: column0}}\n    metrics:\n      - {name: n, expression: {sql: MAX(x)}}\n`,
  )
  const { status, stdout, stderr } = cli('ask', join(folder, 'model.yaml'), '--data', folder, '-m', 'a.n')
  assert.notEqual(status, 0)
  assert.doesNotMatch(stdout, /password/)
  assert.match(stderr, /disabled/i)
})

test('a guessed model connects the bookshop the way its author did', async () => {
  const db = await openDatabase()
  await db.run(SHOP_DATA)
  const { model, problems } = loadModel(await guessModel(db, ['customers', 'orders', 'books', 'order_lines', 'refunds', 'support_calls']))
  assert.deepEqual(problems, [])
  const links = model!.relationships.map((r) => `${r.from.name}>${r.to.name}`).sort()
  assert.deepEqual(links, ['order_lines>books', 'order_lines>orders', 'orders>customers', 'refunds>orders', 'support_calls>customers'])
  const { answer } = await ask(db, model!, { metrics: ['refunds.total_amount'], dimensions: ['customers.city'] })
  assert.deepEqual(answer!.rows, [['Hyderabad', 460], ['Kochi', 650], ['Pune', 800]])
  db.close()
})

test('a guessed model for awkward names still loads and runs', async () => {
  const db = await openDatabase()
  await db.run(`CREATE TABLE "Sales Data" ("Order ID" INTEGER, "Net ""Total""" DOUBLE, "select" VARCHAR, "yes" BOOLEAN, paid INTEGER, "order" INTEGER);
    INSERT INTO "Sales Data" VALUES (1, 10.5, 'x', true, 3, 7), (2, 4.5, 'y', false, 4, 8)`)
  const text = await guessModel(db, ['Sales Data'])
  const { model, problems } = loadModel(text)
  assert.deepEqual(problems, [], text)
  assert.equal(model!.datasets.get('Sales Data')!.fields.get('PAID')!.hidden, false)
  const { answer } = await ask(db, model!, { metrics: ['"Sales Data"."total_Net ""Total"""', '"Sales Data".total_order'], dimensions: ['"Sales Data".select'] })
  assert.deepEqual(answer!.rows, [['x', 10.5, 7], ['y', 4.5, 8]])
  db.close()
})

test('names that clash with SQL, with each other or with the query’s own names', async () => {
  const db = await openDatabase()
  await makeRoomFor(db, ['shop', 'public', 'by_order'])
  await db.run(`
    CREATE TABLE shop.public.by_order ("group" INTEGER, groups INTEGER, present INTEGER, "key" INTEGER);
    INSERT INTO shop.public.by_order VALUES (1, 5, 100, 1), (1, 6, 200, 2), (2, 7, 300, 2);
    CREATE TABLE groups ("key" INTEGER, "group" INTEGER);
    INSERT INTO groups VALUES (1, 1), (2, 1), (3, 2);`)
  const { model, problems } = loadModel(`version: 0.3.0.dev0
name: m
datasets:
  - name: order
    source: shop.public.by_order
    fields:
      - {name: group, datatype: Integer, expression: {sql: '"group"'}}
      - {name: present, datatype: Integer, expression: {sql: present}}
    metrics:
      - {name: present_total, expression: {sql: "NULLIF(SUM(present), 1)"}}
      - {name: groups, expression: {sql: SUM(source.groups)}}
  - name: groups
    source: groups
    fields:
      - {name: group, datatype: Integer, expression: {sql: '"group"'}}
      - {name: key, datatype: Integer, expression: {sql: key}}
    metrics:
      - {name: present, expression: {sql: "COALESCE(COUNT(*), 0)"}}
  - name: areas
    source: SELECT DISTINCT "group" AS id FROM groups -- a comment at the end
    fields:
      - {name: id, datatype: Integer, expression: {sql: id}}
relationships:
  - {name: a, from: order, to: areas, from_columns: [group], to_columns: [id]}
  - {name: b, from: groups, to: areas, from_columns: [group], to_columns: [id]}
`)
  assert.deepEqual(problems, [])
  for (const proven of [undefined, new Set(['a/areas', 'b/areas'])]) {
    const { answer, refusal } = await ask(db, model!, { dimensions: ['areas.id', { field: 'areas.id', alias: 'id' }], metrics: ['order.present_total', 'order.groups', 'groups.present'] }, proven)
    assert.equal(refusal, undefined)
    assert.deepEqual(answer!.rows, [[1, 1, 300, 11, 2], [2, 2, 300, 7, 1]])
    assert.deepEqual(answer!.columns, ['id', 'id', 'present_total', 'groups', 'present'])
  }
  db.close()
})
