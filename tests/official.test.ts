// The standard's own tests. The files in third_party/apache-ossie are copied unchanged.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadModel } from '../src/core/model.ts'
import { parseExpression, SyntaxProblem } from '../src/core/parser.ts'
import { check, officialCases } from './ost.ts'
import { openWasmDatabase } from './wasm-db.ts'

const OFFICIAL = join(import.meta.dirname, '../third_party/apache-ossie')
const cases = officialCases()

test('there are 69 official query cases', () => assert.equal(cases.length, 69))

for (const official of cases) {
  test(`${official.name}: ${official.title}`, async () => {
    for (const ask of official.asks) assert.equal(await check(official, ask), undefined)
  })
}

test('all 69 pass on the DuckDB that the page uses too', async () => {
  const db = await openWasmDatabase()
  for (const official of cases) for (const ask of official.asks) assert.equal(await check(official, ask, {}, db), undefined, official.name)
  db.close()
})

test('the official cases can fail', async () => {
  // Without the safeguard, data that breaks the model's promises gives inflated totals.
  const trustEverything = { proven: { has: () => true } as unknown as ReadonlySet<string> }
  const failing = []
  for (const official of cases) {
    for (const ask of official.asks) if (await check(official, ask, trustEverything)) failing.push(official.name.slice(0, 3))
  }
  assert.deepEqual(failing, ['a29', 'a30', 'a31'])
  // A changed expectation is noticed in every kind of result.
  const changed = (name: string, from: string, to: string) => {
    const official = cases.find((c) => c.name.startsWith(name))!
    const ask = official.asks[0]
    assert.ok(ask.expected.includes(from))
    return check(official, { ...ask, expected: ask.expected.replace(from, to) })
  }
  assert.ok(await changed('a01', '350', '351'))
  assert.ok(await changed('a27', '350', '351'))
  assert.ok(await changed('e15', 'E_NO_PATH', 'E_NO_ANCHOR'))
})

for (const [file, valid, count] of [['valid', true, 113], ['invalid', false, 121]] as const) {
  test(`the ${count} official ${file} expressions are ${valid ? 'accepted' : 'rejected'}`, () => {
    const lines = readFileSync(join(OFFICIAL, `compliance/expressions/${file}.txt`), 'utf8').split('\n').filter((line) => line.trim() && !line.startsWith('#'))
    assert.equal(lines.length, count)
    for (const line of lines) {
      if (valid) assert.doesNotThrow(() => parseExpression(line), line)
      else assert.throws(() => parseExpression(line), SyntaxProblem, line)
    }
  })
}

for (const file of ['tpcds_semantic_model.yaml', 'minimal.yaml', 'minimal.json', 'dataset_sources.yaml', 'renamed_fields.yaml']) {
  test(`the official example ${file} loads`, () => {
    const { model, problems } = loadModel(readFileSync(join(OFFICIAL, 'examples', file), 'utf8'))
    assert.ok(model, JSON.stringify(problems))
  })
}
