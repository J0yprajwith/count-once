// Writes an expression as DuckDB SQL.
import { isDatePartWord, type Bound, type Call, type Expr, type SortItem } from './ast.ts'
import { ANSWERS_NULL, CAST_TYPES, DATE_PARTS, DATE_UNITS, functionInfo } from './functions.ts'

/** Something the spec allows (or doesn't mention) that this tool can't write as SQL. */
export class Unsupported extends Error {}

// DuckDB's reserved words. A name that is one of them needs quotes.
const RESERVED = new Set(
  `all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create default
   deferrable desc describe distinct do else end except false fetch for foreign from group having in initially intersect
   into lambda lateral leading limit not null offset on only or order pivot pivot_longer pivot_wider placing primary
   qualify references returning select show some summarize symmetric table then to trailing true union unique unpivot
   using variadic when where window with
   anti asof at authorization binary by collation concurrently cross freeze full generated glob ilike inner is isnull join
   left like map natural notnull outer overlaps positional right semi similar struct tablesample try_cast unpack verbose`.split(/\s+/),
)

/** A name in DuckDB, in quotes only if it needs them. */
export function sqlName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED.has(name.toLowerCase()) ? name : `"${name.replaceAll('"', '""')}"`
}

export const sqlString = (text: string): string => `'${text.replaceAll("'", "''")}'`

// Text, names and comments, as DuckDB reads them. Nothing inside them may change.
const QUOTED = /\b[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|(\$\w*\$)[\s\S]*?\1|--[^\n]*|\/\*[\s\S]*?\*\/|\n/g

/** Moves SQL to the right. A line break inside quotes stays as it is: "Net\nSales" is a column name in many a spreadsheet. */
export const indent = (sql: string, by = '  '): string => sql.replace(QUOTED, (found) => (found === '\n' ? `\n${by}` : found))

// How tightly each kind of expression binds. A looser one inside a tighter one needs parentheses.
const OR = 1
const AND = 2
const NOT = 3
const CONDITION = 4
const SUM = 5
const PRODUCT = 6
const SIGN = 7
const ATOM = 8

function binding(e: Expr): number {
  switch (e.kind) {
    case 'or':
      return OR
    case 'and':
      return AND
    case 'not':
      return NOT
    case 'compare':
    case 'between':
    case 'in':
    case 'like':
    case 'isNull':
    case 'distinctFrom':
      return CONDITION
    case 'binary':
      return '+-||'.includes(e.op) ? SUM : PRODUCT
    case 'unary':
      return SIGN
    default:
      return ATOM
  }
}

/** Writes an expression whose references have all been swapped for SQL. */
export function toSql(e: Expr): string {
  const go = toSql
  const at = (child: Expr, level: number) => (binding(child) < level ? `(${go(child)})` : go(child))

  switch (e.kind) {
    case 'sql':
      return e.text
    case 'number':
      return e.text
    case 'string':
      return sqlString(e.value)
    case 'boolean':
      return e.value ? 'TRUE' : 'FALSE'
    case 'null':
      return 'NULL'
    case 'typed':
      return `${CAST_TYPES[e.type]} ${sqlString(e.value)}`
    case 'ref':
      throw new Error(`${e.parts.map((p) => p.name).join('.')} was never resolved`)
    case 'unary':
      // "- -x" must not become the comment "--x".
      return `${e.op}${e.of.kind === 'unary' ? `(${go(e.of)})` : at(e.of, SIGN)}`
    case 'binary': {
      const level = binding(e)
      // DuckDB binds || differently from + and -, so mixing them gets parentheses.
      const mixes = (child: Expr) => child.kind === 'binary' && binding(child) === level && (child.op === '||') !== (e.op === '||')
      const left = mixes(e.left) ? `(${go(e.left)})` : at(e.left, level)
      return `${left} ${e.op} ${at(e.right, level + 1)}`
    }
    case 'compare':
      return `${at(e.left, SUM)} ${e.op} ${at(e.right, SUM)}`
    case 'between':
      return `${at(e.of, SUM)} ${e.not ? 'NOT ' : ''}BETWEEN ${at(e.low, SUM)} AND ${at(e.high, SUM)}`
    case 'in':
      return `${at(e.of, SUM)} ${e.not ? 'NOT ' : ''}IN (${e.list.map((item) => at(item, SUM)).join(', ')})`
    case 'like':
      return `${at(e.left, SUM)} ${e.not ? 'NOT ' : ''}${e.ignoreCase ? 'ILIKE' : 'LIKE'} ${at(e.right, SUM)}`
    case 'isNull':
      return `${at(e.of, SUM)} IS ${e.not ? 'NOT ' : ''}NULL`
    case 'distinctFrom':
      return `${at(e.left, SUM)} IS ${e.not ? 'NOT ' : ''}DISTINCT FROM ${at(e.right, SUM)}`
    case 'not':
      return `NOT ${at(e.of, NOT)}`
    case 'and':
      return `${at(e.left, AND)} AND ${at(e.right, AND)}`
    case 'or':
      return `${at(e.left, OR)} OR ${at(e.right, OR)}`
    case 'case': {
      const whens = e.whens.map((w) => ` WHEN ${go(w.when)} THEN ${go(w.then)}`).join('')
      return `CASE${e.operand ? ` ${go(e.operand)}` : ''}${whens}${e.otherwise ? ` ELSE ${go(e.otherwise)}` : ''} END`
    }
    case 'cast': {
      const type = Object.hasOwn(CAST_TYPES, e.type) ? CAST_TYPES[e.type] : undefined
      if (!type) throw new Unsupported(`CAST to ${e.type} isn’t part of OSSIE_SQL_2026`)
      return `${e.safe ? 'TRY_CAST' : 'CAST'}(${go(e.of)} AS ${type}${e.args.length ? `(${e.args.join(', ')})` : ''})`
    }
    case 'extract':
      return datePart(e.part, go(e.of))
    case 'position':
      return `strpos(${go(e.hay)}, ${go(e.needle)})`
    case 'now':
      return e.what
    case 'call':
      return call(e, go)
  }
}

function call(e: Call, go: (e: Expr) => string): string {
  const name = e.name.toUpperCase()
  const info = functionInfo(name)
  if (!info) throw new Unsupported(`${e.name} isn’t a function of OSSIE_SQL_2026`)
  const [low, high] = info.arity
  const countsRows = e.star && name === 'COUNT'
  if (e.star && !countsRows) throw new Unsupported(`only COUNT can take a star, not ${name}`)
  if (!e.star && (e.args.length < low || e.args.length > high)) {
    const wanted = low === high ? `${low}` : high === Infinity ? `at least ${low}` : `${low} to ${high}`
    throw new Unsupported(`${name} takes ${wanted} argument${wanted === '1' || wanted === 'at least 1' ? '' : 's'}, not ${e.args.length}`)
  }
  if (e.distinct && name !== 'SUM' && name !== 'COUNT') throw new Unsupported(`only SUM and COUNT can take DISTINCT, not ${name}`)
  if (info.role !== 'aggregate' && (e.filter || e.withinGroup)) {
    throw new Unsupported(`${name} doesn’t add up rows, so it can’t have FILTER or WITHIN GROUP`)
  }
  const isPercentile = name === 'PERCENTILE_CONT' || name === 'PERCENTILE_DISC'
  if (isPercentile !== !!e.withinGroup || (e.withinGroup && e.withinGroup.length !== 1)) {
    throw new Unsupported(isPercentile ? `${name} needs WITHIN GROUP (ORDER BY …) with one item` : `${name} can’t have WITHIN GROUP`)
  }
  if (e.over && info.role === 'scalar') throw new Unsupported(`${name} can’t have OVER`)
  if (!e.over && info.role === 'window') throw new Unsupported(`${name} needs OVER (…)`)

  if (name === 'DATE_PART') return datePart(word(e.args[0], name), go(e.args[1]))
  if (name === 'DATE_TRUNC') {
    const unit = dateUnit(e.args[0], name)
    const sql = `date_trunc(${sqlString(unit.toLowerCase())}, ${go(e.args[1])})`
    return isDate(e.args[1]) && !isTimeUnit(unit) ? `CAST(${sql} AS DATE)` : sql
  }
  if (name === 'DATEADD') {
    const unit = dateUnit(e.args[0], name)
    const sql = `${wrap(e.args[2], go)} + INTERVAL (${go(e.args[1])}) ${unit}`
    // DuckDB turns a date plus an interval into a timestamp. Moving a date by days gives a date.
    return isDate(e.args[2]) && !isTimeUnit(unit) ? `CAST(${sql} AS DATE)` : `(${sql})`
  }
  if (name === 'DATEDIFF') {
    const unit = sqlString(dateUnit(e.args[0], name).toLowerCase())
    // The spec counts how many Mondays are passed. DuckDB counts whole weeks, unless both ends are Mondays.
    const [from, to] = e.args.slice(1).map((arg) => (unit === "'week'" ? `date_trunc('week', ${go(arg)})` : go(arg)))
    return `date_diff(${unit}, ${from}, ${to})`
  }

  const args = e.args.map(go)
  let sql = info.sql ? info.sql(args) : `${name}(${e.star ? '*' : `${e.distinct ? 'DISTINCT ' : ''}${args.join(', ')}`})`
  if (e.withinGroup) sql += ` WITHIN GROUP (ORDER BY ${e.withinGroup.map((s) => sortItem(s, go)).join(', ')})`
  if (e.filter) sql += ` FILTER (WHERE ${go(e.filter)})`
  if (e.over) {
    const { partitionBy, orderBy, frame } = e.over
    const parts = [
      partitionBy.length ? `PARTITION BY ${partitionBy.map(go).join(', ')}` : '',
      orderBy.length ? `ORDER BY ${orderBy.map((s) => sortItem(s, go)).join(', ')}` : '',
      frame ? `${frame.unit} ${frame.to ? `BETWEEN ${bound(frame.from, go)} AND ${bound(frame.to, go)}` : bound(frame.from, go)}` : '',
    ]
    sql += ` OVER (${parts.filter(Boolean).join(' ')})`
  }
  return sql
}

const wrap = (e: Expr, go: (e: Expr) => string) => (binding(e) < ATOM ? `(${go(e)})` : go(e))

/** The spec puts NULLs last going up and first going down. DuckDB doesn't, so it is always written out. */
const sortItem = (s: SortItem, go: (e: Expr) => string) =>
  `${go(s.of)}${s.descending ? ' DESC' : ''} NULLS ${s.nulls ?? (s.descending ? 'FIRST' : 'LAST')}`

const bound = (b: Bound, go: (e: Expr) => string) =>
  b.kind === 'current' ? 'CURRENT ROW' : `${b.kind === 'unbounded' ? 'UNBOUNDED' : go(b.offset!)} ${b.direction}`

/** A date part is written as a word, or as text: DATEDIFF(day, …) and DATE_TRUNC('day', …). */
function word(e: Expr, name: string): string {
  if (e.kind === 'string') return e.value.toUpperCase()
  if (e.kind === 'ref' && e.parts.length === 1) return e.parts[0].name.toUpperCase()
  throw new Unsupported(`${name} needs a date part such as 'month' first`)
}

function dateUnit(e: Expr, name: string): string {
  const unit = word(e, name)
  if (!DATE_UNITS.includes(unit)) throw new Unsupported(`${name} doesn’t know the date part ${unit}`)
  return unit
}

function datePart(part: string, of: string): string {
  if (!Object.hasOwn(DATE_PARTS, part)) throw new Unsupported(`there is no date part called ${part}`)
  return `date_part(${sqlString(DATE_PARTS[part])}, ${of})`
}

/**
 * Is this certainly NULL where every column it reads is NULL? Most expressions are. COALESCE(city, 'unknown')
 * and CASE … ELSE aren't, so they need care where a join found no row (`Aliases.field` in sql.ts).
 */
export function isNullWithoutRow(e: Expr): boolean {
  const go = isNullWithoutRow
  switch (e.kind) {
    case 'ref':
    case 'null':
      return true
    case 'unary':
    case 'cast':
    case 'extract':
    case 'not':
    case 'in':
    case 'between':
      return go(e.of)
    case 'binary':
    case 'compare':
    case 'like':
      return go(e.left) || go(e.right)
    case 'position':
      return go(e.needle) || go(e.hay)
    case 'and':
    case 'or':
      return go(e.left) && go(e.right)
    case 'call': {
      const args = isDatePartWord(e) ? e.args.slice(1) : e.args
      return functionInfo(e.name)?.role === 'scalar' && !ANSWERS_NULL.has(e.name.toUpperCase()) && args.some(go)
    }
    default:
      return false
  }
}

const isTimeUnit = (unit: string) => ['HOUR', 'MINUTE', 'SECOND'].includes(unit)

/** Is this certainly a DATE, with no time of day? */
export function isDate(e: Expr): boolean {
  if (e.kind === 'sql') return !!e.isDate
  if (e.kind === 'typed') return e.type === 'DATE'
  if (e.kind === 'cast') return e.type === 'DATE'
  if (e.kind === 'now') return e.what === 'CURRENT_DATE'
  if (e.kind !== 'call') return false
  const name = e.name.toUpperCase()
  if (name === 'TO_DATE') return true
  if (name === 'DATEADD' || name === 'DATE_TRUNC') {
    const [part, of] = [e.args[0], e.args.at(-1)!]
    return part && isDate(of) && !isTimeUnit(word(part, name))
  }
  return false
}
