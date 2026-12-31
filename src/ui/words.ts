// Turns results into sentences.
import type { Result } from '../core/answer.ts'
import { same } from '../core/answer.ts'
import { REFUSALS } from '../core/errors.ts'
import type { Field, Metric } from '../core/model.ts'
import type { Broken } from '../core/promises.ts'
import type { Value } from '../core/run.ts'

export const show = (value: Value): string =>
  value === null
    ? 'nothing'
    : typeof value !== 'number'
      ? String(value)
      : Number.isFinite(value)
        ? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
        : 'divided by zero'

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** order_lines becomes "order lines". */
export const plain = (name: string): string => name.replaceAll('_', ' ')

export const labelOf = (member: Field | Metric): string => plain(member.label)

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** A value that names something. The year 2026 isn't 2,026, and neither is order 2026. */
export const asName = (value: Value): string => (typeof value === 'number' ? String(value) : show(value))

/** A group with no value: orders from guests have no city. */
export const groupName = (value: Value, field: Field): string => (value === null ? `no ${labelOf(field)}` : asName(value))

export interface Headline {
  /** The part before the numbers. */
  lead: string
  right?: string
  wrong?: string
  detail: string
}

export function headline(result: Result): Headline {
  const { refusal, question, answer, differences, lost, recounts, inflated } = result
  if (refusal) {
    return {
      lead: REFUSALS[refusal.code],
      detail: inflated
        ? `${refusal.message} An ordinary join answers anyway: its ${inflated.metric} add up to ${show(inflated.ordinary)}, and the real total is ${show(inflated.right)}.`
        : refusal.message,
    }
  }
  if (!question) return { lead: '', detail: '' }
  if (!answer) return { lead: 'The SQL is ready.', detail: 'Add your files and the answer will show up here too.' }
  if (question.measures.length === 0) {
    return { lead: `${plural(answer.rows.length, 'group')}.`, detail: 'Nothing is being added up, so nothing can be counted twice. Pick a total to compare.' }
  }

  if (recounts.length > 0 && recounts.every((r) => r.total === 0)) {
    return { lead: 'There is nothing to add up.', detail: question.filter ? 'No rows match the filter. Check the spelling, or try a wider one.' : 'The tables have no rows.' }
  }

  const keys = question.dimensions.length
  const worst = [...differences].sort((a, b) => distance(b) - distance(a)).at(0)
  if (worst) {
    const metric = question.measures[worst.column - keys].metric
    const groups = question.dimensions.map(({ field }, i) => groupName(answer.rows[worst.row][i], field))
    return {
      lead: `${capital(labelOf(metric))}${groups.length ? `, ${groups.join(', ')}` : ''}: `,
      right: show(worst.right),
      wrong: show(worst.ordinary),
      detail: reasons(recounts),
    }
  }
  if (lost.length) return { lead: `An ordinary join leaves out ${plural(lost.length, 'row')} of this answer.`, detail: reasons(recounts) }
  if (!result.ordinary) return { lead: 'There is no ordinary join to compare with.', detail: 'These tables aren’t connected, so each total was worked out by itself.' }
  return {
    lead: 'An ordinary join gets this one right.',
    detail: `Every row of ${recounts.map((r) => plain(r.home.name)).join(' and ')} is counted once either way. Not every question goes wrong, which is why the ones that do are easy to miss.`,
  }
}

function distance({ right, ordinary }: { right: Value; ordinary: Value }): number {
  if (typeof right !== 'number' || typeof ordinary !== 'number' || same(right, ordinary)) return 0.5
  return Math.abs(ordinary - right) / Math.max(Math.abs(right), 1)
}

function reasons(recounts: Result['recounts']): string {
  const parts = recounts.flatMap(({ home, repeated, missing, total }) => {
    const name = plain(home.name)
    return [
      ...(repeated ? [`counts ${repeated} of ${total} ${total === 1 ? 'row' : 'rows'} of ${name} more than once`] : []),
      ...(missing ? [`leaves out ${missing} of ${total} ${total === 1 ? 'row' : 'rows'} of ${name}`] : []),
    ]
  })
  return parts.length ? `An ordinary join ${new Intl.ListFormat('en').format(parts)}.` : 'An ordinary join puts the rows in different groups.'
}

export function brokenPromise({ kind, dataset, fields, step, repeated, example, exampleRows }: Broken): string {
  const names = fields.map((f) => f.name).join(' and ')
  const found = `${exampleRows} rows have ${names} ${example.map(asName).join(', ')}${repeated > 1 ? `, and ${plural(repeated - 1, 'other value')} repeat too` : ''}`
  return kind === 'key'
    ? `The model says ${names} is different on every row of ${plain(dataset.name)}, but ${found}.`
    : `The model says a row of ${plain(step!.from.name)} matches one row of ${plain(dataset.name)}, but ${found}.`
}
