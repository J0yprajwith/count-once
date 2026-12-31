// Everything there is to show about one question: the answer, what an ordinary join would
// have said, and how many times it counted each row.
import { Refusal } from './errors.ts'
import type { Call } from './ast.ts'
import { isAggregate, type Dataset, type Field, type Model } from './model.ts'
import { references } from './model.ts'
import { copiesSql, ordinarySql } from './ordinary.ts'
import { metricName, planQuestion, resolve, target, type Component, type Plan, type Question } from './plan.ts'
import { readQuery, type Query } from './query.ts'
import { execute, type Answer, type Database, type Value } from './run.ts'
import { planToSql } from './sql.ts'

export interface Recount {
  home: Dataset
  /** The totals that add up this dataset's rows. */
  components: Component[]
  fields: Field[]
  /** The most repeated rows first. */
  rows: { copies: number; values: Value[] }[]
  total: number
  repeated: number
  missing: number
}

export interface Difference {
  row: number
  column: number
  right: Value
  ordinary: Value
}

export interface Result {
  question?: Question
  plan?: Plan
  refusal?: Refusal
  sql?: string
  answer?: Answer
  ordinary?: { sql: string; answer?: Answer }
  /** Cells where the ordinary join is wrong. Rows are those of `answer`. */
  differences: Difference[]
  /** Rows of the answer that the ordinary join leaves out, and rows it adds. */
  lost: number[]
  extra: Value[][]
  recounts: Recount[]
  /** For a refused question: what the ordinary join's column adds up to, and what it should. */
  inflated?: { metric: string; ordinary: number; right: number }
}

const SHOWN = 60

/** What can be said about a question with only the model: a refusal, or the SQL. */
export function explain(model: Model, input: unknown, proven?: ReadonlySet<string>): Result {
  const result: Result = { differences: [], lost: [], extra: [], recounts: [] }
  try {
    const query: Query = readQuery(input)
    result.question = resolve(query, model)
    result.plan = planQuestion(result.question)
    result.sql = planToSql(result.plan, { proven })
  } catch (problem) {
    if (!(problem instanceof Refusal)) throw problem
    result.refusal = problem
  }
  const sql = result.question?.measures.length ? ordinarySql(result.question) : undefined
  if (sql) result.ordinary = { sql }
  return result
}

export async function ask(db: Database, model: Model, input: unknown, proven?: ReadonlySet<string>): Promise<Result> {
  const result = explain(model, input, proven)
  if (result.plan) result.answer = sortRows(await execute(db, result.sql!), result.plan.dimensions.length)
  const { question, plan, answer } = result
  // Without totals there is nothing to count twice.
  if (!question || question.measures.length === 0 || result.refusal?.code === 'E_UNSUPPORTED_QUERY') return result

  const sql = result.ordinary?.sql
  if (!sql) return result
  const keys = question.dimensions.length
  const ordinary = sortRows(await execute(db, sql), keys)
  result.ordinary = { sql, answer: ordinary }
  if (answer) compare(result, answer, ordinary, keys)
  else result.inflated = await inflation(db, question, ordinary)

  const components = [...new Set(question.measures.flatMap((m) => m.components))]
  for (const home of new Set(components.map((c) => c.home))) {
    const mine = components.filter((c) => c.home === home)
    const counted = await recount(db, question, home, mine, plan)
    if (counted) result.recounts.push(counted)
  }
  return result
}

function sortRows(answer: Answer, keys: number): Answer {
  const order = (a: Value, b: Value, i: number): number => {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    return (answer.numeric[i] && Number(a) - Number(b)) || String(a).localeCompare(String(b), 'en', { numeric: true })
  }
  const rows = [...answer.rows].sort((a, b) => {
    for (let i = 0; i < keys; i++) {
      const by = order(a[i], b[i], i)
      if (by) return by
    }
    return 0
  })
  return { ...answer, rows }
}

/** Fractions that were added up in another order may differ a little at the end. Whole numbers may not. */
export function same(a: Value, b: Value): boolean {
  if (typeof a !== 'number' || typeof b !== 'number') return a === b
  if (!Number.isFinite(a) || !Number.isFinite(b) || (Number.isSafeInteger(a) && Number.isSafeInteger(b))) return a === b || (Number.isNaN(a) && Number.isNaN(b))
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b))
}

function compare(result: Result, right: Answer, ordinary: Answer, keys: number): void {
  // As text, because JSON would write infinity as null.
  const id = (row: Value[]) => JSON.stringify(row.slice(0, keys).map((value) => [typeof value, String(value)]))
  const byKey = new Map(ordinary.rows.map((row) => [id(row), row]))
  right.rows.forEach((row, i) => {
    const other = byKey.get(id(row))
    if (!other) {
      result.lost.push(i)
      return
    }
    byKey.delete(id(row))
    for (let column = keys; column < row.length; column++) {
      if (!same(row[column], other[column])) result.differences.push({ row: i, column, right: row[column], ordinary: other[column] })
    }
  })
  result.extra = [...byKey.values()]
}

/** Can the values in a column be added up to give the total? */
const isAdditive = ({ expr }: Component) => isAggregate(expr) && ['SUM', 'COUNT'].includes((expr as Call).name.toUpperCase()) && !(expr as Call).distinct

async function inflation(db: Database, question: Question, ordinary: Answer): Promise<Result['inflated']> {
  const keys = question.dimensions.length
  let worst: Result['inflated']
  for (const [i, measure] of question.measures.entries()) {
    if (!measure.metric.dataset || !isAdditive(measure.components[0])) continue
    try {
      const whole = planQuestion({ ...question, dimensions: [], measures: [measure] })
      const right = Number((await execute(db, planToSql(whole))).rows[0][0] ?? 0)
      const sum = ordinary.rows.reduce((total, row) => total + Number(row[keys + i] ?? 0), 0)
      const off = Math.abs(sum - right)
      if (!same(sum, right) && (!worst || off > Math.abs(worst.ordinary - worst.right))) {
        worst = { metric: measure.metric.label === measure.metric.name ? metricName(measure.metric) : measure.metric.label, ordinary: sum, right }
      }
    } catch (problem) {
      // The filter may be the reason for the refusal. Then there is no right total to compare with.
      if (!(problem instanceof Refusal)) throw problem
    }
  }
  return worst
}

async function recount(db: Database, question: Question, home: Dataset, components: Component[], plan?: Plan): Promise<Recount | undefined> {
  const read = components.flatMap((c) => references(c.expr).map((ref) => target(c, ref))).filter((to) => !('column' in to)) as Field[]
  const label = [...home.fields.values()].find((f) => !f.hidden && f.expr && f.datatype === 'String' && !isKey(home, f))
  const fields = [...new Set([...home.primaryKey, ...(label ? [label] : []), ...read])].filter((f) => f.expr).slice(0, 4)
  const sql = copiesSql(question, home, fields, plan)
  if (!sql) return undefined
  const [[total, repeated, missing]] = (
    await execute(db, `SELECT COUNT(*), COUNT(*) FILTER (WHERE copies > 1), COUNT(*) FILTER (WHERE copies = 0) FROM (\n${sql}\n)`)
  ).rows as number[][]
  const { rows } = await execute(db, `SELECT * FROM (\n${sql}\n) ORDER BY copies = 0 DESC, copies DESC LIMIT ${SHOWN}`)
  return { home, components, fields, total, repeated, missing, rows: rows.map(([copies, ...values]) => ({ copies: copies as number, values })) }
}

/** A key, or a field that points at another dataset's key: no use as a description. */
const isKey = (home: Dataset, field: Field) => home.primaryKey.includes(field) || /(^|_)id$/i.test(field.name)
