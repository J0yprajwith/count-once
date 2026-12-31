// Runs SQL on any DuckDB, native or in the browser, and gives back plain values.
import { Refusal } from './errors.ts'
import type { Question } from './plan.ts'
import { referenceTo } from './model.ts'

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
  /** Which columns hold numbers. A number that is too long for JavaScript is there as text (`exact`). */
  numeric: boolean[]
}

const PLAIN = /^(TINYINT|SMALLINT|INTEGER|UTINYINT|USMALLINT|UINTEGER|FLOAT|DOUBLE|BOOLEAN|VARCHAR)$/
const WIDE = /^(BIGINT|UBIGINT|HUGEINT|UHUGEINT|DECIMAL\(.*\))$/

/** What a database says is wrong, without the part that points into the SQL. */
export const databaseMessage = (problem: unknown): string => (problem as Error).message.split(/\n+LINE \d+:/)[0].replace(/\s+/g, ' ').replace(' : ', ' ').trim()

/** Runs a query. Dates come back as text. */
export async function execute(db: Database, sql: string): Promise<Answer> {
  const described = await db.rows(`DESCRIBE ${sql}`)
  const columns = described.map((row) => String(row[0]))
  const types = described.map((row) => String(row[1]))
  const names = columns.map((_, i) => `c${i + 1}`)
  const casts = types.map((type, i) => (PLAIN.test(type) ? names[i] : `CAST(${names[i]} AS VARCHAR)`))
  // Names in a result may repeat, so the columns are renamed by position before anything reads them.
  const rows = await db.rows(`SELECT ${casts.join(', ')} FROM (\n${sql}\n) AS answer(${names.join(', ')})`)
  const value = (cell: unknown, i: number): Value => {
    if (cell === undefined || cell === null) return null
    return WIDE.test(types[i]) ? exact(cell as string) : (cell as Value)
  }
  return { columns, rows: rows.map((row) => row.map(value)), numeric: types.map((type) => WIDE.test(type) || (PLAIN.test(type) && !/BOOLEAN|VARCHAR/.test(type))) }
}

/**
 * A wide whole number or a decimal as a JavaScript number, or as text if that would lose digits.
 * Ids of 18 digits are common, and two of them must not turn into the same number.
 */
function exact(text: string): string | number {
  const short = text.includes('.') ? text.replace(/\.?0+$/, '') : text
  const digits = short.replace(/^-?[0.]*/, '').replace('.', '')
  const fits = digits.length <= 15 || (!short.includes('.') && Number.isSafeInteger(Number(short)))
  return fits ? Number(short) : short
}

export interface JsonAnswer {
  columns: { name: string; expression: string; sql_name: string }[]
  rows: Record<string, Value>[]
}

/** The JSON form of an answer (section 3.8.2), where every column needs its own name. */
export function toJson(question: Question, { rows, numeric }: Pick<Answer, 'rows' | 'numeric'>): JsonAnswer {
  const columns = jsonColumns(question)
  // JSON has no limit on digits, so a number that had to be text can be written as a number again.
  const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => Value }
  const value = (cell: Value, i: number) => (numeric[i] && typeof cell === 'string' ? rawJSON(cell) : cell)
  return {
    columns: columns.map(({ name, expression, sql_name }) => ({ name, expression, sql_name })),
    rows: rows.map((row) => Object.fromEntries(columns.map(({ name }, i) => [name, value(row[i], i)]))),
  }
}

export function jsonColumns(question: Question) {
  const columns = [...question.dimensions.map(({ entry, field }) => ({ entry, member: field })), ...question.measures.map(({ entry, metric }) => ({ entry, member: metric }))].map(({ entry, member }) => {
    const expression = referenceTo(member)
    const key = entry.alias?.key ?? entry.parts.map((p) => p.key).join('.')
    return { name: entry.alias?.name ?? expression, expression, sql_name: entry.alias?.name ?? member.name, key }
  })
  columns.forEach((column, i) => {
    const other = columns.findIndex((c, j) => j < i && (c.name === column.name || c.key === column.key))
    if (other >= 0) throw new Refusal('E_NAME_COLLISION', `Columns ${other + 1} and ${i + 1} are both called ${column.name}.`, 'Give one of them an alias.')
  })
  return columns
}
