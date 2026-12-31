// The syntax tree of an expression in OSSIE_SQL_2026.
import type { Identifier } from './names.ts'

export type Expr =
  | { kind: 'number'; text: string }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  /** DATE '2026-01-31' and friends */
  | { kind: 'typed'; type: string; value: string }
  | { kind: 'ref'; parts: Identifier[] }
  | { kind: 'unary'; op: '+' | '-'; of: Expr }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '||'; left: Expr; right: Expr }
  | { kind: 'compare'; op: '=' | '<>' | '<' | '<=' | '>' | '>='; left: Expr; right: Expr }
  | { kind: 'between'; not: boolean; of: Expr; low: Expr; high: Expr }
  | { kind: 'in'; not: boolean; of: Expr; list: Expr[] }
  | { kind: 'like'; not: boolean; ignoreCase: boolean; left: Expr; right: Expr }
  | { kind: 'isNull'; not: boolean; of: Expr }
  /** a IS [NOT] DISTINCT FROM b */
  | { kind: 'distinctFrom'; not: boolean; left: Expr; right: Expr }
  | { kind: 'not'; of: Expr }
  | { kind: 'and' | 'or'; left: Expr; right: Expr }
  | { kind: 'case'; operand?: Expr; whens: { when: Expr; then: Expr }[]; otherwise?: Expr }
  | { kind: 'cast'; safe: boolean; of: Expr; type: string; args: string[] }
  | { kind: 'extract'; part: string; of: Expr }
  | { kind: 'position'; needle: Expr; hay: Expr }
  | { kind: 'now'; what: 'CURRENT_DATE' | 'CURRENT_TIME' | 'CURRENT_TIMESTAMP' }
  | Call
  /** Text the planner has already turned into SQL. The parser never makes one. */
  | { kind: 'sql'; text: string; isDate?: boolean }

export interface Call {
  kind: 'call'
  /** Upper case, unless the name was quoted. */
  name: string
  star: boolean
  distinct: boolean
  args: Expr[]
  withinGroup?: SortItem[]
  filter?: Expr
  over?: { partitionBy: Expr[]; orderBy: SortItem[]; frame?: Frame }
}

export interface SortItem {
  of: Expr
  descending: boolean
  nulls?: 'FIRST' | 'LAST'
}

export interface Frame {
  unit: 'ROWS' | 'RANGE'
  from: Bound
  to?: Bound
}

export type Bound =
  | { kind: 'unbounded' | 'offset'; direction: 'PRECEDING' | 'FOLLOWING'; offset?: Expr }
  | { kind: 'current' }

/** The expressions directly inside an expression. */
export function children(e: Expr): Expr[] {
  switch (e.kind) {
    case 'number':
    case 'string':
    case 'boolean':
    case 'null':
    case 'typed':
    case 'ref':
    case 'now':
    case 'sql':
      return []
    case 'unary':
    case 'isNull':
    case 'not':
    case 'cast':
    case 'extract':
      return [e.of]
    case 'binary':
    case 'compare':
    case 'like':
    case 'distinctFrom':
    case 'and':
    case 'or':
      return [e.left, e.right]
    case 'between':
      return [e.of, e.low, e.high]
    case 'in':
      return [e.of, ...e.list]
    case 'position':
      return [e.needle, e.hay]
    case 'case':
      return [
        ...(e.operand ? [e.operand] : []),
        ...e.whens.flatMap((w) => [w.when, w.then]),
        ...(e.otherwise ? [e.otherwise] : []),
      ]
    case 'call':
      return [
        ...e.args,
        ...(e.withinGroup ?? []).map((s) => s.of),
        ...(e.filter ? [e.filter] : []),
        ...(e.over
          ? [
              ...e.over.partitionBy,
              ...e.over.orderBy.map((s) => s.of),
              ...[e.over.frame?.from, e.over.frame?.to].flatMap((b) => (b?.kind === 'offset' ? [b.offset!] : [])),
            ]
          : []),
      ]
  }
}

/** Every expression in the tree, outermost first. Stops going down where `visit` returns false. */
export function walk(e: Expr, visit: (e: Expr) => void | false): void {
  if (visit(e) === false) return
  for (const child of children(e)) walk(child, visit)
}

export function find(e: Expr, test: (e: Expr) => boolean): Expr | undefined {
  let found: Expr | undefined
  walk(e, (node) => {
    if (found) return false
    if (test(node)) found = node
  })
  return found
}

/** DATEADD(day, …) has a word first that looks like a reference and isn't one. */
export const isDatePartWord = (e: Call): boolean =>
  ['DATEADD', 'DATEDIFF', 'DATE_TRUNC', 'DATE_PART'].includes(e.name.toUpperCase()) && e.args[0]?.kind === 'ref'

/**
 * A copy of the tree with some expressions swapped for others. `swap` returns the
 * replacement, which isn't looked into again, or undefined to keep going down.
 */
export function substitute(e: Expr, swap: (e: Expr) => Expr | undefined): Expr {
  const go = (child: Expr) => substitute(child, swap)
  const sort = (items: SortItem[]) => items.map((s) => ({ ...s, of: go(s.of) }))
  const bound = (b: Bound): Bound => (b.kind === 'offset' ? { ...b, offset: go(b.offset!) } : b)
  const swapped = swap(e)
  if (swapped) return swapped
  switch (e.kind) {
    case 'unary':
    case 'isNull':
    case 'not':
    case 'cast':
    case 'extract':
      return { ...e, of: go(e.of) }
    case 'binary':
    case 'compare':
    case 'like':
    case 'distinctFrom':
    case 'and':
    case 'or':
      return { ...e, left: go(e.left), right: go(e.right) } as Expr
    case 'between':
      return { ...e, of: go(e.of), low: go(e.low), high: go(e.high) }
    case 'in':
      return { ...e, of: go(e.of), list: e.list.map(go) }
    case 'position':
      return { ...e, needle: go(e.needle), hay: go(e.hay) }
    case 'case':
      return {
        ...e,
        operand: e.operand && go(e.operand),
        whens: e.whens.map((w) => ({ when: go(w.when), then: go(w.then) })),
        otherwise: e.otherwise && go(e.otherwise),
      }
    case 'call':
      return {
        ...e,
        args: isDatePartWord(e) ? [e.args[0], ...e.args.slice(1).map(go)] : e.args.map(go),
        withinGroup: e.withinGroup && sort(e.withinGroup),
        filter: e.filter && go(e.filter),
        over: e.over && {
          partitionBy: e.over.partitionBy.map(go),
          orderBy: sort(e.over.orderBy),
          frame: e.over.frame && { ...e.over.frame, from: bound(e.over.frame.from), to: e.over.frame.to && bound(e.over.frame.to) },
        },
      }
    default:
      return e
  }
}
