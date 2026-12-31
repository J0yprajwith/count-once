// A second, much slower way to answer the same questions, for checking the first.
//
// It follows the text of the spec with loops over plain arrays: no SQL, no planner, and no
// code shared with src/core. The random models it makes are deliberately messy, with rows
// that match nothing, NULL keys, keys of two fields, keys that are text on one side and a number
// on the other, and keys that aren't unique although the model says so.

export type Cell = string | number | null
export type Row = Record<string, Cell>

interface Total {
  sql: string
  of: (rows: Row[]) => Cell
}

export interface World {
  yaml: string
  setup: string
  tables: Table[]
  links: Link[]
  combined: Combined[]
}

interface Table {
  name: string
  rows: Row[]
  metrics: (Total & { name: string })[]
}

/** Each row of `from` should match at most one of `to` (a step of section 4). */
interface Link {
  from: number
  to: number
  /** The fields that must be equal, as [from, to]. */
  keys: [string, string][]
}

interface Combined {
  name: string
  sql: string
  homes: number[]
  of: (parts: Row[][]) => Cell
}

export type Random = () => number

/** A small seeded generator, so a failing case can be run again. */
export function random(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = <T>(r: Random, items: readonly T[]): T => items[Math.floor(r() * items.length)]
const upTo = (r: Random, n: number) => Math.floor(r() * (n + 1))
const present = (rows: Row[], field: string) => rows.map((row) => row[field]).filter((v) => v !== null)
const sum = (rows: Row[]) => {
  const values = present(rows, 'v') as number[]
  return values.length ? values.reduce((a, b) => a + b, 0) : null
}

const TOTALS: Total[] = [
  { sql: 'SUM(v)', of: sum },
  { sql: 'COUNT(*)', of: (rows) => rows.length },
  { sql: 'COUNT(v)', of: (rows) => present(rows, 'v').length },
  { sql: 'COUNT(DISTINCT g)', of: (rows) => new Set(present(rows, 'g')).size },
  { sql: 'SUM(DISTINCT v)', of: (rows) => (present(rows, 'v').length ? [...new Set(present(rows, 'v') as number[])].reduce((a, b) => a + b, 0) : null) },
  { sql: 'MIN(v)', of: (rows) => (present(rows, 'v').length ? Math.min(...(present(rows, 'v') as number[])) : null) },
  { sql: 'MAX(source.v)', of: (rows) => (present(rows, 'v').length ? Math.max(...(present(rows, 'v') as number[])) : null) },
  { sql: 'AVG(v)', of: (rows) => (present(rows, 'v').length ? (sum(rows) as number) / present(rows, 'v').length : null) },
  { sql: 'COALESCE(SUM(v), 0)', of: (rows) => sum(rows) ?? 0 },
  { sql: 'NULLIF(COUNT(*), 1)', of: (rows) => (rows.length === 1 ? null : rows.length) },
  { sql: "SUM(v) FILTER (WHERE g = 'a')", of: (rows) => sum(rows.filter((row) => row.g === 'a')) },
  { sql: "COUNT(*) FILTER (WHERE g = 'a')", of: (rows) => rows.filter((row) => row.g === 'a').length },
  { sql: "COUNT(*) FILTER (WHERE u = 'none')", of: (rows) => rows.filter((row) => row.u === 'none').length },
  { sql: 'SUM(v * 2 - 1)', of: (rows) => (present(rows, 'v').length ? (present(rows, 'v') as number[]).reduce((a, v) => a + v * 2 - 1, 0) : null) },
]

export function makeWorld(r: Random): World {
  const size = 2 + upTo(r, 3)
  const tables: Table[] = Array.from({ length: size }, (_, i) => ({ name: `t${i}`, rows: [], metrics: [] }))
  const links: Link[] = []
  const relationships: string[] = []

  const relate = (from: number, to: number, keys: [string, string][]) => {
    const [fromKeys, toKeys] = [keys.map(([a]) => a).join(', '), keys.map(([, b]) => b).join(', ')]
    links.push({ from, to, keys })
    const style = r()
    const name = `r${relationships.length}`
    // The same step can be declared from either end.
    if (style < 0.6) relationships.push(`  - {name: ${name}, from: t${from}, to: t${to}, from_columns: [${fromKeys}], to_columns: [${toKeys}]}`)
    else if (style < 0.85) relationships.push(`  - {name: ${name}, from: t${to}, to: t${from}, from_columns: [${toKeys}], to_columns: [${fromKeys}], cardinality: OneToMany}`)
    else {
      relationships.push(`  - {name: ${name}, from: t${from}, to: t${to}, from_columns: [${fromKeys}], to_columns: [${toKeys}], cardinality: OneToOne}`)
      links.push({ from: to, to: from, keys: keys.map(([a, b]) => [b, a]) })
    }
  }
  for (let from = 1; from < size; from++) {
    for (let to = 0; to < from; to++) {
      if (r() < 0.45) continue
      const key = `to_t${to}`
      relate(from, to, pick<[string, string][]>(r, [[[key, 'id']], [[key, 'id']], [[key, 'code']], [[key, 'label']], [[key, 'label']], [['u', 'u']], [['code', 'code'], [key, 'id']]]))
      // Two relationships between the same tables are two paths, so neither may be guessed.
      if (r() < 0.06) relate(from, to, [['code', 'id']])
    }
  }
  // A table related to itself, such as employees and their managers, adds no path.
  if (r() < 0.2) relationships.push(`  - {name: self, from: t0, to: t0, from_columns: [code], to_columns: [id]}`)

  for (const table of tables) {
    const messy = r() < 0.4
    const count = upTo(r, 7)
    for (let n = 0; n < count; n++) {
      const row: Row = {
        id: messy ? upTo(r, 3) : n,
        code: r() < 0.15 ? null : upTo(r, 4),
        g: r() < 0.2 ? null : pick(r, ['a', 'b', 'c']),
        v: r() < 0.2 ? null : upTo(r, 9) - 3,
      }
      for (let to = 0; to < size; to++) row[`to_t${to}`] = r() < 0.15 ? null : upTo(r, 6)
      // Never the same text twice, but 1 and 01 are the same number.
      row.label = r() < 0.1 ? null : `${n % 2 ? '0' : ''}${n >> 1}`
      // A field of the model, COALESCE(g, 'none'). It is never NULL, except where there is no row.
      row.u = row.g ?? 'none'
      table.rows.push(row)
    }
    for (let n = 0; n < 1 + upTo(r, 2); n++) table.metrics.push({ name: `m${n}`, ...pick(r, TOTALS) })
  }

  const combined: Combined[] = []
  for (let n = 0; n < 2; n++) {
    const [a, b] = [upTo(r, size - 1), upTo(r, size - 1)]
    const inner = pick(r, tables[a].metrics)
    combined.push(
      pick(r, [
        {
          name: `c${n}`,
          sql: `SUM(t${a}.v) + COUNT(DISTINCT t${b}.id)`,
          homes: [a, b],
          of: ([x, y]: Row[][]) => (sum(x) === null ? null : (sum(x) as number) + new Set(present(y, 'id')).size),
        },
        {
          name: `c${n}`,
          sql: `COALESCE(AGG(t${a}.${inner.name}), -1) * COUNT(t${b}.v)`,
          homes: [a, b],
          of: ([x, y]: Row[][]) => ((inner.of(x) ?? -1) as number) * present(y, 'v').length,
        },
      ]),
    )
  }

  const columns = ['id', 'code', 'label', 'g', 'v', ...tables.map((_, i) => `to_t${i}`)]
  const isText = (column: string) => column === 'g' || column === 'label'
  const literal = (v: Cell) => (v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : String(v))
  const setup = tables
    .map(({ name, rows }) => {
      const create = `CREATE TABLE ${name} (${columns.map((c) => `${c} ${isText(c) ? 'VARCHAR' : 'INTEGER'}`).join(', ')});`
      return rows.length ? `${create}\nINSERT INTO ${name} VALUES ${rows.map((row) => `(${columns.map((c) => literal(row[c])).join(', ')})`).join(', ')};` : create
    })
    .join('\n')
  const yaml = [
    'version: 0.3.0.dev0',
    'name: world',
    'datasets:',
    ...tables.flatMap(({ name, metrics }) => [
      `  - name: ${name}`,
      `    source: ${name}`,
      ...(r() < 0.5 ? ['    primary_key: [id]'] : []),
      '    fields:',
      ...columns.map((c) => `      - {name: ${c}, datatype: ${isText(c) ? 'String' : 'Integer'}, expression: {sql: ${c}}}`),
      `      - {name: u, datatype: String, expression: {sql: "COALESCE(g, 'none')"}}`,
      '    metrics:',
      ...metrics.map((m) => `      - {name: ${m.name}, expression: {sql: "${m.sql}"}}`),
    ]),
    ...(relationships.length ? ['relationships:', ...relationships] : []),
    'metrics:',
    ...combined.map((c) => `  - {name: ${c.name}, expression: {sql: "${c.sql}"}}`),
  ].join('\n')
  return { yaml, setup, tables, links, combined }
}

export interface Asked {
  query: { dimensions: string[]; metrics: string[]; filters: string[] }
  dimensions: { table: number; field: string }[]
  metrics: { homes: number[]; of: (parts: Row[][]) => Cell }[]
  filter?: { table?: number; keep: (row: Row | undefined) => boolean }
}

export function makeQuestion(r: Random, { tables, combined }: World): Asked {
  const any = () => upTo(r, tables.length - 1)
  const dimensions = Array.from({ length: upTo(r, 2) }, () => ({ table: any(), field: pick(r, ['g', 'code', 'id', 'u']) }))
  const names: string[] = []
  const metrics = Array.from({ length: dimensions.length ? upTo(r, 3) : 1 + upTo(r, 2) }, () => {
    if (r() < 0.3) {
      const c = pick(r, combined)
      names.push(c.name)
      return { homes: c.homes, of: c.of }
    }
    const table = any()
    const m = pick(r, tables[table].metrics)
    names.push(`t${table}.${m.name}`)
    return { homes: [table], of: ([rows]: Row[][]) => m.of(rows) }
  })
  let filter: Asked['filter']
  let filterSql: string | undefined
  if (r() < 0.45) {
    const table = any()
    const kind = pick(r, [
      { sql: `t${table}.v > 0`, keep: (row?: Row) => row != null && row.v !== null && (row.v as number) > 0 },
      { sql: `t${table}.g <> 'a'`, keep: (row?: Row) => row != null && row.g !== null && row.g !== 'a' },
      { sql: `t${table}.g IS DISTINCT FROM 'a'`, keep: (row?: Row) => (row?.g ?? null) !== 'a' },
      { sql: `t${table}.g IS NULL OR t${table}.v <= 2`, keep: (row?: Row) => (row?.g ?? null) === null || (row!.v !== null && (row!.v as number) <= 2) },
      { sql: `t${table}.u = 'none'`, keep: (row?: Row) => row?.u === 'none' },
      { sql: `t${table}.u <> 'a'`, keep: (row?: Row) => row != null && row.u !== 'a' },
      { sql: `NOT t${table}.v BETWEEN 0 AND 3`, keep: (row?: Row) => row != null && row.v !== null && !((row.v as number) >= 0 && (row.v as number) <= 3) },
    ])
    filter = { table, keep: kind.keep }
    filterSql = kind.sql
    if (r() < 0.1) [filter, filterSql] = [{ keep: () => false }, '1 = 0']
  }
  return {
    query: { dimensions: dimensions.map((d) => `t${d.table}.${d.field}`), metrics: names, filters: filterSql ? [filterSql] : [] },
    dimensions,
    metrics,
    filter,
  }
}

/** A = b in SQL. Text and a number are compared as numbers. */
function equal(a: Cell, b: Cell): boolean {
  if (a === null || b === null) return false
  return typeof a === typeof b ? a === b : Number(a) === Number(b)
}

/** Every way to get from one table to another without visiting a table twice. */
function routes(links: Link[], from: number, to: number, seen: number[] = []): Link[][] {
  if (from === to) return [[]]
  return links
    .filter((link) => link.from === from && !seen.includes(link.to) && link.to !== from)
    .flatMap((link) => routes(links, link.to, to, [...seen, from]).map((rest) => [link, ...rest]))
}

/** The spec's answer: rows of cells, or the code of the error it asks for. */
export function solve({ tables, links }: World, { dimensions, metrics, filter }: Asked): Cell[][] | string {
  const reaches = (from: number, to: number) => routes(links, from, to).length > 0
  const metricReaches = (m: Asked['metrics'][number], to: number) => m.homes.every((home) => reaches(home, to))

  let homes = [...new Set(metrics.flatMap((m) => m.homes))]
  if (metrics.length) {
    if (dimensions.some((d) => !metrics.some((m) => metricReaches(m, d.table)))) return 'E_NO_PATH'
    if (dimensions.some((d) => !metrics.every((m) => metricReaches(m, d.table)))) return 'E_PARTIAL_DIMENSION_REACHABILITY'
  } else {
    homes = [...new Set(dimensions.map((d) => d.table))].filter((start) => dimensions.every((d) => reaches(start, d.table)))
    if (homes.length === 0) return 'E_NO_ANCHOR'
  }
  if (filter?.table !== undefined) {
    const blocked = metrics.length ? !metrics.every((m) => metricReaches(m, filter.table!)) : homes.length === 1 && !reaches(homes[0], filter.table)
    if (blocked) return 'E_UNSUPPORTED_FILTER_PATH'
  }
  const wanted = [...dimensions.map((d) => d.table), ...(filter?.table !== undefined ? [filter.table] : [])]
  if (homes.some((home) => wanted.some((to) => routes(links, home, to).length > 1))) return 'E_AMBIGUOUS_PATH'
  if (metrics.length === 0 && homes.length > 1) return 'E_AMBIGUOUS_PATH'

  // For each home: which of its rows are in each group. A Set, so a row is in a group once.
  const branches = new Map<number, Map<string, { key: Cell[]; rows: Set<Row> }>>()
  for (const home of homes) {
    const groups = new Map<string, { key: Cell[]; rows: Set<Row> }>()
    if (dimensions.length === 0) groups.set('[]', { key: [], rows: new Set() })
    const tree = [...new Set(wanted.flatMap((to) => routes(links, home, to)[0]))]
    for (const homeRow of tables[home].rows) {
      let joined: (Row | undefined)[][] = [Object.assign([], { [home]: homeRow })]
      for (const link of tree) {
        joined = joined.flatMap((at) => {
          const from = at[link.from]
          const matches = tables[link.to].rows.filter((row) => link.keys.every(([a, b]) => equal(from?.[a] ?? null, row[b])))
          return (matches.length ? matches : [undefined]).map((match) => Object.assign([...at], { [link.to]: match }))
        })
      }
      for (const at of joined) {
        if (filter && !filter.keep(filter.table === undefined ? undefined : at[filter.table])) continue
        const key = dimensions.map((d) => at[d.table]?.[d.field] ?? null)
        const id = JSON.stringify(key)
        if (!groups.has(id)) groups.set(id, { key, rows: new Set() })
        groups.get(id)!.rows.add(homeRow)
      }
    }
    branches.set(home, groups)
  }
  const keys = new Map([...branches.values()].flatMap((groups) => [...groups].map(([id, { key }]) => [id, key] as const)))
  return [...keys].map(([id, key]) => [...key, ...metrics.map((m) => m.of(m.homes.map((home) => [...(branches.get(home)!.get(id)?.rows ?? [])])))])
}
