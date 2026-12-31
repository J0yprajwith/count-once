// Identifiers, and how two of them compare (Ossie expression language, "Namespacing").
//
// An unquoted name is case-insensitive, so it is compared in upper case.
// A quoted name is exact: "id" does not match ID, but "ID" does.

const REGULAR = /^[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*$/u

export interface Identifier {
  /** The name without quotes, spelled as it was written. */
  name: string
  /** The form to compare: two identifiers are equal if their keys are. */
  key: string
}

/** Can this name be written without quotes? */
export const isRegular = (name: string): boolean => REGULAR.test(name)

/** The key of a name as a model declares it, where nothing is quoted. */
export const keyOf = (name: string): string => (isRegular(name) ? name.toUpperCase() : name)

export const unquoted = (name: string): Identifier => ({ name, key: name.toUpperCase() })
export const quoted = (name: string): Identifier => ({ name, key: name })

/** A name the way the model spells it, in quotes only if it needs them. */
export const written = (name: string): string => (isRegular(name) ? name : `"${name.replaceAll('"', '""')}"`)

const PART = /"((?:[^"]|"")+)"|([^".]+)/y

/** Splits `dataset.field` into its identifiers. Returns null if it isn't a reference. */
export function splitReference(text: string): Identifier[] | null {
  const parts: Identifier[] = []
  PART.lastIndex = 0
  for (;;) {
    const match = PART.exec(text)
    if (!match) return null
    if (match[1] !== undefined) parts.push(quoted(match[1].replaceAll('""', '"')))
    else if (isRegular(match[2])) parts.push(unquoted(match[2]))
    else return null
    const at = match.index + match[0].length
    if (at === text.length) return parts
    if (text[at] !== '.') return null
    PART.lastIndex = at + 1
  }
}

/** The closest of the candidates, if one is close enough to be a likely typo. */
export function closest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined
  let bestDistance = Math.max(2, Math.floor(name.length / 3)) + 1
  for (const candidate of candidates) {
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase(), bestDistance)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) >= limit) return limit
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return row[b.length]
}

/** Gives out names that don't clash with the ones already taken, ignoring case. */
export class FreshNames {
  private taken: Set<string>

  constructor(taken: Iterable<string> = []) {
    this.taken = new Set([...taken].map((name) => name.toLowerCase()))
  }

  take(wanted: string): string {
    let name = wanted
    for (let n = 2; this.taken.has(name.toLowerCase()); n++) name = `${wanted}_${n}`
    this.taken.add(name.toLowerCase())
    return name
  }
}
