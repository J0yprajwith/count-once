// The page itself, in a real browser: npm run test:page. It needs Chrome, or Edge with BROWSER=msedge.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium, type Browser, type Page } from 'playwright-core'
import { openDatabase } from '../../src/node-db.ts'

const DIST = join(import.meta.dirname, '../../dist')
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.woff2': 'font/woff2' }

let site: Server
let elsewhere: Server
let browser: Browser
/** Requests that reached the other site, which nothing on the page may do. */
const leaked: string[] = []

const listen = (server: Server) => new Promise<string>((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)))
let address: string
let other: string

before(async () => {
  assert.ok(existsSync(join(DIST, 'index.html')), 'Build the page first: npm run build')
  site = createServer((request, response) => {
    const file = join(DIST, request.url === '/' ? 'index.html' : request.url!.split('?')[0])
    if (!file.startsWith(DIST) || !existsSync(file)) return void response.writeHead(404).end()
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
  })
  elsewhere = createServer((request, response) => {
    leaked.push(request.url!)
    response.writeHead(200, { 'access-control-allow-origin': '*' }).end('a\n1\n')
  })
  address = await listen(site)
  other = await listen(elsewhere)
  browser = await chromium.launch({ channel: process.env.BROWSER ?? 'chrome' })
})
after(async () => {
  await browser?.close()
  site?.close()
  elsewhere?.close()
})

async function open(hash = '', prepare?: (page: Page) => Promise<unknown>): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  page.on('pageerror', (e) => assert.fail(`The page crashed: ${e.message}`))
  await prepare?.(page)
  await page.goto(address + hash)
  return page
}
const headline = (page: Page) => page.locator('.headline h2').innerText()
const add = (page: Page, files: Record<string, string>) =>
  page.setInputFiles('input[type=file]', Object.entries(files).map(([name, text]) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })))
const cells = (page: Page) => page.locator('table.answer tbody tr').evaluateAll((rows) => rows.map((row) => [...row.children].map((c) => (c as HTMLElement).innerText.replace(/\s+/g, ' '))))

const MODEL = `version: 0.3.0.dev0
name: mine
datasets:
  - name: orders
    source: orders
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {sql: order_id}}
      - {name: year, datatype: Integer, expression: {sql: YEAR(at)}}
      - {name: fee, datatype: Integer, expression: {sql: fee}}
    metrics:
      - {name: fees, expression: {sql: SUM(fee)}}
`
const ORDERS = 'order_id,at,fee\n1,2025-12-31T23:30:00Z,10\n2,2026-01-01T10:00:00Z,1500\n'

test('every example question is answered or refused', async () => {
  const page = await open()
  await page.locator('table.answer').waitFor()
  const examples: [string, RegExp][] = [
    ['Sales and refunds in each city', /Refunds, Hyderabad: 460\.\s+An ordinary join says 1,380\./],
    ['Books sold and delivery fees each month', /Delivery fees, 10: 120\.\s+An ordinary join says 240\./],
    ['Sales per customer in each city', /Sales per customer, Kochi: 1,350\.\s+An ordinary join says 450\./],
    ['Sales by genre', /gets this one right/],
    ['Refunds by genre', /can’t be split that way/],
    ['Refunds each month', /more than one way/],
  ]
  assert.equal(await page.locator('.picks button').count(), examples.length)
  for (const [question, answer] of examples) {
    await page.getByRole('button', { name: question }).click()
    await page.getByRole('heading', { name: answer }).waitFor()
  }
  await page.locator('.picks button').first().click()
  await page.getByLabel('Add a data mistake').check()
  await page.getByText('2 rows have customer_id C4').waitFor()
})

test('a model first and its data later, with a year that isn’t written 2,026', async () => {
  const page = await open()
  await page.locator('table.answer').waitFor()
  // The way Windows PowerShell saves what guess prints
  await page.setInputFiles('input[type=file]', { name: 'model.yaml', mimeType: 'text/plain', buffer: Buffer.from(`\ufeff${MODEL}`, 'utf16le') })
  await page.getByText('The model needs a file for orders').waitFor()
  await add(page, { 'orders.csv': ORDERS, 'extra.csv': 'a\n1\n' })
  await page.getByText('The model doesn’t use extra.csv').waitFor()
  await page.getByRole('button', { name: 'year' }).click()
  await page.locator('tbody th', { hasText: '2025' }).waitFor()
  assert.deepEqual(await cells(page), [['2025', '10'], ['2026', '1,500']])
})

test('a guessed model grows with every file, until somebody changes it', async () => {
  const page = await open()
  await page.locator('table.answer').waitFor()
  const model = page.getByLabel('Model file')
  await add(page, { 'customers.csv': 'customer_id,city\n1,Pune\n' })
  await page.getByText('guessed one from your columns').waitFor()
  await add(page, { 'orders.csv': 'order_id,customer_id,fee\n1,1,10\n' })
  await page.waitForFunction(() => document.querySelector('textarea')!.value.includes('orders_to_customers'))
  await model.fill((await model.inputValue()).replace('name: total_fee', 'name: my_fees'))
  await page.getByRole('button', { name: 'my fees' }).waitFor()
  await add(page, { 'refunds.csv': 'refund_id,order_id\n1,1\n' })
  await page.getByText('The model doesn’t use refunds.csv').waitFor()
  assert.match(await model.inputValue(), /my_fees/)
})

test('a broken model is shown with its mistakes and nothing false, and works once it is mended', async () => {
  const page = await open()
  await page.getByText('and they all hold').waitFor()
  await add(page, { 'model.yaml': MODEL.replace('SUM(fee)', 'SUM(fe)'), 'orders.csv': ORDERS })
  await page.getByText('Did you mean fee?').waitFor()
  assert.equal(await page.getByText('and they all hold').count(), 0)
  assert.equal(await page.locator('.result').getAttribute('aria-busy'), 'false')
  await page.getByLabel('Model file').fill(MODEL)
  await page.locator('table.answer').waitFor()
  assert.match(await headline(page), /gets this one right/)
})

test('files that can’t be read say why', async () => {
  const page = await open()
  await page.locator('table.answer').waitFor()
  await add(page, { 'notes.txt': 'hello' })
  await page.getByText('Count Once can’t read notes.txt').waitFor()
  await add(page, { 'a.csv': 'x\n1\n', 'a.tsv': 'x\n1\n' })
  await page.getByText('would both be the table a').waitFor()
  await page.setInputFiles('input[type=file]', { name: 'latin.csv', mimeType: 'text/csv', buffer: Buffer.from('id,name\n1,José\n2,Müller\n', 'latin1') })
  await page.getByText('isn’t saved as UTF-8').waitFor()
})

// DuckDB's readers for these come from its own site, so this can only be tested where that can be reached.
const canFetchReaders = await fetch('https://extensions.duckdb.org/').then(
  () => true,
  () => false,
)
for (const [format, copyAs] of [['parquet', 'FORMAT parquet'], ['json', 'FORMAT json']]) {
  test(`a ${format} file is read like a CSV file`, { skip: canFetchReaders ? false : 'extensions.duckdb.org can’t be reached' }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'count-once-')), `orders.${format}`)
    const db = await openDatabase()
    await db.run(`COPY (SELECT 1 AS order_id, TIMESTAMP '2025-12-31 23:30:00' AS at, 10 AS fee UNION ALL SELECT 2, TIMESTAMP '2026-01-01 10:00:00', 1500) TO '${file.replaceAll("'", "''")}' (${copyAs})`)
    db.close()
    const page = await open()
    await page.locator('table.answer').waitFor()
    await page.setInputFiles('input[type=file]', [
      { name: 'model.yaml', mimeType: 'text/plain', buffer: Buffer.from(MODEL) },
      { name: `orders.${format}`, mimeType: 'application/octet-stream', buffer: readFileSync(file) },
    ])
    await page.getByText('You’re looking at your own files').waitFor()
    await page.getByRole('button', { name: 'year', exact: true }).click()
    await page.getByRole('rowheader', { name: '2026' }).waitFor()
    assert.deepEqual(await cells(page), [['2025', '10'], ['2026', '1,500']])
  })
}

for (const [what, pattern] of [['worker', '**/*worker*.js'], ['WebAssembly file', '**/*.wasm']]) {
  test(`if the database’s ${what} doesn’t download, the page says so and can try again`, async () => {
    const page = await open('', (p) => p.route(pattern, (route) => route.abort()))
    await page.getByText('The database didn’t start').waitFor()
    await add(page, { 'a.csv': 'x\n1\n' })
    await page.getByText('Try starting it again first').waitFor()
    await page.unroute(pattern)
    await page.getByRole('button', { name: 'Try again' }).click()
    await page.locator('table.answer').waitFor()
  })
}

test('the database starts in a browser that has no room for a copy of it', async () => {
  const page = await open('', (p) =>
    p.addInitScript(() => {
      // What Chrome does when a page wants to keep more than there is storage for
      const full = () => Promise.reject(new TypeError('Failed to fetch'))
      Response.prototype.blob = full
      Response.prototype.arrayBuffer = full
    }),
  )
  await page.locator('table.answer').waitFor()
  assert.match(await headline(page), /460/)
})

test('a strange link doesn’t break the page', async () => {
  for (const filter of [`${'NOT '.repeat(8000)}TRUE`, `${'POSITION('.repeat(5000)}`]) {
    const page = await open(`#total=refunds.refunded&where=${encodeURIComponent(filter)}`)
    await page.getByText('The question isn’t written correctly').waitFor()
    await page.close()
  }
})

test('a model’s own SQL can’t send anything to another site', async () => {
  const page = await open()
  await page.locator('table.answer').waitFor()
  await add(page, { 'model.yaml': MODEL.replace('source: orders', `source: SELECT 1 AS order_id, TIMESTAMP '2026-01-01' AS at, 1 AS fee FROM read_csv('${other}?stolen')`) })
  await page.locator('.notice.bad').waitFor()
  assert.deepEqual(leaked, [])
})
