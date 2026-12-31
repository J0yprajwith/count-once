// Everything the page knows: the model, the data, the question and its answer.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ask, explain, type Result } from '../core/answer.ts'
import { guessModel } from '../core/guess.ts'
import { canRead, loadFile, loadFor, tableNameOf } from '../core/load.ts'
import { loadModel, type Field, type Metric, type Model } from '../core/model.ts'
import { written } from '../core/names.ts'
import { checkPromises, type Checked } from '../core/promises.ts'
import { DUPLICATE_CUSTOMER, EXAMPLES, SHOP_DATA, SHOP_MODEL } from '../data/shop.ts'
import { openBrowserDatabase, type BrowserDatabase } from './browser-db.ts'

export interface Asking {
  metrics: string[]
  dimensions: string[]
  filter: string
}

export const referenceTo = (member: Field | Metric): string =>
  member.dataset ? `${written(member.dataset.name)}.${written(member.name)}` : written(member.name)

const toQuery = ({ metrics, dimensions, filter }: Asking) => ({ metrics, dimensions, filters: filter.trim() ? [filter] : [] })

function fromLink(): Asking | undefined {
  const link = new URLSearchParams(location.hash.slice(1))
  if (!link.has('total') && !link.has('by')) return undefined
  return { metrics: link.getAll('total'), dimensions: link.getAll('by'), filter: link.get('where') ?? '' }
}

export const visibleMetrics = (model: Model): Metric[] =>
  [...[...model.datasets.values()].flatMap((d) => [...d.metrics.values()]), ...model.metrics.values()].filter((m) => !m.hidden)
/** Numbers go last: they are usually for adding up, not for splitting by. */
export const visibleFields = (model: Model): Field[] => {
  const isNumber = (f: Field) => ['Integer', 'Decimal', 'Float'].includes(f.datatype ?? '')
  const fields = [...model.datasets.values()].flatMap((d) => [...d.fields.values()]).filter((f) => !f.hidden)
  return [...fields.filter((f) => !isNumber(f)), ...fields.filter(isNumber)]
}

/** A first question for a model nobody has asked anything yet: two totals that share a field, if there are any. */
function firstQuestion(model: Model): Asking {
  const works = (metrics: Metric[], field: Field) =>
    !explain(model, { metrics: metrics.map(referenceTo), dimensions: [referenceTo(field)] }).refusal
  const metrics = visibleMetrics(model)
  const isKey = (f: Field) => f.dataset.primaryKey.includes(f) || /(^|_)id$/i.test(f.name)
  const fields = visibleFields(model).filter((f) => !isKey(f)).sort((a, b) => Number(b.datatype === 'String') - Number(a.datatype === 'String'))
  for (const wanted of [2, 1]) {
    for (const field of fields) {
      const fits = metrics.filter((m) => works([m], field) && m.dataset !== field.dataset)
      const pair = [...new Map(fits.map((m) => [m.dataset, m])).values()].slice(0, wanted)
      if (pair.length === wanted && works(pair, field)) return { metrics: pair.map(referenceTo), dimensions: [referenceTo(field)], filter: '' }
    }
  }
  return { metrics: metrics.slice(0, 1).map(referenceTo), dimensions: [], filter: '' }
}

export function useWorkspace() {
  const [db, setDb] = useState<BrowserDatabase>()
  const [progress, setProgress] = useState(0)
  const [failure, setFailure] = useState<string>()
  const [attempt, setAttempt] = useState(0)

  const [sample, setSample] = useState(true)
  const [duplicate, setDuplicate] = useState(false)
  const [modelText, setModelText] = useState(SHOP_MODEL)
  const loaded = useMemo(() => loadModel(modelText), [modelText])
  /** Goes up whenever the tables change, so that everything read from them is read again. */
  const [data, setData] = useState<{ version: number; missing: string[] }>({ version: 0, missing: [] })
  const files = useRef<string[]>([])

  const [asking, setAsking] = useState<Asking>(() => fromLink() ?? { ...EXAMPLES[0], filter: '' })
  const [checked, setChecked] = useState<Checked>()
  const [result, setResult] = useState<Result>()
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(true)

  // The database does one thing at a time, in the order it was asked.
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const inTurn = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const mine = queue.current.then(work, work)
    queue.current = mine.catch(() => undefined)
    return mine
  }, [])

  useEffect(() => {
    let left = false
    setFailure(undefined)
    openBrowserDatabase((part) => !left && setProgress(part)).then(
      (opened) => !left && setDb(opened),
      (e: Error) => !left && setFailure(e.message),
    )
    return () => void (left = true)
  }, [attempt])

  // The sample's tables
  useEffect(() => {
    if (!db || !sample) return
    void inTurn(async () => {
      await db.run(SHOP_DATA)
      if (duplicate) await db.run(DUPLICATE_CUSTOMER)
      setData(({ version }) => ({ version: version + 1, missing: [] }))
    })
  }, [db, sample, duplicate, inTurn])

  // The answer
  const { model } = loaded
  const latest = useRef(0)
  const checks = useRef<{ model?: Model; version?: number; found?: Checked }>({})
  useEffect(() => {
    if (!model) return
    const turn = ++latest.current
    const query = toQuery(asking)
    if (!db || data.version === 0 || data.missing.length) {
      setResult(explain(model, query))
      setChecked(undefined)
      setBusy(!data.missing.length)
      return
    }
    setBusy(true)
    void inTurn(async () => {
      if (turn !== latest.current) return
      try {
        if (checks.current.model !== model || checks.current.version !== data.version) {
          checks.current = { model, version: data.version, found: await checkPromises(db, model) }
        }
        const found = checks.current.found!
        const next = await ask(db, model, query, found.proven)
        if (turn !== latest.current) return
        setChecked(found)
        setResult(next)
        setProblem(undefined)
      } catch (e) {
        if (turn !== latest.current) return
        setResult(explain(model, query))
        setProblem((e as Error).message)
      }
      setBusy(false)
    })
  }, [db, model, data, asking, inTurn])

  // A link to this question. Only the sample's questions mean anything to somebody else.
  useEffect(() => {
    const link = new URLSearchParams()
    if (sample) {
      asking.metrics.forEach((m) => link.append('total', m))
      asking.dimensions.forEach((d) => link.append('by', d))
      if (asking.filter.trim()) link.append('where', asking.filter)
    }
    history.replaceState(null, '', link.size ? `#${link}` : location.pathname + location.search)
  }, [asking, sample])

  const openFiles = useCallback(
    async (list: File[]) => {
      if (!db) return
      setProblem(undefined)
      setBusy(true)
      try {
        const modelFile = list.find((f) => /\.(ya?ml)$/i.test(f.name)) ?? list.find((f) => /ossie.*\.json$/i.test(f.name))
        const tables = list.filter((f) => f !== modelFile && canRead(f.name))
        const unread = list.filter((f) => f !== modelFile && !canRead(f.name)).map((f) => f.name)
        if (unread.length) throw new Error(`Count Once can’t read ${unread.join(', ')}. It reads CSV, TSV, Parquet and JSON files, and a model in YAML.`)
        // Adding the data after the model keeps the model, and the other way round.
        const before = sample ? [] : files.current
        const names = tables.map((f) => f.name)
        const text = await inTurn(async () => {
          for (const file of tables) await db.addFile(file.name, new Uint8Array(await file.arrayBuffer()))
          if (modelFile) return modelFile.text()
          if (!sample && loaded.model) {
            const wanted = new Set([...loaded.model.datasets.values()].flatMap(({ source }) => (source.kind === 'table' ? [source.parts.at(-1)!.toLowerCase()] : [])))
            if (names.every((name) => wanted.has(tableNameOf(name).toLowerCase()))) return modelText
          }
          const all = [...new Set([...before, ...names])]
          for (const file of all) await loadFile(db, [tableNameOf(file)], file)
          return guessModel(db, all.map(tableNameOf))
        })
        files.current = [...new Set([...before, ...names])]
        const next = loadModel(text)
        const missing = next.model ? await inTurn(() => loadFor(db, next.model!, files.current)) : []
        setSample(false)
        setDuplicate(false)
        setModelText(text)
        setData(({ version }) => ({ version: version + 1, missing }))
        if (next.model && text !== modelText) setAsking(firstQuestion(next.model))
      } catch (e) {
        setProblem((e as Error).message)
        setBusy(false)
      }
    },
    [db, sample, loaded.model, modelText, inTurn],
  )

  const openSample = useCallback(() => {
    files.current = []
    setModelText(SHOP_MODEL)
    setAsking({ ...EXAMPLES[0], filter: '' })
    setData(({ version }) => ({ version, missing: [] }))
    setSample(true)
  }, [])

  /** An edited model may read other tables than before. */
  const editModel = useCallback(
    (text: string) => {
      setModelText(text)
      const next = loadModel(text).model
      if (!db || !next || sample) return
      void inTurn(() => loadFor(db, next, files.current)).then(
        (missing) => setData(({ version }) => ({ version: version + 1, missing })),
        (e: Error) => setProblem(e.message),
      )
    },
    [db, sample, inTurn],
  )

  return {
    starting: !db && !failure,
    progress,
    failure,
    retry: () => setAttempt((n) => n + 1),
    sample,
    duplicate,
    setDuplicate,
    modelText,
    editModel,
    loaded,
    missing: data.missing,
    asking,
    setAsking,
    checked,
    result,
    problem,
    busy,
    openFiles,
    openSample,
  }
}

export type Workspace = ReturnType<typeof useWorkspace>
