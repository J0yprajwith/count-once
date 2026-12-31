// Runs SQL on any DuckDB, native or in the browser, and gives back plain values.
import { Refusal } from './errors.ts'
import type { Question } from './plan.ts'
import { written } from './names.ts'

/** The little that Count Once needs from a database. */
export interface Database {
  /** Runs one or more statements. */
  run(sql: string): Promise<void>
  /** Runs a query and returns its rows, with values in column order. */
  rows(sql: string): Promise<unknown[][]>
}

export type Value = string | number | boolean | null

export interface Answer {
  columns: string[]
  rows: Value[][]
}

const PLAIN = /^(TINYINT|SMALLINT|INTEGER|UTINYINT|USMALLINT|UINTEGER|FLOAT|DOUBLE|BOOLEAN|VARCHAR)$/
const NUMERIC = /^(BIGINT|UBIGINT|HUGEINT|UHUGEINT|DECIMAL\(.*\))$/

/** Runs a query. Wide whole numbers and decimals come back as numbers, dates as text. */
export async function execute(db: Database, sql: string): Promise<Answer> {
  const described = await db.rows(`DESCRIBE ${sql}`)
  const columns = described.map((row) => String(row[0]))
  const names = columns.map((_, i) => `c${i + 1}`)
  const casts = described.map((row, i) => {
    const type = String(row[1])
    if (PLAIN.test(type)) return names[i]
    return `CAST(${names[i]} AS ${NUMERIC.test(type) ? 'DOUBLE' : 'VARCHAR'})`
  })
  // Names in a result may repeat, so the columns are renamed by position before anything reads them.
  const rows = await db.rows(`SELECT ${casts.join(', ')} FROM (\n${sql}\n) AS answer(${names.join(', ')})`)
  return { columns, rows: rows.map((row) => row.map((value) => (value === undefined ? null : (value as Value)))) }
}

export interface JsonAnswer {
  columns: { name: string; expression: string; sql_name: string }[]
  rows: Record<string, Value>[]
}

/** The JSON form of an answer (section 3.8.2), where every column needs its own name. */
export function toJson(question: Question, rows: Value[][]): JsonAnswer {
  const columns = jsonColumns(question)
  return {
    columns: columns.map(({ name, expression, sql_name }) => ({ name, expression, sql_name })),
    rows: rows.map((row) => Object.fromEntries(columns.map(({ name }, i) => [name, row[i]]))),
  }
}

export function jsonColumns(question: Question) {
  const columns = [
    ...question.dimensions.map(({ entry, field }) => ({ entry, owner: field.dataset.name as string | undefined, own: field.name })),
    ...question.measures.map(({ entry, metric }) => ({ entry, owner: metric.dataset?.name, own: metric.name })),
  ].map(({ entry, owner, own }) => {
    const expression = owner === undefined ? written(own) : `${written(owner)}.${written(own)}`
    const key = entry.alias?.key ?? entry.parts.map((p) => p.key).join('.')
    return { name: entry.alias?.name ?? expression, expression, sql_name: entry.alias?.name ?? own, key }
  })
  columns.forEach((column, i) => {
    const other = columns.findIndex((c, j) => j < i && (c.name === column.name || c.key === column.key))
    if (other >= 0) throw new Refusal('E_NAME_COLLISION', `Columns ${other + 1} and ${i + 1} are both called ${column.name}.`, 'Give one of them an alias.')
  })
  return columns
}
