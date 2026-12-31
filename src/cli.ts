// The command line: check a model, get the SQL for a question, or run it on your files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ask, type Result } from './core/answer.ts'
import { Refusal, REFUSALS } from './core/errors.ts'
import { guessModel } from './core/guess.ts'
import { canRead, loadFile, loadFor, tableNameOf } from './core/load.ts'
import { loadModel, type Model } from './core/model.ts'
import { ordinarySql } from './core/ordinary.ts'
import { makePlan } from './core/plan.ts'
import { checkPromises, type Broken } from './core/promises.ts'
import { readQuery, readQueryText } from './core/query.ts'
import { toJson, type Value } from './core/run.ts'
import { planToSql } from './core/sql.ts'

const HELP = `Count Once: totals from an Apache Ossie model, with every row counted once.

  check <model> [--data <folder>]     Look for mistakes in a model, and in the data if given
  sql   <model> <question>            Print the SQL for a question
  ask   <model> <question> --data <folder>
                                      Answer a question, and show where an ordinary join is wrong
  guess <folder>                      Write a first model for a folder of CSV or Parquet files

A question is made of:
  -m, --metric <name>    What to add up, such as order_lines.sales. Repeat for more
  -b, --by <name>        What to split it by, such as customers.city. Repeat for more
  -w, --where <filter>   Which rows to use, such as "orders.delivery_fee > 0"
  --query <file>         Or a JSON file with metrics, dimensions and filters

  --ordinary             With sql: print the ordinary join instead
  --json                 With ask or check: print JSON
  -h, --help             Show this

Exit code 0 means yes, 1 means there is a problem or the question was refused, 2 means the command was wrong.
`

class Misuse extends Error {}

const read = (file: string) => {
  if (!existsSync(file)) throw new Misuse(`There is no file called ${file}.`)
  return readFileSync(file, 'utf8')
}

const filesIn = (folder: string) => {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Misuse(`There is no folder called ${folder}.`)
  return readdirSync(folder)
    .filter(canRead)
    .map((file) => join(folder, file))
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      metric: { type: 'string', short: 'm', multiple: true },
      by: { type: 'string', short: 'b', multiple: true },
      where: { type: 'string', short: 'w', multiple: true },
      query: { type: 'string' },
      data: { type: 'string' },
      ordinary: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, path, ...rest] = positionals
  if (values.help || !command) {
    console.log(HELP)
    return values.help ? 0 : 2
  }
  if (!['check', 'sql', 'ask', 'guess'].includes(command)) throw new Misuse(`There is no command called ${command}.`)
  if (!path) throw new Misuse(`${command} needs ${command === 'guess' ? 'a folder' : 'a model file'}.`)
  if (rest.length) throw new Misuse(`Didn’t expect ${rest[0]}. Put names with spaces in quotes.`)

  if (command === 'guess') return guess(path)

  const { model, problems } = loadModel(read(path))
  if (command === 'check') return check(model, problems, values)
  if (!model) {
    for (const p of problems) console.error(`${path}${p.line ? `:${p.line}` : ''}  ${p.message}`)
    return 1
  }

  const input = values.query ? undefined : { metrics: values.metric ?? [], dimensions: values.by ?? [], filters: values.where ?? [] }
  const query = () => (input ? readQuery(input) : readQueryText(read(values.query!)))
  if (command === 'sql') {
    const plan = makePlan(query(), model)
    const sql = values.ordinary ? ordinarySql(plan) : planToSql(plan)
    console.log(sql ?? '-- These tables aren’t connected, so there is no ordinary join.')
    return 0
  }

  if (!values.data) throw new Misuse('ask needs --data with the folder your files are in.')
  query()
  const db = await open(model, values.data)
  const { proven, broken } = await checkPromises(db, model)
  const result = await ask(db, model, input ?? JSON.parse(read(values.query!)), proven)
  if (result.refusal) throw result.refusal
  if (values.json) {
    console.log(JSON.stringify({ ...toJson(result.question!, result.answer!.rows), sql: result.sql, broken: broken.map(brokenText) }, null, 2))
  } else {
    show(result, broken)
  }
  return 0
}

async function open(model: Model, folder: string) {
  const { openDatabase } = await import('./node-db.ts')
  const db = await openDatabase()
  const missing = await loadFor(db, model, filesIn(folder))
  if (missing.length) throw new Misuse(`${folder} has no file for ${missing.join(', ')}. Name each file after its table, such as ${missing[0].split('.').at(-1)}.csv.`)
  // The files are in memory now, and a model's own SQL has no business reading anything else.
  await db.run('SET enable_external_access = false')
  return db
}

async function guess(folder: string): Promise<number> {
  const files = filesIn(folder)
  if (files.length === 0) throw new Misuse(`${folder} has no CSV, TSV, Parquet or JSON files.`)
  const { openDatabase } = await import('./node-db.ts')
  const db = await openDatabase()
  for (const file of files) await loadFile(db, [tableNameOf(file)], file)
  console.log(await guessModel(db, files.map(tableNameOf)))
  return 0
}

async function check(model: Model | undefined, problems: ReturnType<typeof loadModel>['problems'], values: { data?: string; json?: boolean }): Promise<number> {
  const broken = model && values.data ? (await checkPromises(await open(model, values.data), model)).broken : []
  if (values.json) console.log(JSON.stringify({ ok: !!model && broken.length === 0, problems, broken: broken.map(brokenText) }, null, 2))
  else {
    for (const p of problems) console.log(`${p.severity}${p.line ? `, line ${p.line}` : ''}: ${p.message}`)
    for (const b of broken) console.log(`data: ${brokenText(b)}`)
    if (model && !broken.length) {
      const metrics = [...model.datasets.values()].reduce((n, d) => n + d.metrics.size, model.metrics.size)
      console.log(`${model.name} is fine: ${model.datasets.size} datasets, ${model.relationships.length} relationships, ${metrics} metrics${values.data ? ', and the data keeps its promises' : ''}.`)
    }
  }
  return model && broken.length === 0 ? 0 : 1
}

export function brokenText({ kind, dataset, fields, step, repeated, example, exampleRows }: Broken): string {
  const names = fields.map((f) => f.name).join(', ')
  const others = repeated > 1 ? ` ${repeated} values repeat.` : ''
  const found = `${exampleRows} rows of ${dataset.name} have ${names} ${example.join(', ')}.${others}`
  return kind === 'key'
    ? `${names} is a key of ${dataset.name}, but ${found}`
    : `each row of ${step!.from.name} should match one row of ${dataset.name}, but ${found}`
}

function show(result: Result, broken: Broken[]): void {
  const { answer, ordinary, differences, lost, extra, recounts, question } = result
  const wrong = new Map(differences.map((d) => [`${d.row},${d.column}`, d.ordinary]))
  const cell = (value: Value) => (value === null ? '-' : typeof value !== 'number' ? String(value) : Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : 'divided by zero')
  table(answer!.columns, answer!.rows.map((row, i) => row.map((value, j) => (wrong.has(`${i},${j}`) ? `${cell(value)}  (a join says ${cell(wrong.get(`${i},${j}`)!)})` : cell(value)))))
  console.log()
  if (!ordinary) console.log('There is no ordinary join to compare with.')
  else if (differences.length + lost.length === 0) console.log('An ordinary join gets this one right too.')
  else {
    const parts = [
      differences.length ? `${differences.length} wrong number${differences.length > 1 ? 's' : ''}` : '',
      lost.length ? `${lost.length} missing row${lost.length > 1 ? 's' : ''}` : '',
    ].filter(Boolean)
    console.log(`An ordinary join would have given ${parts.join(' and ')}.`)
    for (const { home, repeated, total, missing } of recounts) {
      if (repeated) console.log(`  ${home.name}: it counts ${repeated} of ${total} rows more than once`)
      if (missing) console.log(`  ${home.name}: it leaves out ${missing} of ${total} rows`)
    }
  }
  if (extra.length) console.log(`It would also add ${extra.length} row${extra.length > 1 ? 's' : ''} with nothing in ${extra.length > 1 ? 'them' : 'it'}.`)
  const used = new Set(result.plan!.branches.flatMap((b) => b.steps.map((s) => s.relationship)))
  for (const b of broken.filter((b) => b.step && used.has(b.step.relationship))) {
    console.log(`\nWatch out: ${brokenText(b)}`)
    if (question!.dimensions.length) console.log('Each row still counts once in every group, but it can be in more than one group.')
  }
}

function table(header: string[], rows: string[][]): void {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)))
  const line = (row: string[]) => row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()
  console.log(line(header))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const row of rows) console.log(line(row))
}

try {
  process.exitCode = await main()
} catch (problem) {
  if (problem instanceof Refusal) {
    console.error(`${REFUSALS[problem.code]}\n${problem.message}${problem.remedy ? `\n${problem.remedy}` : ''}\n(${problem.code})`)
    process.exitCode = 1
  } else if (problem instanceof Misuse || (problem as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
    console.error(`${(problem as Error).message}\nRun with --help to see how it works.`)
    process.exitCode = 2
  } else throw problem
}
