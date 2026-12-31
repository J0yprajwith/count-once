import type { Recount, Result } from '../core/answer.ts'
import type { Value } from '../core/run.ts'
import { asName, capital, groupName, headline, labelOf, plain, plural, show } from './words.ts'

export function Headline({ result }: { result: Result }) {
  const { lead, right, wrong, detail } = headline(result)
  const { refusal } = result
  return (
    <section className="headline" aria-live="polite">
      <h2>
        <span>
          {lead}
          {right !== undefined && `${right}.`}
        </span>
        {wrong !== undefined && (
          <span>
            {' '}
            An ordinary join says <span className="misprint">{wrong}</span>.
          </span>
        )}
      </h2>
      <p>{detail}</p>
      {refusal?.remedy && <p>{refusal.remedy}</p>}
      {refusal && (
        <p className="quiet">
          {result.question ? 'The Ossie standard says to refuse this rather than guess' : 'The Ossie standard’s name for this'} (<code>{refusal.code}</code>).
        </p>
      )}
    </section>
  )
}

const SHOWN = 200

export function AnswerTable({ result }: { result: Result }) {
  const { question, answer, differences, lost, extra, refusal, ordinary } = result
  if (!question) return null
  const keys = question.dimensions.length
  const refused = !answer && refusal && ordinary?.answer
  const rows = answer?.rows ?? ordinary?.answer?.rows
  if (!rows) return null
  const wrong = new Map(differences.map((d) => [`${d.row},${d.column}`, d.ordinary]))
  const number = (value: Value) => (value === null ? <span className="none">–</span> : show(value))
  return (
    <section>
      <div className="scroll" role="group" aria-label="The answer as a table" tabIndex={0}>
        <table className={refused ? 'answer refused' : 'answer'}>
          <caption>
            {refused
              ? 'What an ordinary join would have said. Don’t use it.'
              : differences.length || lost.length
                ? 'The right answer, with the ordinary join’s crossed out where it differs'
                : 'The answer'}
          </caption>
          <thead>
            <tr>
              {question.dimensions.map(({ field, entry }, i) => (
                <th key={i} scope="col">
                  {capital(entry.alias?.name ?? labelOf(field))}
                </th>
              ))}
              {question.measures.map(({ metric, entry }, i) => (
                <th key={i} scope="col" className="number">
                  {capital(entry.alias?.name ?? labelOf(metric))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, SHOWN).map((row, r) => (
              <tr key={r}>
                {row.map((value, c) =>
                  c < keys ? (
                    <th key={c} scope="row" className={value === null ? 'none' : undefined}>
                      {groupName(value, question.dimensions[c].field)}
                      {c === 0 && lost.includes(r) && <small>An ordinary join leaves this out</small>}
                    </th>
                  ) : (
                    <td key={c} className="number">
                      {wrong.has(`${r},${c}`) && (
                        <del>
                          <span className="spoken">an ordinary join says </span>
                          {number(wrong.get(`${r},${c}`)!)}
                        </del>
                      )}
                      <span className="value">{number(value)}</span>
                    </td>
                  ),
                )}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={keys + question.measures.length}>No rows</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {rows.length > SHOWN && <p className="quiet">The first {SHOWN} of {plural(rows.length, 'row')}.</p>}
      {extra.length > 0 && (
        <p className="quiet">
          An ordinary join would also add {plural(extra.length, 'row')} with nothing to add up
          {keys > 0 && extra.length <= 3 && `: ${extra.map((row) => row.slice(0, keys).map((v, i) => groupName(v, question.dimensions[i].field)).join(', ')).join('; ')}`}.
        </p>
      )}
    </section>
  )
}

/** The rows themselves, with every extra time they were counted printed behind them. */
export function Rows({ recounts }: { recounts: Recount[] }) {
  const shown = recounts.filter((r) => r.repeated || r.missing)
  if (shown.length === 0) return null
  return (
    <section>
      <h3>The rows an ordinary join gets wrong</h3>
      <p>Each slip is one row of your data. The pink copies are the extra times a join counts it.</p>
      <div className="piles">
        {shown.map((recount) => (
          <Pile key={recount.home.name} recount={recount} />
        ))}
      </div>
    </section>
  )
}

const SLIPS = 12

function Pile({ recount }: { recount: Recount }) {
  const { home, fields, rows, repeated, missing } = recount
  const wrong = rows.filter((row) => row.copies !== 1)
  return (
    <div>
      <h4>{capital(plain(home.name))}</h4>
      <ul className="slips">
        {wrong.slice(0, SLIPS).map(({ copies, values }, i) => (
          <li key={i} className={copies === 0 ? 'slip gone' : 'slip'}>
            {Array.from({ length: Math.min(Math.max(copies - 1, 0), 4) }, (_, n) => (
              <span key={n} className="copy" style={{ '--n': n + 1 } as React.CSSProperties} aria-hidden="true" />
            ))}
            <span className="face">
              <span className="what">{values.map((v, f) => (v === null && f > 0 ? `no ${labelOf(fields[f])}` : home.primaryKey.includes(fields[f]) ? asName(v) : show(v))).join(' ')}</span>
              <strong>{copies === 0 ? 'left out' : `${copies} times`}</strong>
            </span>
          </li>
        ))}
      </ul>
      {repeated + missing > SLIPS && <p className="quiet">And {plural(repeated + missing - Math.min(SLIPS, wrong.length), 'more row')}.</p>}
    </div>
  )
}
