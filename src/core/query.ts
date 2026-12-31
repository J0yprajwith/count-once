// A question: metrics to add up, dimensions to split them by, and at most one filter.
// This is the JSON form of section 3.7 of the Wide Table Query Interface.
import type { Expr } from './ast.ts'
import { Refusal } from './errors.ts'
import { functionInfo, isMetricCall } from './functions.ts'
import { find } from './ast.ts'
import { splitReference, type Identifier } from './names.ts'
import { parseExpression, SyntaxProblem } from './parser.ts'

/** What a person or a program sends: checked by `readQuery`, so it is not trusted before that. */
export interface QueryInput {
  dimensions?: (string | { field: string; alias?: string })[]
  metrics?: (string | { metric: string; alias?: string })[]
  filters?: string[]
}

export interface Entry {
  text: string
  parts: Identifier[]
  alias?: Identifier
}

export interface Query {
  dimensions: Entry[]
  metrics: Entry[]
  filters: { text: string; expr: Expr }[]
}

const invalid = (detail: string, remedy?: string) => new Refusal('E_INVALID_QUERY', detail, remedy)
const show = (value: unknown) => JSON.stringify(value) ?? String(value)

/** Reads a query from JSON text. `JSON.parse` would silently keep the last of two equal keys. */
export function readQueryText(text: string): Query {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (problem) {
    throw invalid(`The query isn’t valid JSON: ${(problem as Error).message}`)
  }
  const repeated = repeatedKey(text)
  if (repeated !== undefined) throw invalid(`The query has "${repeated}" twice.`)
  return readQuery(value)
}

export function readQuery(value: unknown): Query {
  if (!isObject(value)) throw invalid('A query is an object with metrics, dimensions and filters.')
  for (const key of Object.keys(value)) {
    if (['dimensions', 'metrics', 'filters'].includes(key)) continue
    const extra = { limit: 'Leave it out and cut the answer afterwards.', order_by: 'Leave it out and sort the answer afterwards.' }[key]
    throw invalid(`A query can’t have "${key}".`, extra)
  }
  const dimensions = entries(value, 'dimensions', 'field')
  const metrics = entries(value, 'metrics', 'metric')
  const filters = array(value, 'filters').map(filter)
  return { dimensions, metrics, filters }
}

function array(value: Record<string, unknown>, key: string): unknown[] {
  if (!Object.hasOwn(value, key)) return []
  const list = value[key]
  if (!Array.isArray(list)) throw invalid(`"${key}" must be a list.`)
  return list
}

function entries(value: Record<string, unknown>, part: 'dimensions' | 'metrics', key: 'field' | 'metric'): Entry[] {
  return array(value, part).map((item) => {
    let alias: Identifier | undefined
    let text = item
    if (isObject(item)) {
      const extra = Object.keys(item).find((k) => k !== key && k !== 'alias')
      if (extra !== undefined) throw invalid(`An item in ${part} can’t have "${extra}".`)
      if (!Object.hasOwn(item, key)) throw invalid(`An item in ${part} needs "${key}".`)
      text = item[key]
      if (Object.hasOwn(item, 'alias')) {
        const parts = typeof item.alias === 'string' ? splitReference(item.alias) : null
        if (parts?.length !== 1) throw invalid(`The alias ${show(item.alias)} isn’t a name.`, 'Put a name with spaces in double quotes.')
        alias = parts[0]
      }
    }
    const parts = typeof text === 'string' ? splitReference(text) : null
    if (!parts) throw invalid(`${show(text)} in ${part} isn’t a name such as orders.total.`)
    return { text: text as string, parts, alias }
  })
}

function filter(text: unknown): { text: string; expr: Expr } {
  if (typeof text !== 'string') throw invalid(`The filter ${show(text)} must be text.`)
  let expr: Expr
  try {
    expr = parseExpression(text)
  } catch (problem) {
    if (!(problem instanceof SyntaxProblem)) throw problem
    throw invalid(`The filter doesn’t parse: ${problem.message}, at character ${problem.at + 1} of ${text}`)
  }
  if (isCondition(expr) === false) {
    throw invalid(`The filter isn’t a yes-or-no question: ${text}`, 'Compare it with something, as in orders.amount > 100.')
  }
  if (find(expr, (e) => e.kind === 'call' && isMetricCall(e.name))) throw invalid(`The filter calls METRIC, which is reserved: ${text}`)
  return { text, expr }
}

/**
 * Is this a yes-or-no value? True, false, or the references it depends on: a bare field is
 * a condition only if the model says it is a Boolean, which the planner checks.
 */
export function isCondition(e: Expr): boolean | Extract<Expr, { kind: 'ref' }>[] {
  switch (e.kind) {
    case 'compare':
    case 'between':
    case 'in':
    case 'like':
    case 'isNull':
    case 'distinctFrom':
    case 'boolean':
    case 'null':
      return true
    case 'ref':
      return [e]
    case 'not':
      return isCondition(e.of)
    case 'and':
    case 'or':
      return all([e.left, e.right])
    case 'cast':
      return e.type === 'BOOLEAN'
    case 'case':
      return all([...(e.operand ? [] : e.whens.map((w) => w.when)), ...e.whens.map((w) => w.then), ...(e.otherwise ? [e.otherwise] : [])])
    case 'call': {
      const name = e.name.toUpperCase()
      if (['COALESCE', 'IFNULL', 'NVL'].includes(name)) return all(e.args)
      if (name === 'IF' || name === 'IFF') return all(e.args)
      if (name === 'NVL2') return all(e.args.slice(1))
      if (name === 'NULLIF') return all(e.args.slice(0, 1))
      const info = functionInfo(name)
      // A window function is let through so that the spec's own error for it can be raised.
      if (e.over || info?.role === 'window') return true
      // An unknown function might be a condition. The planner refuses it by name.
      return info ? !!info.boolean : true
    }
    default:
      return false
  }
}

function all(list: Expr[]): boolean | Extract<Expr, { kind: 'ref' }>[] {
  const answers = list.map(isCondition)
  if (answers.includes(false)) return false
  const open = answers.flatMap((a) => (Array.isArray(a) ? a : []))
  return open.length ? open : true
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Finds a key that an object in valid JSON text has twice. */
function repeatedKey(text: string): string | undefined {
  const open: (Set<string> | null)[] = []
  const token = /"(?:[^"\\]|\\.)*"|[{}[\]]/g
  for (let match; (match = token.exec(text)); ) {
    const [found] = match
    if (found === '{') open.push(new Set())
    else if (found === '[') open.push(null)
    else if (found === '}' || found === ']') open.pop()
    else if (/^\s*:/.test(text.slice(token.lastIndex))) {
      const key = JSON.parse(found) as string
      const keys = open.at(-1)
      if (keys?.has(key)) return key
      keys?.add(key)
    }
  }
  return undefined
}
