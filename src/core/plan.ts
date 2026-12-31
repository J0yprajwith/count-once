// Turns a question into a plan, or refuses it.
//
// The idea (sections 5.2 to 5.5 of the spec): each total belongs to one dataset, its home.
// Totals with the same home are worked out together, starting from the home and joining only
// towards datasets that match at most one row, so no home row is repeated. The branches are
// put side by side afterwards, when each is already one row per group.
import { find, substitute, walk, type Call, type Expr } from './ast.ts'
import { Refusal, type RefusalCode } from './errors.ts'
import { functionInfo, isAgg } from './functions.ts'
import { Graph, type Step } from './graph.ts'
import { isAggregate, isWindow, looseReference, references, type Dataset, type Field, type Metric, type Model } from './model.ts'
import { closest, keyOf, written, type Identifier } from './names.ts'
import { toSql, Unsupported } from './print.ts'
import { isCondition, type Entry, type Query } from './query.ts'

/** One total over the rows of one dataset. */
export interface Component {
  home: Dataset
  /** The name of its column in a branch. */
  name: string
  /** The total as the model writes it, for showing to a person. */
  text: string
  expr: Expr
  /**
   * What the names in `expr` mean. In a dataset's own metric, `amount` is a field and
   * `source.amount` a column. In a model metric, `orders.amount` is a field.
   */
  scope: 'dataset' | 'model'
}

/** The field a reference in a component names, or the column of the source it goes straight to. */
export function target({ home, scope }: Component, ref: Extract<Expr, { kind: 'ref' }>): Field | { column: string } {
  const last = ref.parts.at(-1)!
  if (scope === 'dataset' && ref.parts.length === 2) return { column: last.name }
  return home.fields.get(last.key)!
}

export interface Dimension {
  field: Field
  entry: Entry
}

export interface Measure {
  metric: Metric
  entry: Entry
  components: Component[]
  /** Puts the components together: `value(c)` says how to write each one. */
  combine: (value: (component: Component) => Expr) => Expr
}

export interface Filter {
  text: string
  expr: Expr
  /** A filter such as FALSE reads no dataset. */
  dataset?: Dataset
}

/** A question whose names are all known. It may still have no answer. */
export interface Question {
  model: Model
  graph: Graph
  dimensions: Dimension[]
  measures: Measure[]
  filter?: Filter
}

export interface Branch {
  home: Dataset
  steps: Step[]
  components: Component[]
}

export interface Plan extends Question {
  branches: Branch[]
}

const nameOf = (parts: Identifier[]) => parts.map((p) => p.name).join('.')
export const fieldName = (field: Field): string => `${field.dataset.name}.${field.name}`
export const metricName = (metric: Metric): string => (metric.dataset ? `${metric.dataset.name}.${metric.name}` : metric.name)
const list = (names: Iterable<string>) => new Intl.ListFormat('en').format([...new Set(names)])

export const makePlan = (query: Query, model: Model): Plan => planQuestion(resolve(query, model))

// Rows 1 to 12 of section 8: is the question itself all right?

export function resolve(query: Query, model: Model): Question {
  const filters = query.filters.map((filter) => {
    const open = isCondition(filter.expr)
    for (const ref of Array.isArray(open) ? open : []) {
      const target = lookup(ref.parts, model)
      if (target?.type !== 'field' || target.datatype === 'Boolean') continue
      if (target.datatype) {
        throw new Refusal('E_INVALID_QUERY', `The filter isn’t a yes-or-no question: ${filter.text}`, `${fieldName(target)} is ${article(target.datatype)}. Compare it with something.`)
      }
    }
    return filter
  })
  if (filters.length > 1) {
    throw new Refusal('E_DEFERRED_MULTIPLE_FILTERS', `This question has ${filters.length} filters.`, 'If they look at the same dataset, join them with AND in one filter.')
  }
  if (query.dimensions.length + query.metrics.length === 0) {
    throw new Refusal('E_EMPTY_AGGREGATION_QUERY', 'The question has no metrics and no dimensions.', 'Pick at least one thing to add up or split by.')
  }

  const dimensions = query.dimensions.map((entry) => ({ entry, target: lookup(entry.parts, model) ?? notFound(entry.parts, model) }))
  const metrics = query.metrics.map((entry) => ({ entry, target: lookup(entry.parts, model) ?? notFound(entry.parts, model) }))
  const filter = filters.at(0)
  const read = filter ? references(filter.expr).map((ref) => lookup(ref.parts, model) ?? notFound(ref.parts, model)) : []

  for (const { target } of dimensions) {
    if (target.type === 'metric') throw new Refusal('E_METRIC_IN_DIMENSIONS', `${metricName(target)} is a metric, so it can’t be a dimension.`, 'Move it to metrics.')
  }
  for (const { target } of metrics) {
    if (target.type === 'field') {
      const total = [...target.dataset.metrics.values()].find((m) => m.expr && references(m.expr).some((r) => r.parts.at(-1)!.key === target.key))
      throw new Refusal('E_FIELD_IN_METRICS', `${fieldName(target)} is a field, not a metric.`, total ? `Did you mean ${metricName(total)}?` : 'Add a metric to the model that says how to add it up, such as SUM.')
    }
  }
  if (filter) {
    const total = find(filter.expr, (e) => isAggregate(e) || (e.kind === 'call' && isAgg(e.name)))
    const metric = read.find((target) => target.type === 'metric')
    if (total || metric) {
      const what = metric ? `the metric ${metricName(metric as Metric)}` : `the total ${(total as Call).name}`
      throw new Refusal('E_AGGREGATE_IN_WHERE', `The filter uses ${what}: ${filter.text}`, 'Filter on a field, then look for the totals you want in the answer.')
    }
    if (find(filter.expr, isWindow)) throw new Refusal('E_WINDOW_IN_WHERE', `The filter uses a window function: ${filter.text}`)
    const datasets = new Set(read.map((target) => target.dataset!.name))
    if (datasets.size > 1) {
      throw new Refusal('E_CROSS_DATASET_FILTER', `The filter looks at ${list(datasets)}: ${filter.text}`, 'Keep the part that looks at one of them.')
    }
  }

  const modelMetrics = metrics.map((m) => m.target as Metric).filter((m) => !m.dataset && m.expr)
  for (const metric of modelMetrics) {
    const loose = looseReference(metric.expr!)
    if (loose) throw new Refusal('E_UNAGGREGATED_FINER_GRAIN_REFERENCE', `${metric.name} uses ${loose} outside a total.`, 'Put it inside a total such as SUM or MAX.')
  }
  for (const metric of modelMetrics) {
    if (find(metric.expr!, isWindow)) throw new Refusal('E_DEFERRED_WINDOWED_METRIC', `${metric.name} uses a window function.`)
  }
  for (const metric of modelMetrics) {
    walk(metric.expr!, (e) => {
      if (isAggregate(e)) homeOf(e as Call, metric, model)
    })
  }

  const names = new Map<string, Component>()
  return {
    model,
    graph: new Graph(model),
    dimensions: dimensions.map(({ entry, target }) => ({ entry, field: target as Field })),
    measures: metrics.map(({ entry, target }) => measure(entry, target as Metric, model, names)),
    filter: filter && { ...filter, dataset: read[0]?.dataset },
  }
}

const article = (datatype: string) => (datatype === 'Opaque' ? 'not a yes-or-no value' : `${/^[AEIO]/.test(datatype) ? 'an' : 'a'} ${datatype}`)

export function lookup(parts: Identifier[], model: Model): Field | Metric | undefined {
  if (parts.length === 1) return model.metrics.get(parts[0].key)
  if (parts.length !== 2) return undefined
  const dataset = model.datasets.get(parts[0].key)
  return dataset?.fields.get(parts[1].key) ?? dataset?.metrics.get(parts[1].key)
}

function notFound(parts: Identifier[], model: Model): never {
  const datasets = [...model.datasets.values()]
  const members = (dataset: Dataset) => [...dataset.fields.values(), ...dataset.metrics.values()]
  const asked = parts.map((p) => (p.key === p.name.toUpperCase() ? p.name : `"${p.name}"`)).join('.')
  const spelled = (m: Field | Metric) => (m.dataset ? `${written(m.dataset.name)}.${written(m.name)}` : written(m.name))
  const refuse = (remedy?: string) => new Refusal('E_NAME_NOT_FOUND', `There is no ${asked} in ${model.name}.`, remedy)

  // The same name in quotes, which make capitals count: "region" isn't region.
  const loosely = lookup(parts.map((p) => ({ ...p, key: keyOf(p.name) })), model)
  if (loosely) throw refuse(`A name in quotes has to match exactly. Write ${spelled(loosely)}.`)
  // "region" on its own: say which dataset has it.
  const owned = parts.length === 1 ? datasets.flatMap(members).find((m) => m.key === parts[0].key) : undefined
  const dataset = model.datasets.get(parts[0].key)
  const candidates = parts.length === 1 ? [...model.metrics.values()] : (dataset ? [dataset] : datasets).flatMap(members)
  const near = owned ? spelled(owned) : closest(asked, candidates.map(spelled))
  throw refuse(near && `Did you mean ${near}?`)
}

/** The one dataset whose rows a total in a model metric adds up. */
function homeOf(call: Call, metric: Metric, model: Model): Dataset {
  const datasetsIn = (list: Expr[]) => new Set(list.flatMap(references).map((ref) => model.datasets.get(ref.parts[0].key)!))
  const counted = datasetsIn([...call.args, ...(call.withinGroup ?? []).map((s) => s.of)])
  const refuse = (detail: string, remedy?: string) => new Refusal('E_AMBIGUOUS_MEASURE_GRAIN', `In ${metric.name}, ${detail}`, remedy)
  if (counted.size === 0) {
    throw refuse(`${call.name} doesn’t say which dataset’s rows to count.`, 'Count a field of the dataset you mean, or move the metric into that dataset.')
  }
  if (counted.size > 1) throw refuse(`${call.name} mixes fields of ${list([...counted].map((d) => d.name))}.`, 'Give each dataset its own total.')
  const [home] = counted
  for (const dataset of call.filter ? datasetsIn([call.filter]) : []) {
    if (dataset !== home) throw refuse(`${call.name} counts rows of ${home.name} but its FILTER looks at ${dataset.name}.`)
  }
  return home
}

function measure(entry: Entry, metric: Metric, model: Model, known: Map<string, Component>): Measure {
  /** Asking twice for the same total only works it out once. */
  const component = (home: Dataset, scope: Component['scope'], name: string, text: string, expr: Expr): Component => {
    const id = [home.key, scope, text].join('\n')
    let found = known.get(id)
    if (!found) known.set(id, (found = { home, name, text, expr, scope }))
    return found
  }
  const whole = (m: Metric): Component => component(m.dataset!, 'dataset', m.name, m.text ?? '', m.expr ?? { kind: 'null' })
  if (metric.dataset) {
    const c = whole(metric)
    return { metric, entry, components: [c], combine: (value) => value(c) }
  }

  const parts = new Map<Expr, Component>()
  walk(metric.expr ?? { kind: 'null' }, (e) => {
    if (e.kind !== 'call') return
    if (isAgg(e.name)) {
      const [ref] = e.args as Extract<Expr, { kind: 'ref' }>[]
      parts.set(e, whole(lookup(ref.parts, model) as Metric))
      return false
    }
    if (isAggregate(e)) {
      const home = homeOf(e, metric, model)
      const field = references(e).at(0)?.parts.at(-1)?.name
      parts.set(e, component(home, 'model', `${e.name.toLowerCase()}_${field}`, describeTotal(e), e))
      return false
    }
  })
  return {
    metric,
    entry,
    components: [...new Set(parts.values())],
    combine: (value) => substitute(metric.expr ?? { kind: 'null' }, (e) => (parts.has(e) ? value(parts.get(e)!) : undefined)),
  }
}

/** A total as text, with fields written the way the model spells them. */
function describeTotal(e: Call): string {
  const text = (ref: Extract<Expr, { kind: 'ref' }>) => ref.parts.map((p) => written(p.name)).join('.')
  try {
    return toSql(substitute(e, (inner) => (inner.kind === 'ref' ? { kind: 'sql', text: text(inner) } : undefined)))
  } catch (problem) {
    if (problem instanceof Unsupported) return `${e.name}(…)`
    throw problem
  }
}

// Rows 13 to 18: can the datasets be joined without repeating rows?

export function planQuestion(question: Question): Plan {
  const { graph, dimensions, measures, filter } = question
  const refuse = (code: RefusalCode, detail: string, remedy?: string) => new Refusal(code, detail, remedy)
  const homes = [...new Set(measures.flatMap((m) => (m.metric.dataset ? [m.metric.dataset] : m.components.map((c) => c.home))))]
  const reach = new Map(homes.map((home) => [home, graph.reachable(home)]))
  /** The home that stops a metric from being joined to a dataset, if there is one. */
  const blocked = (m: Measure, dataset: Dataset) => m.components.find((c) => !reach.get(c.home)!.has(dataset))?.home

  let starts = homes
  if (measures.length > 0) {
    for (const wanted of [true, false]) {
      for (const { field } of dimensions) {
        const stuck = measures.filter((m) => blocked(m, field.dataset))
        if (stuck.length === 0 || (stuck.length === measures.length) !== wanted) continue
        const name = metricName(stuck[0].metric)
        const home = blocked(stuck[0], field.dataset)!
        const why = whyNot(graph, home, field)
        if (wanted) throw refuse('E_NO_PATH', `${name} can’t be split by ${fieldName(field)}. ${why}`, alternatives(question, field))
        const fine = measures.filter((m) => !stuck.includes(m)).map((m) => metricName(m.metric))
        throw refuse('E_PARTIAL_DIMENSION_REACHABILITY', `${list(fine)} can be split by ${fieldName(field)}, but ${name} can’t. ${why}`, `Ask for ${name} on its own.`)
      }
    }
  } else {
    const datasets = [...new Set(dimensions.map((d) => d.field.dataset))]
    starts = datasets.filter((start) => datasets.every((other) => graph.reachable(start).has(other)))
    if (starts.length === 0) {
      throw refuse('E_NO_ANCHOR', `Neither ${list(datasets.map((d) => d.name)).replace(' and ', ' nor ')} leads to the other${datasets.length > 2 ? 's' : ''}.`, 'Add a total from a dataset that connects them.')
    }
  }

  if (filter?.dataset) {
    const wanted = filter.dataset
    const stuck = measures.find((m) => blocked(m, wanted))
    if (stuck) {
      throw refuse('E_UNSUPPORTED_FILTER_PATH', `The filter looks at ${wanted.name}, and ${metricName(stuck.metric)} can’t be connected to it: ${filter.text}`, `Leave out ${metricName(stuck.metric)}, or filter on something they share.`)
    }
    if (measures.length === 0 && !starts.some((start) => graph.reachable(start).has(wanted))) {
      throw refuse('E_UNSUPPORTED_FILTER_PATH', `The filter looks at ${wanted.name}, and ${starts[0].name} can’t be connected to it: ${filter.text}`)
    }
  }

  const targets = [...new Set([...dimensions.map((d) => d.field.dataset), ...(filter?.dataset ? [filter.dataset] : [])])]
  const branches = starts.map((home): Branch => {
    const steps = new Set<Step>()
    for (const target of targets) {
      const paths = graph.paths(home, target)
      if (paths.length > 1) {
        const [one, two] = paths.map((path) => [home, ...path.map((s) => s.to)].map((d) => d.name).join(' to '))
        const how = one === two ? list(paths.map((path) => path.map((s) => s.relationship.name).join(', '))) : `${one}, or ${two}`
        throw refuse('E_AMBIGUOUS_PATH', `There are two ways to get from ${home.name} to ${target.name}: ${how}.`, 'Picking one would be a guess. Split or filter by a field that only one of them leads to.')
      }
      for (const step of paths[0]) steps.add(step)
    }
    return { home, steps: [...steps], components: [...new Set(measures.flatMap((m) => m.components))].filter((c) => c.home === home) }
  })
  if (measures.length === 0 && starts.length > 1) {
    throw refuse('E_AMBIGUOUS_PATH', `The rows could come from ${list(starts.map((d) => d.name))}, and they may differ.`, 'Add a total to say which rows you mean.')
  }

  const plan = { ...question, branches }
  checkSupported(plan)
  return plan
}

/** Names the link that makes a split meaningless. */
function whyNot(graph: Graph, home: Dataset, field: Field): string {
  const link = graph.handJoin(home, [field.dataset])?.find((step) => !graph.isStep(step))
  return link
    ? `One row of ${link.from.name} can match many rows of ${link.to.name}, so a row of ${home.name} has no single ${field.label} to go under.`
    : `The model doesn’t connect ${home.name} to ${field.dataset.name}.`
}

function alternatives({ model, graph }: Question, field: Field): string {
  const fits = [...model.datasets.values()].filter((d) => graph.reachable(d).has(field.dataset)).flatMap((d) => [...d.metrics.values()].filter((m) => !m.hidden))
  return fits.length ? `These can be split by ${fieldName(field)}: ${list(fits.slice(0, 4).map(metricName))}.` : 'Split by something else.'
}

/** Row 18: things the spec allows and this tool can't do. */
function checkSupported({ dimensions, measures, filter, branches }: Plan): void {
  const refuse = (detail: string) => new Refusal('E_UNSUPPORTED_QUERY', detail)
  const usable = (field: Field) => {
    if (!field.expr) throw refuse(`${fieldName(field)} is only written for specific vendors.`)
  }
  const check = (name: string, expr: Expr) => {
    try {
      toSql(substitute(expr, (e) => (e.kind === 'ref' || (e.kind === 'call' && isAgg(e.name)) ? { kind: 'sql', text: 'x' } : undefined)))
    } catch (problem) {
      if (problem instanceof Unsupported) throw refuse(`${name} can’t be worked out: ${problem.message}.`)
      throw problem
    }
  }
  for (const { field } of dimensions) usable(field)
  for (const step of branches.flatMap((b) => b.steps)) step.pairs.flat().forEach(usable)
  for (const { metric, components } of measures) {
    if (!metric.expr) throw refuse(`${metricName(metric)} is only written for specific vendors.`)
    check(metricName(metric), metric.expr)
    for (const component of components) {
      const { expr } = component
      if (find(expr, (e) => e.kind === 'call' && isAgg(e.name))) throw refuse(`${metricName(metric)} uses a measure of its source.`)
      if (find(expr, isWindow)) throw refuse(`${metricName(metric)} uses a window function.`)
      for (const ref of references(expr)) {
        const field = target(component, ref)
        if ('column' in field) continue
        usable(field)
        check(fieldName(field), field.expr!)
      }
      check(metricName(metric), expr)
    }
  }
  for (const { field } of dimensions) check(fieldName(field), field.expr!)
  if (filter) {
    for (const ref of references(filter.expr)) {
      const field = filter.dataset!.fields.get(ref.parts[1].key)!
      usable(field)
      check(fieldName(field), field.expr!)
    }
    check('The filter', filter.expr)
    const open = isCondition(filter.expr)
    for (const ref of Array.isArray(open) ? open : []) {
      const field = filter.dataset!.fields.get(ref.parts[1].key)!
      if (!field.datatype) throw refuse(`The model doesn’t say that ${fieldName(field)} is a yes-or-no value. Add datatype: Boolean to it.`)
    }
  }
}

/** What a component gives over no rows: 0 for COUNT, NULL for SUM (section 5.2). */
export function emptyValue(component: Component): Expr {
  return substitute(component.expr, (e) =>
    isAggregate(e) ? (functionInfo((e as Call).name)!.empty === '0' ? { kind: 'number', text: '0' } : { kind: 'null' }) : undefined,
  )
}
