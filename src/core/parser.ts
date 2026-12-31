// A hand-written parser for OSSIE_SQL_2026, following core-spec/grammar/OssieExpression.g4.
//
// It only parses expressions: no SELECT, no subqueries. Which functions exist is not a
// question of syntax, so that is checked in functions.ts.
import { children, type Bound, type Call, type Expr, type Frame, type SortItem } from './ast.ts'
import { quoted, unquoted, written, type Identifier } from './names.ts'

export class SyntaxProblem extends Error {
  /** Where in the text the problem is, counted from 0. */
  at: number

  constructor(message: string, at: number) {
    super(message)
    this.at = at
  }
}

interface Token {
  type: 'number' | 'string' | 'word' | 'quoted' | 'symbol' | 'end'
  /** Words are in upper case here; `raw` has the original. */
  text: string
  raw: string
  at: number
}

// Words that can never be a name without quotes. The grammar's other keywords
// (DATE, ROWS, FIRST, ...) only mean something in one place and stay usable as names.
const RESERVED = new Set(
  `AND AS BETWEEN BY CASE CAST CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DISTINCT ELSE END EXTRACT FALSE FROM
   ILIKE IN IS LIKE NOT NULL OR ORDER THEN TRUE TRY_CAST WHEN WHERE`.split(/\s+/),
)

/** A name the way an expression can use it. A reserved word needs quotes, and in quotes the case counts. */
export const inExpression = (name: string): string => (RESERVED.has(name.toUpperCase()) ? `"${name.toUpperCase()}"` : written(name))

const TOKEN =
  /(?<space>\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/)|(?<number>(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)|(?<string>'(?:[^']|'')*')|(?<quoted>"(?:[^"]|"")+")|(?<word>[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*)|(?<symbol><>|!=|<=|>=|\|\||[=<>+\-*/%(),.])/uy

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex
    const match = TOKEN.exec(text)
    if (!match) {
      const rest = text.slice(at)
      if (rest.startsWith("'")) throw new SyntaxProblem('this text is missing its closing quote', at)
      if (rest.startsWith('""')) throw new SyntaxProblem('a name in quotes can’t be empty', at)
      if (rest.startsWith('"')) throw new SyntaxProblem('this name is missing its closing quote', at)
      throw new SyntaxProblem(`"${[...rest][0]}" doesn’t belong in an expression`, at)
    }
    const groups = match.groups!
    if (groups.space !== undefined) continue
    const type = (['number', 'string', 'quoted', 'word', 'symbol'] as const).find((t) => groups[t] !== undefined)!
    const raw = match[0]
    tokens.push({ type, raw, at, text: type === 'word' ? raw.toUpperCase() : raw })
  }
  tokens.push({ type: 'end', text: '', raw: '', at: text.length })
  return tokens
}

/** DuckDB stops at 1,000 levels too. Without a limit here, a longer chain of ORs or minus signs would crash whatever reads the tree next. */
const DEEPEST = 1000

/** What is wrong with an expression and where, with enough of the text to find it again. */
export const explainSyntax = ({ message, at }: SyntaxProblem, text: string): string =>
  `${message}, at character ${at + 1} of ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`

export function parseExpression(text: string): Expr {
  const whole = new Parser(tokenize(text)).whole()
  let level = [whole]
  for (let depth = 0; level.length; depth++) {
    if (depth === DEEPEST) throw new SyntaxProblem('this expression has too many parts inside each other', 0)
    level = level.flatMap(children)
  }
  return whole
}

class Parser {
  private tokens: Token[]
  private i = 0
  private depth = 0
  /** Where POSITION turned out to be an ordinary function, so that it isn't tried again. */
  private notPosition = new Set<number>()

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  whole(): Expr {
    const e = this.expr()
    if (this.now.type !== 'end') this.fail()
    return e
  }

  // Reading tokens

  private get now(): Token {
    return this.tokens[this.i]
  }

  private peek(offset = 1): Token {
    return this.tokens[Math.min(this.i + offset, this.tokens.length - 1)]
  }

  private fail(expected?: string): never {
    const { type, raw, at } = this.now
    const found = type === 'end' ? 'the end' : `"${raw}"`
    throw new SyntaxProblem(expected ? `expected ${expected}, found ${found}` : `didn’t expect ${found} here`, at)
  }

  private isWord(...words: string[]): boolean {
    return this.now.type === 'word' && words.includes(this.now.text)
  }

  private isSymbol(...symbols: string[]): boolean {
    return this.now.type === 'symbol' && symbols.includes(this.now.text)
  }

  private takeWord(...words: string[]): string | undefined {
    return this.isWord(...words) ? this.tokens[this.i++].text : undefined
  }

  private takeSymbol(...symbols: string[]): string | undefined {
    return this.isSymbol(...symbols) ? this.tokens[this.i++].text : undefined
  }

  private needWord(...words: string[]): string {
    return this.takeWord(...words) ?? this.fail(words.join(' or '))
  }

  private needSymbol(symbol: string): void {
    if (!this.takeSymbol(symbol)) this.fail(`"${symbol}"`)
  }

  // Yes-or-no expressions: OR, then AND, then NOT, then a single condition

  private expr(): Expr {
    this.deeper()
    let left = this.and()
    while (this.takeWord('OR')) left = { kind: 'or', left, right: this.and() }
    this.depth--
    return left
  }

  /** Deeply nested input would otherwise overflow the stack instead of failing politely. */
  private deeper(): void {
    if (++this.depth > 200) throw new SyntaxProblem('this expression is nested too deeply', this.now.at)
  }

  private and(): Expr {
    let left = this.not()
    while (this.takeWord('AND')) left = { kind: 'and', left, right: this.not() }
    return left
  }

  private not(): Expr {
    let nots = 0
    while (this.takeWord('NOT')) nots++
    let e = this.condition()
    while (nots-- > 0) e = { kind: 'not', of: e }
    return e
  }

  private condition(): Expr {
    const left = this.value()
    const op = this.takeSymbol('=', '<>', '!=', '<', '<=', '>', '>=')
    if (op) return { kind: 'compare', op: (op === '!=' ? '<>' : op) as '=', left, right: this.value() }

    if (this.takeWord('IS')) {
      const not = !!this.takeWord('NOT')
      if (this.takeWord('NULL')) return { kind: 'isNull', not, of: left }
      if (!this.takeWord('DISTINCT')) this.fail('NULL or DISTINCT FROM')
      this.needWord('FROM')
      return { kind: 'distinctFrom', not, left, right: this.value() }
    }

    const not = this.isWord('NOT') && ['BETWEEN', 'IN', 'LIKE', 'ILIKE'].includes(this.peek().text)
    if (not) this.i++
    if (this.takeWord('BETWEEN')) {
      const low = this.value()
      this.needWord('AND')
      return { kind: 'between', not, of: left, low, high: this.value() }
    }
    if (this.takeWord('IN')) {
      this.needSymbol('(')
      const list = this.list(() => this.value())
      this.needSymbol(')')
      return { kind: 'in', not, of: left, list }
    }
    const like = this.takeWord('LIKE', 'ILIKE')
    if (like) return { kind: 'like', not, ignoreCase: like === 'ILIKE', left, right: this.value() }
    return left
  }

  // Values: + - ||, then * / %, then a sign

  private value(): Expr {
    let left = this.product()
    for (;;) {
      const op = this.takeSymbol('+', '-', '||')
      if (!op) return left
      left = { kind: 'binary', op: op as '+', left, right: this.product() }
    }
  }

  private product(): Expr {
    let left = this.signed()
    for (;;) {
      const op = this.takeSymbol('*', '/', '%')
      if (!op) return left
      left = { kind: 'binary', op: op as '*', left, right: this.signed() }
    }
  }

  private signed(): Expr {
    const signs: ('+' | '-')[] = []
    for (let sign; (sign = this.takeSymbol('+', '-')); ) signs.push(sign as '+' | '-')
    let e = this.primary()
    while (signs.length) e = { kind: 'unary', op: signs.pop()!, of: e }
    return e
  }

  private primary(): Expr {
    const token = this.now
    if (token.type === 'number') {
      this.i++
      return { kind: 'number', text: token.text }
    }
    if (token.type === 'string') return { kind: 'string', value: this.string() }
    if (this.takeSymbol('(')) {
      const e = this.expr()
      this.needSymbol(')')
      return e
    }
    if (token.type === 'quoted') return this.nameOrCall()
    if (token.type !== 'word') this.fail('a value')

    if (this.takeWord('TRUE')) return { kind: 'boolean', value: true }
    if (this.takeWord('FALSE')) return { kind: 'boolean', value: false }
    if (this.takeWord('NULL')) return { kind: 'null' }
    if (this.takeWord('CASE')) return this.caseRest()
    const cast = this.takeWord('CAST', 'TRY_CAST')
    if (cast) return this.castRest(cast === 'TRY_CAST')
    if (this.takeWord('EXTRACT')) {
      this.needSymbol('(')
      const part = this.identifier().key.toUpperCase()
      this.needWord('FROM')
      const of = this.expr()
      this.needSymbol(')')
      return { kind: 'extract', part, of }
    }
    const what = this.takeWord('CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP')
    if (what) {
      if (this.takeSymbol('(')) this.needSymbol(')')
      return { kind: 'now', what: what as 'CURRENT_DATE' }
    }
    if (this.isWord('DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMP_NTZ') && this.peek().type === 'string') {
      const type = this.tokens[this.i++].text
      return { kind: 'typed', type, value: this.string() }
    }
    if (this.isWord('POSITION') && this.peek().text === '(' && !this.notPosition.has(this.i)) {
      const at = this.i
      const position = this.attempt(() => this.position())
      if (position) return position
      this.notPosition.add(at)
    }
    return this.nameOrCall()
  }

  private string(): string {
    return this.tokens[this.i++].raw.slice(1, -1).replaceAll("''", "'")
  }

  /** Tries to read something, and puts the tokens back if it isn't there. */
  private attempt<T>(read: () => T): T | undefined {
    const { i, depth } = this
    try {
      return read()
    } catch (problem) {
      if (!(problem instanceof SyntaxProblem)) throw problem
      // Too deep is too deep, however it is read.
      if (this.depth > 200) throw problem
      this.i = i
      this.depth = depth
      return undefined
    }
  }

  private position(): Expr {
    this.i++
    this.needSymbol('(')
    this.deeper()
    const needle = this.value()
    this.depth--
    this.needWord('IN')
    const hay = this.expr()
    this.needSymbol(')')
    return { kind: 'position', needle, hay }
  }

  private identifier(): Identifier {
    const token = this.now
    if (token.type === 'quoted') {
      this.i++
      return quoted(token.raw.slice(1, -1).replaceAll('""', '"'))
    }
    if (token.type !== 'word' || RESERVED.has(token.text)) this.fail('a name')
    this.i++
    return unquoted(token.raw)
  }

  private nameOrCall(): Expr {
    const first = this.identifier()
    if (this.takeSymbol('(')) return this.callRest(first.key)
    const parts = [first]
    while (this.takeSymbol('.')) parts.push(this.identifier())
    return { kind: 'ref', parts }
  }

  private list<T>(item: () => T): T[] {
    const items = [item()]
    while (this.takeSymbol(',')) items.push(item())
    return items
  }

  private callRest(name: string): Call {
    const call: Call = { kind: 'call', name, star: false, distinct: false, args: [] }
    if (this.takeSymbol('*')) call.star = true
    else if (this.takeWord('DISTINCT')) {
      call.distinct = true
      call.args = this.list(() => this.expr())
    } else if (!this.isSymbol(')')) call.args = this.list(() => this.expr())
    this.needSymbol(')')

    if (this.takeWord('WITHIN')) {
      this.needWord('GROUP')
      this.needSymbol('(')
      call.withinGroup = this.orderBy()
      this.needSymbol(')')
    }
    if (this.takeWord('FILTER')) {
      this.needSymbol('(')
      this.needWord('WHERE')
      call.filter = this.expr()
      this.needSymbol(')')
    }
    if (this.takeWord('OVER')) call.over = this.over()
    return call
  }

  private orderBy(): SortItem[] {
    this.needWord('ORDER')
    this.needWord('BY')
    return this.list(() => {
      const of = this.expr()
      const descending = this.takeWord('ASC', 'DESC') === 'DESC'
      const nulls = this.takeWord('NULLS') ? (this.needWord('FIRST', 'LAST') as 'FIRST') : undefined
      return { of, descending, nulls }
    })
  }

  private over(): NonNullable<Call['over']> {
    this.needSymbol('(')
    let partitionBy: Expr[] = []
    if (this.isWord('PARTITION')) {
      this.i++
      this.needWord('BY')
      partitionBy = this.list(() => this.expr())
    }
    const orderBy = this.isWord('ORDER') ? this.orderBy() : []
    const frame = this.isWord('ROWS', 'RANGE') ? this.frame() : undefined
    this.needSymbol(')')
    return { partitionBy, orderBy, frame }
  }

  private frame(): Frame {
    const unit = this.needWord('ROWS', 'RANGE') as 'ROWS'
    if (!this.takeWord('BETWEEN')) return { unit, from: this.bound() }
    const from = this.bound()
    this.needWord('AND')
    return { unit, from, to: this.bound() }
  }

  private bound(): Bound {
    if (this.isWord('CURRENT') && this.peek().text === 'ROW') {
      this.i += 2
      return { kind: 'current' }
    }
    if (this.isWord('UNBOUNDED') && ['PRECEDING', 'FOLLOWING'].includes(this.peek().text)) {
      this.i++
      return { kind: 'unbounded', direction: this.needWord('PRECEDING', 'FOLLOWING') as 'PRECEDING' }
    }
    const offset = this.expr()
    return { kind: 'offset', offset, direction: this.needWord('PRECEDING', 'FOLLOWING') as 'PRECEDING' }
  }

  private caseRest(): Expr {
    const operand = this.isWord('WHEN') ? undefined : this.expr()
    const whens: { when: Expr; then: Expr }[] = []
    do {
      this.needWord('WHEN')
      const when = this.expr()
      this.needWord('THEN')
      whens.push({ when, then: this.expr() })
    } while (this.isWord('WHEN'))
    const otherwise = this.takeWord('ELSE') ? this.expr() : undefined
    this.needWord('END')
    return { kind: 'case', operand, whens, otherwise }
  }

  private castRest(safe: boolean): Expr {
    this.needSymbol('(')
    const of = this.expr()
    this.needWord('AS')
    const type = this.identifier().key.toUpperCase()
    const args: string[] = []
    if (this.takeSymbol('(')) {
      const number = () => {
        if (this.now.type !== 'number') this.fail('a number')
        return this.tokens[this.i++].text
      }
      args.push(number())
      if (this.takeSymbol(',')) args.push(number())
      this.needSymbol(')')
    }
    this.needSymbol(')')
    return { kind: 'cast', safe, of, type, args }
  }
}
