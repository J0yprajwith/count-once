// Runs the official Ossie compliance cases (third_party/apache-ossie) against Count Once.
//
// Each case is a script for Apache's own test runner. It names some data and a model, asks
// one or more questions, and says what each must return. This reads those scripts as they
// are, so the expected answers come from the standard and not from this project.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Refusal } from '../src/core/errors.ts'
import { loadModel } from '../src/core/model.ts'
import { makePlan } from '../src/core/plan.ts'
import { readQueryText } from '../src/core/query.ts'
import { execute, jsonColumns, toJson, type Database } from '../src/core/run.ts'
import { planToSql, type SqlOptions } from '../src/core/sql.ts'
import { openDatabase } from '../src/node-db.ts'

const ROOT = join(import.meta.dirname, '../third_party/apache-ossie/compliance/wide_table')

export interface Ask {
  as: 'table' | 'json'
  query: string
  expected: string
}

export interface OfficialCase {
  name: string
  title: string
  data: string
  model: string
  asks: Ask[]
}

export function officialCases(): OfficialCase[] {
  return readdirSync(ROOT)
    .filter((file) => file.endsWith('.ost'))
    .sort()
    .map((file) => {
      const text = readFileSync(join(ROOT, file), 'utf8')
      const script = text.replace(/^#.*$/gm, '')
      const data = /^connect\("(\w+)"\);/m.exec(script)![1]
      const model = /^modelFile\("\w+", "([^"]+)"\);/m.exec(script)![1]
      const title = /^# [ae]\d\d\. (.*)$/m.exec(text)?.[1] ?? file
      const asks = [...script.matchAll(/^execute(Lower|Json)\("\w+", (\{[\s\S]*?\n\})\);\n((?:> [\s\S]*?)(?=\nexecute|$(?![\s\S])))/gm)].map(
        ([, kind, query, expected]): Ask => ({ as: kind === 'Json' ? 'json' : 'table', query, expected: expected.trim() }),
      )
      // A script this can't read must fail loudly, not pass by being skipped.
      if (asks.length !== (script.match(/^execute\w+\(/gm) ?? []).length || asks.length === 0) throw new Error(`Can’t read ${file}`)
      return { name: file.replace('.ost', ''), title, data, model, asks }
    })
}

/** Says what is wrong with Count Once's answer, or undefined if it is right. */
export async function check(test: OfficialCase, ask: Ask, options?: SqlOptions, on?: Database): Promise<string | undefined> {
  const wantedError = /^> error: (\w+)/.exec(ask.expected)?.[1]
  const { model, problems } = loadModel(readFileSync(join(ROOT, test.model), 'utf8'))
  if (!model) return `the model doesn’t load: ${problems[0].message}`
  const own = on ? undefined : await openDatabase()
  const db = on ?? own!
  try {
    // Each script drops its schema first, so one database can take them all.
    await db.run(readFileSync(join(ROOT, test.data, `${test.data}.sql`), 'utf8'))
    const plan = makePlan(readQueryText(ask.query), model)
    if (ask.as === 'json') jsonColumns(plan)
    const answer = await execute(db, planToSql(plan, options))
    if (wantedError) return `expected ${wantedError}, got an answer`
    const [got, wanted] =
      ask.as === 'json'
        ? [comparableJson(toJson(plan, answer.rows)), comparableJson(JSON.parse(between(ask.expected)))]
        : [comparable([answer.columns, ...answer.rows]), comparable(readTable(ask.expected))]
    return got === wanted ? undefined : `expected\n${wanted}\ngot\n${got}`
  } catch (problem) {
    if (!(problem instanceof Refusal)) throw problem
    return problem.code === wantedError ? undefined : `expected ${wantedError ?? 'an answer'}, got ${problem.code}: ${problem.message}`
  } finally {
    own?.close()
  }
}

/** The text of the `{_|…|_}` block that a script puts long results in. */
const between = (text: string) => /\{_*\|([\s\S]*?)\|_*\}/.exec(text)![1]

function readTable(text: string): unknown[][] {
  const lines = text.split('\n').filter((line) => line.startsWith('|') && !line.startsWith('|_}') && !line.startsWith('|}'))
  return lines.map((line) => line.slice(1, -1).split('|').map((cell) => (cell.trim() === '' ? null : cell.trim() === '""' ? '' : cell.trim())))
}

/** Rows have no order, and 350.00 is the same number as 350 (compliance/query/README.md). */
function comparable([header, ...rows]: unknown[][]): string {
  const cell = (value: unknown) => (value === null ? 'NULL' : typeof value !== 'boolean' && !Number.isNaN(Number(value)) ? String(Number(value)) : String(value))
  return [header.join(' | '), ...rows.map((row) => row.map(cell).join(' | ')).sort()].join('\n')
}

function comparableJson({ columns, rows }: { columns: object[]; rows: object[] }): string {
  return JSON.stringify([columns, rows.map((row) => JSON.stringify(row)).sort()], null, 1)
}
