// Reads an Ossie semantic model (core-spec/spec.md, version 0.3.0.dev0) from YAML or JSON.
//
// Everything wrong with the file is collected as a problem with a line number, so a person
// can fix the lot in one go. A model with errors can't be queried.
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node, type YAMLMap } from 'yaml'
import { children, find, isDatePartWord, substitute, walk, type Call, type Expr } from './ast.ts'
import { functionInfo, isAgg, isMetricCall } from './functions.ts'
import { closest, keyOf, splitReference, written } from './names.ts'
import { explainSyntax, parseExpression, SyntaxProblem } from './parser.ts'
import { toSql, Unsupported } from './print.ts'

export const SPEC_VERSION = '0.3.0.dev0'

export type DataType =
  | 'String' | 'Integer' | 'Decimal' | 'Float' | 'Boolean' | 'Date' | 'Time' | 'DateTime' | 'DateTimeTz' | 'Opaque'
export type Cardinality = 'ManyToOne' | 'OneToMany' | 'OneToOne'

export type Source = { kind: 'table'; parts: string[] } | { kind: 'query'; sql: string }

interface Member {
  name: string
  key: string
  label: string
  description?: string
  datatype?: DataType
  hidden: boolean
  /** The expression as written, and parsed. A member with only vendor dialects has neither. */
  text?: string
  expr?: Expr
  dataset?: Dataset
}

export interface Field extends Member {
  type: 'field'
  dataset: Dataset
}

export interface Metric extends Member {
  type: 'metric'
}

export interface Dataset {
  name: string
  key: string
  source: Source
  description?: string
  primaryKey: Field[]
  uniqueKeys: Field[][]
  fields: Map<string, Field>
  metrics: Map<string, Metric>
}

export interface Relationship {
  name: string
  from: Dataset
  to: Dataset
  fromFields: Field[]
  toFields: Field[]
  cardinality: Cardinality
}

export interface Model {
  name: string
  description?: string
  datasets: Map<string, Dataset>
  relationships: Relationship[]
  metrics: Map<string, Metric>
}

export interface Problem {
  severity: 'error' | 'warning'
  message: string
  /** Where in the file, counted from 1. */
  line?: number
}

export interface LoadedModel {
  /** Missing if there is an error. */
  model?: Model
  problems: Problem[]
}

/** The name of a field or metric as a question writes it: orders.total, or "Order Lines".total. */
export const referenceTo = (member: Field | Metric): string =>
  member.dataset ? `${written(member.dataset.name)}.${written(member.name)}` : written(member.name)

const DATA_TYPES = ['String', 'Integer', 'Decimal', 'Float', 'Boolean', 'Date', 'Time', 'DateTime', 'DateTimeTz', 'Opaque']
const CARDINALITIES = ['ManyToOne', 'OneToMany', 'OneToOne']

const ABOUT = ['description', 'ai_context', 'nonportable_extensions']
const KEYS = {
  model: ['version', 'name', 'datasets', 'relationships', 'metrics', ...ABOUT],
  dataset: ['name', 'source', 'primary_key', 'unique_keys', 'fields', 'metrics', ...ABOUT],
  field: ['name', 'expression', 'dimension', 'label', 'display_name', 'datatype', 'extended_metadata', ...ABOUT],
  metric: ['name', 'expression', 'display_name', 'datatype', 'extended_metadata', ...ABOUT],
  relationship: ['name', 'from', 'to', 'from_columns', 'to_columns', 'cardinality', 'ai_context', 'nonportable_extensions'],
}

export function loadModel(text: string): LoadedModel {
  return new Loader(text).load()
}

class Loader {
  private problems: Problem[] = []
  private lines = new LineCounter()
  private text: string
  private document?: Document

  constructor(text: string) {
    this.text = text
  }

  load(): LoadedModel {
    let model: Model | undefined
    const document = parseDocument(this.text, { lineCounter: this.lines, prettyErrors: false })
    this.document = document
    for (const e of document.errors) {
      this.problems.push({ severity: 'error', message: `This isn’t valid YAML: ${e.message}`, line: this.lines.linePos(e.pos[0]).line })
    }
    if (document.errors.length === 0) {
      if (isMap(document.contents)) model = this.model(document.contents as YAMLMap)
      else this.problems.push({ severity: 'error', message: 'A model file starts with version, name and datasets.' })
    }
    const failed = this.problems.some((p) => p.severity === 'error')
    this.problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
    return { model: failed ? undefined : model, problems: this.problems }
  }

  // Reading the file

  private error(message: string, at?: Node | null): undefined {
    this.add('error', message, at)
  }

  private warn(message: string, at?: Node | null): void {
    this.add('warning', message, at)
  }

  private add(severity: Problem['severity'], message: string, at?: Node | null) {
    const line = at?.range ? this.lines.linePos(at.range[0]).line : undefined
    this.problems.push({ severity, message, line })
  }

  private node(map: YAMLMap, key: string): Node | undefined {
    return this.resolved(map.get(key, true) as Node | undefined)
  }

  /** YAML can name a value once (&name) and use it again (*name). */
  private resolved(node: Node | undefined): Node | undefined {
    return isAlias(node) ? (node.resolve(this.document!) as Node | undefined) : node
  }

  private checkKeys(map: YAMLMap, allowed: string[], what: string): void {
    for (const pair of map.items) {
      const key = String(isScalar(pair.key) ? pair.key.value : pair.key)
      if (allowed.includes(key)) continue
      const near = closest(key, allowed)
      this.error(`${what} can’t have "${key}".${near ? ` Did you mean ${near}?` : ''}`, pair.key as Node)
    }
  }

  private string(map: YAMLMap, key: string, what: string, required = false): string | undefined {
    const node = this.node(map, key)
    if (!node || (isScalar(node) && node.value === null)) {
      return required ? this.error(`${what} needs a ${key}.`, map) : undefined
    }
    if (!isScalar(node) || typeof node.value !== 'string') return this.error(`The ${key} of ${what} must be text.`, node)
    if (node.value === '') return this.error(`The ${key} of ${what} is empty.`, node)
    return node.value
  }

  private oneOf<T extends string>(map: YAMLMap, key: string, allowed: string[], what: string): T | undefined {
    const value = this.string(map, key, what)
    if (value === undefined || allowed.includes(value)) return value as T | undefined
    return this.error(`The ${key} of ${what} is "${value}". It must be one of ${allowed.join(', ')}.`, this.node(map, key))
  }

  private list(map: YAMLMap, key: string, what: string): Node[] {
    const node = this.node(map, key)
    if (!node || (isScalar(node) && node.value === null)) return []
    if (!isSeq(node)) {
      this.error(`The ${key} of ${what} must be a list.`, node)
      return []
    }
    return (node.items as Node[]).map((item) => this.resolved(item) ?? item)
  }

  private maps(map: YAMLMap, key: string, what: string): YAMLMap[] {
    return this.list(map, key, what).filter((item): item is YAMLMap => {
      if (isMap(item)) return true
      this.error(`Every item in the ${key} of ${what} must have a name and its own settings.`, item)
      return false
    })
  }

  // The model

  private model(root: YAMLMap): Model | undefined {
    if (root.has('semantic_model')) {
      return this.error(
        `This file uses the older shape, with a semantic_model list. Move the model’s settings to the top of the file, ` +
          `remove semantic_model, and set version to ${SPEC_VERSION}.`,
        root,
      )
    }
    this.checkKeys(root, KEYS.model, 'A model')
    const version = this.string(root, 'version', 'the model', true)
    if (version !== undefined && version !== SPEC_VERSION) {
      this.error(`This is version ${version} of the format. Count Once reads ${SPEC_VERSION}.`, this.node(root, 'version'))
    }
    const model: Model = {
      name: this.string(root, 'name', 'the model', true) ?? '',
      description: this.string(root, 'description', 'the model'),
      datasets: new Map(),
      relationships: [],
      metrics: new Map(),
    }
    const datasets = this.maps(root, 'datasets', 'the model')
    if (datasets.length === 0 && !this.problems.length) this.error('The model needs at least one dataset.', root)
    for (const map of datasets) this.dataset(map, model)
    const names = new Set<string>()
    for (const map of this.maps(root, 'relationships', 'the model')) this.relationship(map, model, names)
    for (const map of this.maps(root, 'metrics', 'the model')) {
      const metric = this.member(map, 'metric', 'the model')
      if (!metric) continue
      if (model.metrics.has(metric.key)) this.error(`There are two model metrics called ${metric.name}.`, map)
      model.metrics.set(metric.key, metric as Metric)
      this.checkModelMetric(metric as Metric, model, map)
    }
    return model
  }

  private dataset(map: YAMLMap, model: Model): void {
    const name = this.string(map, 'name', 'a dataset', true)
    if (name === undefined) return
    const what = `dataset ${name}`
    this.checkKeys(map, KEYS.dataset, `Dataset ${name}`)
    const source = this.source(map, what)
    const dataset: Dataset = {
      name,
      key: keyOf(name),
      source: source ?? { kind: 'table', parts: [name] },
      description: this.string(map, 'description', what),
      primaryKey: [],
      uniqueKeys: [],
      fields: new Map(),
      metrics: new Map(),
    }
    if (model.datasets.has(dataset.key)) this.error(`There are two datasets called ${name}.`, map)
    model.datasets.set(dataset.key, dataset)

    for (const type of ['field', 'metric'] as const) {
      for (const item of this.maps(map, `${type}s`, what)) {
        const member = this.member(item, type, what)
        if (!member) continue
        if (dataset.fields.has(member.key) || dataset.metrics.has(member.key)) {
          this.error(`Dataset ${name} uses the name ${member.name} twice. Its fields and metrics share one set of names.`, item)
          continue
        }
        member.dataset = dataset
        if (type === 'field') {
          dataset.fields.set(member.key, member as Field)
          this.checkField(member as Field, item)
        } else {
          dataset.metrics.set(member.key, member as Metric)
          this.checkDatasetMetric(member as Metric, dataset, item)
        }
      }
    }
    dataset.primaryKey = this.fieldList(this.node(map, 'primary_key'), dataset, 'primary_key')
    dataset.uniqueKeys = this.list(map, 'unique_keys', what).map((key) => this.fieldList(key, dataset, 'unique_keys'))
  }

  private source(map: YAMLMap, what: string): Source | undefined {
    const node = this.node(map, 'source')
    if (isMap(node)) {
      const kind = node.get('kind')
      if (kind !== 'table') return this.error(`Count Once can’t read a source of kind "${kind}", only table.`, node)
      this.checkKeys(node, ['kind', 'identifier'], `The source of ${what}`)
      const parts = this.list(node, 'identifier', `the source of ${what}`).map((part) => (isScalar(part) ? part.value : undefined))
      if (parts.length === 0 || !parts.every((part) => typeof part === 'string' && part !== '')) {
        return this.error(`The identifier of the source of ${what} must be a list of names.`, node)
      }
      return { kind: 'table', parts: parts as string[] }
    }
    const text = this.string(map, 'source', what, true)?.trim()
    if (text === undefined) return undefined
    const parts = splitReference(text)
    if (parts) return { kind: 'table', parts: parts.map((part) => part.name) }
    if (/^\(?\s*(select|with|from|values)\b/i.test(text)) return { kind: 'query', sql: text }
    return this.error(`The source of ${what} is neither a table name nor a query: ${text}`, node)
  }

  private fieldList(node: Node | undefined, dataset: Dataset, key: string): Field[] {
    if (!node || (isScalar(node) && node.value === null)) return []
    if (!isSeq(node)) {
      this.error(`The ${key} of dataset ${dataset.name} must be a list of field names.`, node)
      return []
    }
    const fields: Field[] = []
    for (const item of node.items as Node[]) {
      const field = this.fieldNamed(isScalar(item) ? item.value : undefined, dataset, `The ${key} of ${dataset.name}`, item)
      if (!field) continue
      if (fields.includes(field)) this.error(`The ${key} of ${dataset.name} names ${field.name} twice.`, item)
      fields.push(field)
    }
    return fields
  }

  private fieldNamed(name: unknown, dataset: Dataset, what: string, at: Node): Field | undefined {
    if (typeof name !== 'string') return this.error(`${what} must be a list of field names.`, at)
    const field = dataset.fields.get(keyOf(name))
    if (field) return field
    const near = closest(name, [...dataset.fields.values()].map((f) => f.name))
    return this.error(
      `${what} names ${name}, which isn’t a field of ${dataset.name}.${near ? ` Did you mean ${near}?` : ' Keys use field names, not column names.'}`,
      at,
    )
  }

  private member(map: YAMLMap, type: 'field' | 'metric', owner: string): Field | Metric | undefined {
    const name = this.string(map, 'name', `a ${type} of ${owner}`, true)
    if (name === undefined) return undefined
    const what = `${type} ${name}`
    this.checkKeys(map, KEYS[type], `The ${what}`)
    const metadata = this.node(map, 'extended_metadata')
    const member = {
      type,
      name,
      key: keyOf(name),
      label: this.string(map, 'display_name', what) ?? name,
      description: this.string(map, 'description', what),
      datatype: this.oneOf<DataType>(map, 'datatype', DATA_TYPES, what),
      hidden: isMap(metadata) && metadata.get('hidden') === true,
    } as Field | Metric

    const expression = this.node(map, 'expression')
    if (!isMap(expression)) return this.error(`The ${what} needs an expression with sql inside it.`, expression ?? map)
    this.checkKeys(expression, ['sql', 'nonportable_dialects'], `The expression of ${what}`)
    const text = this.string(expression, 'sql', `the expression of ${what}`)
    if (text === undefined) {
      if (!expression.has('nonportable_dialects')) return this.error(`The expression of ${what} needs sql.`, expression)
      this.warn(`The ${what} is only written for specific vendors, so Count Once can’t use it. Add sql to its expression.`, map)
      return member
    }
    member.text = text
    try {
      member.expr = parseExpression(text)
    } catch (problem) {
      if (!(problem instanceof SyntaxProblem)) throw problem
      return this.error(`The expression of ${what} doesn’t parse: ${explainSyntax(problem, text)}`, expression)
    }
    if (find(member.expr, (e) => e.kind === 'call' && isMetricCall(e.name))) {
      return this.error(`The ${what} calls METRIC, which is reserved. Write what is inside it instead.`, expression)
    }
    return member
  }

  /** Warns about a part this tool can't turn into SQL. It is only an error once somebody asks for it. */
  private checkWritable(member: Field | Metric, at: Node): void {
    try {
      toSql(substitute(member.expr!, (e) => (e.kind === 'ref' ? { kind: 'sql', text: 'x' } : undefined)))
    } catch (problem) {
      if (!(problem instanceof Unsupported)) throw problem
      this.warn(`Count Once can’t use ${member.name}: ${problem.message}.`, at)
    }
  }

  private checkField(field: Field, at: YAMLMap): void {
    if (!field.expr) return
    const call = find(field.expr, (e) => e.kind === 'call' && (isAggregate(e) || isWindow(e) || isAgg(e.name))) as Call | undefined
    if (call) return this.error(`The field ${field.name} uses ${call.name}. A field describes one row, so a total belongs in metrics.`, at)
    walk(field.expr, (e) => {
      if (e.kind === 'ref' && e.parts.length > 1) {
        this.error(`The field ${field.name} refers to ${e.parts.map((p) => p.name).join('.')}. A field can only use columns of its own source, without a prefix.`, at)
      }
    })
    this.checkWritable(field, at)
  }

  private checkDatasetMetric(metric: Metric, dataset: Dataset, at: YAMLMap): void {
    if (!metric.expr) return
    const agg = find(metric.expr, (e) => e.kind === 'call' && isAgg(e.name)) as Call | undefined
    if (agg) {
      const ref = agg.args[0]
      if (agg.args.length !== 1 || agg.filter || ref.kind !== 'ref' || ref.parts.length !== 2 || ref.parts[0].key !== 'SOURCE') {
        return this.error(`In ${dataset.name}.${metric.name}, AGG can only take source.measure.`, at)
      }
      this.warn(`${dataset.name}.${metric.name} uses a measure of its source, which Count Once doesn’t support.`, at)
      return
    }
    this.checkAggregates(metric, `${dataset.name}.${metric.name}`, at, (parts) => {
      if (parts.length === 1) {
        if (dataset.fields.has(parts[0].key)) return undefined
        const near = closest(parts[0].name, [...dataset.fields.values()].map((f) => f.name))
        return `uses ${parts[0].name}, which isn’t a field of ${dataset.name}.${near ? ` Did you mean ${near}?` : ` To use a column directly, write source.${parts[0].name}.`}`
      }
      if (parts.length === 2 && parts[0].key === 'SOURCE' && !dataset.fields.has('SOURCE')) return undefined
      return `uses ${parts.map((p) => p.name).join('.')}. A metric that needs another dataset belongs in the model’s own metrics.`
    })
    const loose = looseReference(metric.expr)
    if (loose) this.error(`${dataset.name}.${metric.name} uses ${loose} outside a total such as SUM, so it has no single value.`, at)
  }

  private checkModelMetric(metric: Metric, model: Model, at: YAMLMap): void {
    if (!metric.expr) return
    walk(metric.expr, (e) => {
      if (e.kind !== 'call' || !isAgg(e.name)) return
      const ref = e.args[0]
      const target = ref?.kind === 'ref' && ref.parts.length === 2 ? model.datasets.get(ref.parts[0].key)?.metrics.get(ref.parts[1].key) : undefined
      if (e.args.length !== 1 || e.filter || e.over || e.distinct || !target) {
        this.error(`In ${metric.name}, AGG can only take one metric of a dataset, such as AGG(orders.total).`, at)
      }
      return false
    })
    this.checkAggregates(metric, metric.name, at, (parts) => {
      const written = parts.map((p) => p.name).join('.')
      if (parts.length !== 2) return `uses ${written}. A model metric names the dataset too, as in orders.amount.`
      const dataset = model.datasets.get(parts[0].key)
      if (!dataset) {
        const near = closest(parts[0].name, [...model.datasets.values()].map((d) => d.name))
        return `uses ${written}, but there is no dataset called ${parts[0].name}.${near ? ` Did you mean ${near}?` : ''}`
      }
      if (dataset.fields.has(parts[1].key)) return undefined
      if (dataset.metrics.has(parts[1].key)) return `uses the metric ${written} directly. Write AGG(${written}).`
      const near = closest(parts[1].name, [...dataset.fields.values()].map((f) => f.name))
      return `uses ${written}, which isn’t a field of ${dataset.name}.${near ? ` Did you mean ${near}?` : ''}`
    })
  }

  /** Checks shared by both kinds of metric: every name resolves, and totals aren't inside totals. */
  private checkAggregates(metric: Metric, name: string, at: Node, problemWith: (parts: { name: string; key: string }[]) => string | undefined): void {
    const expr = metric.expr!
    let hasTotal = false
    walk(expr, (e) => {
      if (e.kind === 'call' && isAgg(e.name)) {
        hasTotal = true
        return false
      }
      if (e.kind === 'ref') {
        const problem = problemWith(e.parts)
        if (problem) this.error(`${name} ${problem}`, at)
      }
      if (e.kind === 'call' && isDatePartWord(e)) {
        for (const arg of e.args.slice(1)) this.checkRefs(arg, name, at, problemWith)
        return false
      }
      if (e.kind === 'call' && isWindow(e)) hasTotal = true
      if (e.kind === 'call' && isAggregate(e)) {
        hasTotal = true
        const nested = children(e).some((part) => find(part, (inner) => inner.kind === 'call' && (isAggregate(inner) || isAgg(inner.name))))
        if (nested) this.error(`${name} has a total inside another total.`, at)
      }
    })
    if (!hasTotal) this.error(`The metric ${name} doesn’t add anything up. It needs a total such as SUM or COUNT.`, at)
    if (!find(expr, (e) => e.kind === 'call' && isAgg(e.name))) this.checkWritable(metric, at)
  }

  private checkRefs(e: Expr, name: string, at: Node, problemWith: (parts: { name: string; key: string }[]) => string | undefined): void {
    walk(e, (node) => {
      const problem = node.kind === 'ref' ? problemWith(node.parts) : undefined
      if (problem) this.error(`${name} ${problem}`, at)
    })
  }

  private relationship(map: YAMLMap, model: Model, names: Set<string>): void {
    const name = this.string(map, 'name', 'a relationship', true)
    if (name === undefined) return
    const what = `relationship ${name}`
    this.checkKeys(map, KEYS.relationship, `The ${what}`)
    if (names.has(keyOf(name))) this.error(`There are two relationships called ${name}.`, map)
    names.add(keyOf(name))

    const end = (key: 'from' | 'to') => {
      const datasetName = this.string(map, key, what, true)
      if (datasetName === undefined) return undefined
      const dataset = model.datasets.get(keyOf(datasetName))
      if (!dataset) {
        const near = closest(datasetName, [...model.datasets.values()].map((d) => d.name))
        return this.error(`The ${what} goes ${key} ${datasetName}, but there is no dataset called that.${near ? ` Did you mean ${near}?` : ''}`, this.node(map, key))
      }
      const columns = this.node(map, `${key}_columns`)
      if (!columns) return this.error(`The ${what} needs ${key}_columns.`, map)
      return { dataset, fields: this.fieldList(columns, dataset, `${key}_columns`), size: isSeq(columns) ? columns.items.length : 0 }
    }
    const from = end('from')
    const to = end('to')
    const cardinality = this.oneOf<Cardinality>(map, 'cardinality', CARDINALITIES, what) ?? 'ManyToOne'
    if (!from || !to) return
    if (from.size !== to.size) {
      return this.error(`The ${what} has ${from.size} from_columns and ${to.size} to_columns. They pair up, so there must be as many of each.`, map)
    }
    if (from.fields.length === 0 || from.fields.length !== to.fields.length) return
    model.relationships.push({ name, from: from.dataset, to: to.dataset, fromFields: from.fields, toFields: to.fields, cardinality })
  }
}

// Questions about expressions that the planner asks too

export const isAggregate = (e: Expr): boolean => e.kind === 'call' && !e.over && functionInfo(e.name)?.role === 'aggregate'
export const isWindow = (e: Expr): boolean => e.kind === 'call' && (!!e.over || functionInfo(e.name)?.role === 'window')

/** Every reference in an expression, leaving out date parts. */
export function references(e: Expr): Extract<Expr, { kind: 'ref' }>[] {
  const found: Extract<Expr, { kind: 'ref' }>[] = []
  const visit = (node: Expr) =>
    walk(node, (inner) => {
      if (inner.kind === 'ref') found.push(inner)
      if (inner.kind === 'call' && isDatePartWord(inner)) {
        inner.args.slice(1).forEach(visit)
        return false
      }
    })
  visit(e)
  return found
}

/** A reference that isn't inside a total or a window function, as text. */
export function looseReference(e: Expr): string | undefined {
  let loose: string | undefined
  const visit = (node: Expr) =>
    walk(node, (inner) => {
      if (loose || isAggregate(inner) || isWindow(inner) || (inner.kind === 'call' && isAgg(inner.name))) return false
      if (inner.kind === 'ref') loose = inner.parts.map((p) => p.name).join('.')
      if (inner.kind === 'call' && isDatePartWord(inner)) {
        inner.args.slice(1).forEach(visit)
        return false
      }
    })
  visit(e)
  return loose
}
