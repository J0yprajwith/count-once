import { useState } from 'react'
import type { Result } from '../core/answer.ts'
import type { Plan } from '../core/plan.ts'
import { labelOf, plain, plural } from './words.ts'

/** The plan in plain words. */
export function Working({ plan, recounts }: { plan: Plan; recounts: Result['recounts'] }) {
  const { branches, dimensions, measures, filter } = plan
  if (measures.length === 0) return null
  const list = (items: string[]) => new Intl.ListFormat('en').format(items)
  const groups = list(dimensions.map((d) => labelOf(d.field)))
  return (
    <section>
      <h3>How it was counted</h3>
      <ol className="working">
        {branches.map((branch) => {
          const rows = recounts.find((r) => r.home === branch.home)?.total
          const totals = branch.components.map((c) => c.text)
          return (
            <li key={branch.home.name}>
              Take {rows === undefined ? 'the rows' : plural(rows, 'row')} of <b>{plain(branch.home.name)}</b>
              {filter && ' that pass the filter'}
              {branch.steps.length > 0 && `, and look up the matching ${list(branch.steps.map((s) => plain(s.to.name)))} for each`}. Work out{' '}
              {totals.map((text, i) => (
                <span key={i}>
                  {i > 0 && (i === totals.length - 1 ? ' and ' : ', ')}
                  <code>{text}</code>
                </span>
              ))}
              {groups && ` for each ${groups}`}.
            </li>
          )
        })}
        {branches.length > 1 && (
          <li>
            Only now put the {branches.length} lists side by side{groups && `, matching on ${groups}`}. Each has one row{groups ? ` for each ${groups}` : ''}, so nothing gets repeated.
          </li>
        )}
        {measures.some((m) => !m.metric.dataset) && <li>Work out {list(measures.filter((m) => !m.metric.dataset).map((m) => labelOf(m.metric)))} last, from the finished totals.</li>}
      </ol>
    </section>
  )
}

export function Sql({ result }: { result: Result }) {
  const [ordinary, setOrdinary] = useState(false)
  const [copied, setCopied] = useState(false)
  const { sql } = result
  const other = result.ordinary?.sql
  if (!sql && !other) return null
  const text = (ordinary || !sql) && other ? other : sql!
  const copy = async () => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <section>
      <div className="bar">
        <h3>The SQL</h3>
        {sql && other && (
          <div className="switch" role="group" aria-label="Which query">
            <button aria-pressed={!ordinary} onClick={() => setOrdinary(false)}>
              Count Once
            </button>
            <button aria-pressed={ordinary} onClick={() => setOrdinary(true)}>
              Ordinary join
            </button>
          </div>
        )}
        <button className="plain" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className={text === other && text !== sql ? 'sql wrong' : 'sql'} tabIndex={0}>
        {text.split(/\b(SELECT DISTINCT|SELECT|FROM|LEFT JOIN|CROSS JOIN|ON|WHERE|GROUP BY|UNION|WITH|AS|AND)\b/).map((part, i) => (i % 2 ? <b key={i}>{part}</b> : part))}
      </pre>
    </section>
  )
}
