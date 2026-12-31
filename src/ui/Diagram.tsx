import type { Result } from '../core/answer.ts'
import type { Dataset, Model, Relationship } from '../core/model.ts'
import { ordinaryJoin } from '../core/ordinary.ts'
import { plain } from './words.ts'

const WIDTH = 132
const HEIGHT = 38
const ACROSS = 210
const DOWN = 74

/** Tables with detail on the left, the things they point at on the right. */
function layout(model: Model) {
  const datasets = [...model.datasets.values()]
  const ends = (r: Relationship) => (r.cardinality === 'OneToMany' ? [r.to, r.from] : [r.from, r.to]) as [Dataset, Dataset]
  const column = new Map(datasets.map((d) => [d, 0]))
  // Push each table to the right of everything that points at it. The limit is for circles.
  for (let round = 0; round < datasets.length; round++) {
    for (const r of model.relationships) {
      const [from, to] = ends(r)
      if (from !== to && column.get(to)! <= column.get(from)!) column.set(to, Math.min(column.get(from)! + 1, datasets.length))
    }
  }
  // Then pull each one back towards what it points at, so that lines stay short.
  for (const d of [...datasets].sort((a, b) => column.get(b)! - column.get(a)!)) {
    const targets = model.relationships.map(ends).filter(([from, to]) => from === d && to !== d)
    if (targets.length) column.set(d, Math.max(column.get(d)!, Math.min(...targets.map(([, to]) => column.get(to)!)) - 1))
  }
  const used = [...new Set(column.values())].sort((a, b) => a - b)
  const columns = used.map((c) => datasets.filter((d) => column.get(d) === c))
  const place = new Map<Dataset, { x: number; y: number }>()
  const tallest = Math.max(...columns.map((c) => c.length))
  columns.forEach((list, x) => {
    const middle = (d: Dataset) => {
      const near = model.relationships.flatMap((r) => (r.from === d ? [r.to] : r.to === d ? [r.from] : [])).flatMap((n) => place.get(n)?.y ?? [])
      return near.length ? near.reduce((a, b) => a + b, 0) / near.length : Infinity
    }
    const order = new Map(list.map((d) => [d, middle(d)]))
    list.sort((a, b) => order.get(a)! - order.get(b)! || 0)
    list.forEach((d, y) => place.set(d, { x: x * ACROSS, y: (y + (tallest - list.length) / 2) * DOWN }))
  })
  return { place, ends, width: (columns.length - 1) * ACROSS + WIDTH, height: (tallest - 1) * DOWN + HEIGHT }
}

export function Diagram({ model, result }: { model: Model; result?: Result }) {
  const { place, ends, width, height } = layout(model)
  const { plan, question } = result ?? {}
  const steps = new Set(plan?.branches.flatMap((b) => b.steps.map((s) => s.relationship)))
  const homes = new Set(plan?.branches.map((b) => b.home))
  // Links that the ordinary join takes from the one to the many. These are what repeat rows.
  const backwards = new Set(question?.measures.length ? ordinaryJoin(question)?.steps.filter((s) => !question.graph.isStep(s)).map((s) => s.relationship) : [])
  const datasets = [...place]
  return (
    <section>
      <h3>How the tables connect</h3>
      <p>
        An arrow goes from many rows to the one row they match.
        {backwards.size > 0 && ' The pink arrows are the ones an ordinary join follows backwards, where one row turns into many.'}
      </p>
      <div className="scroll" role="group" aria-label="Diagram of the tables" tabIndex={0}>
        <svg className="diagram" viewBox={`-2 -2 ${width + 4} ${height + 4}`} width={width + 4} height={height + 4} role="img" aria-label={describe(model)}>
          <defs>
            {['rest', 'used', 'back'].map((kind) => (
              <marker key={kind} id={`tip-${kind}`} className={kind} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M0 0L8 4L0 8z" />
              </marker>
            ))}
          </defs>
          {model.relationships.map((r) => {
            const [from, to] = ends(r)
            if (from === to) return null
            const [a, b] = [place.get(from)!, place.get(to)!]
            const kind = backwards.has(r) ? 'back' : steps.has(r) ? 'used' : 'rest'
            const [x1, y1, x2, y2] = [a.x + WIDTH, a.y + HEIGHT / 2, b.x - 1, b.y + HEIGHT / 2]
            const bend = Math.max(30, (x2 - x1) / 2)
            return <path key={r.name} className={`link ${kind}`} d={`M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`} markerEnd={`url(#tip-${kind})`} />
          })}
          {datasets.map(([d, { x, y }]) => (
            <g key={d.key} className={homes.has(d) ? 'table home' : 'table'} transform={`translate(${x} ${y})`}>
              <rect width={WIDTH} height={HEIGHT} rx="3" />
              <text x={WIDTH / 2} y={HEIGHT / 2} dominantBaseline="central" textAnchor="middle">
                {plain(d.name).length > 18 ? `${plain(d.name).slice(0, 17)}…` : plain(d.name)}
              </text>
              <title>{d.description ?? plain(d.name)}</title>
            </g>
          ))}
        </svg>
      </div>
    </section>
  )
}

const describe = (model: Model) =>
  model.relationships.length
    ? `Relationships: ${model.relationships.map((r) => `${plain(r.from.name)} to ${plain(r.to.name)}`).join(', ')}`
    : 'Tables with no relationships'
