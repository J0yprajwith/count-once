import { useEffect, useMemo, useState } from 'react'
import { explain } from '../core/answer.ts'
import { referenceTo, type Field, type Metric, type Model } from '../core/model.ts'
import { inExpression } from '../core/parser.ts'
import { EXAMPLES } from '../data/shop.ts'
import { visibleFields, visibleMetrics, type Asking, type Workspace } from './useWorkspace.ts'
import { capital, labelOf, plain } from './words.ts'

export function Examples({ asking, setAsking }: Pick<Workspace, 'asking' | 'setAsking'>) {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
  return (
    <div className="picks" role="region" aria-label="Questions to try">
      {EXAMPLES.map(({ question, metrics, dimensions }) => (
        <button
          key={question}
          type="button"
          aria-pressed={!asking.filter && same(asking.metrics, metrics) && same(asking.dimensions, dimensions)}
          onClick={() => setAsking({ metrics, dimensions, filter: '' })}
        >
          {question}
        </button>
      ))}
    </div>
  )
}

export function Builder({ model, asking, setAsking }: { model: Model } & Pick<Workspace, 'asking' | 'setAsking'>) {
  const metrics = visibleMetrics(model)
  const fields = visibleFields(model)
  const flip = (part: 'metrics' | 'dimensions', reference: string) => {
    const now = asking[part]
    setAsking({ ...asking, [part]: now.includes(reference) ? now.filter((r) => r !== reference) : [...now, reference] })
  }
  /** Fields that the chosen totals can't be split by. They can still be picked, to see why. */
  const unfit = useMemo(() => {
    if (asking.metrics.length === 0) return new Set<Field>()
    return new Set(fields.filter((f) => explain(model, { metrics: asking.metrics, dimensions: [referenceTo(f)] }).refusal))
  }, [model, asking.metrics.join()])

  return (
    <form className="builder" onSubmit={(e) => e.preventDefault()}>
      <Choices title="Add up" members={metrics} chosen={asking.metrics} onFlip={(r) => flip('metrics', r)} />
      <Choices title="Split by" members={fields} chosen={asking.dimensions} onFlip={(r) => flip('dimensions', r)} unfit={unfit} />
      <Filter model={model} asking={asking} setAsking={setAsking} />
    </form>
  )
}

interface ChoicesProps {
  title: string
  members: (Field | Metric)[]
  chosen: string[]
  onFlip: (reference: string) => void
  unfit?: Set<Field>
}

function Choices({ title, members, chosen, onFlip, unfit }: ChoicesProps) {
  const labels = members.map(labelOf)
  return (
    <fieldset>
      <legend>{title}</legend>
      <div className="chips">
        {members.map((member, i) => {
          const reference = referenceTo(member)
          const not = unfit?.has(member as Field)
          // Two datasets may both have a total_amount.
          const shared = labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])
          return (
            <button
              key={reference}
              type="button"
              className={not ? 'unfit' : undefined}
              aria-pressed={chosen.includes(reference)}
              title={[member.description, not && 'These totals can’t be split by this. Pick it to see why.'].filter(Boolean).join(' ') || reference}
              onClick={() => onFlip(reference)}
            >
              {labels[i]}
              {shared && <small> {plain(member.dataset?.name ?? 'whole model')}</small>}
            </button>
          )
        })}
      </div>
      {members.length === 0 && <p className="quiet">The model has none.</p>}
    </fieldset>
  )
}

function Filter({ model, asking, setAsking }: { model: Model; asking: Asking; setAsking: (asking: Asking) => void }) {
  const [text, setText] = useState(asking.filter)
  useEffect(() => setText(asking.filter), [asking.filter])
  // Wait for a pause, so that half a filter isn't an error.
  useEffect(() => {
    if (text === asking.filter) return
    const timer = setTimeout(() => setAsking({ ...asking, filter: text }), 600)
    return () => clearTimeout(timer)
  }, [text, asking, setAsking])
  const example = visibleFields(model).find((f) => f.datatype === 'String' && !/name|title|customer$/i.test(f.name)) ?? visibleFields(model)[0]
  return (
    <fieldset>
      <legend>
        <label htmlFor="filter">Only where</label>
      </legend>
      <input
        id="filter"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && setAsking({ ...asking, filter: text })}
        placeholder={example && `${inExpression(example.dataset.name)}.${inExpression(example.name)} = '…'`}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
      />
      <p className="quiet">{capital('a field, then what it should be.')} A filter can look at one table.</p>
    </fieldset>
  )
}
