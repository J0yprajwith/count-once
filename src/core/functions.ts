// The functions of OSSIE_SQL_2026, and how to say each one in DuckDB.
//
// Most are spelled the same. The rest differ in name or, worse, in meaning: DuckDB's
// GREATEST skips NULLs and the spec's doesn't, so passing it through would quietly
// change an answer. A function that isn't here is refused rather than passed on.

export type Role = 'aggregate' | 'scalar' | 'window'

export interface FunctionInfo {
  role: Role
  /** Fewest and most arguments. */
  arity: [number, number]
  /** What an aggregate gives when there are no rows: COUNT gives 0, everything else NULL. */
  empty?: '0' | 'NULL'
  boolean?: boolean
  sql?: (args: string[]) => string
}

const many = Infinity
const aggregate = (arity: [number, number] = [1, 1], empty: '0' | 'NULL' = 'NULL', sql?: FunctionInfo['sql']): FunctionInfo => ({
  role: 'aggregate',
  arity,
  empty,
  sql,
})
const scalar = (low: number, high = low, sql?: FunctionInfo['sql']): FunctionInfo => ({ role: 'scalar', arity: [low, high], sql })
const test = (low: number, sql: FunctionInfo['sql']): FunctionInfo => ({ role: 'scalar', arity: [low, low], boolean: true, sql })
const window = (low: number, high = low): FunctionInfo => ({ role: 'window', arity: [low, high] })
const named = (name: string) => (args: string[]) => `${name}(${args.join(', ')})`

/** NULL if any argument is NULL, as SQL:2023 defines GREATEST and LEAST. */
const nullIfAnyIsNull = (name: string) => (args: string[]) =>
  `CASE WHEN ${args.map((a) => `(${a}) IS NULL`).join(' OR ')} THEN NULL ELSE ${name}(${args.join(', ')}) END`

export const FUNCTIONS: Record<string, FunctionInfo> = {
  SUM: aggregate(),
  COUNT: aggregate([1, 1], '0'),
  AVG: aggregate(),
  MIN: aggregate(),
  MAX: aggregate(),
  STDDEV: aggregate(),
  STDDEV_POP: aggregate(),
  STDDEV_SAMP: aggregate(),
  VARIANCE: aggregate(),
  VAR_POP: aggregate(),
  VAR_SAMP: aggregate(),
  MEDIAN: aggregate(),
  PERCENTILE_CONT: aggregate(),
  PERCENTILE_DISC: aggregate(),
  APPROX_COUNT_DISTINCT: aggregate([1, 1], '0'),
  APPROX_PERCENTILE: aggregate([2, 2], 'NULL', named('approx_quantile')),

  ROW_NUMBER: window(0),
  RANK: window(0),
  DENSE_RANK: window(0),
  NTILE: window(1),
  PERCENT_RANK: window(0),
  CUME_DIST: window(0),
  LAG: window(1, 3),
  LEAD: window(1, 3),
  FIRST_VALUE: window(1),
  LAST_VALUE: window(1),
  NTH_VALUE: window(2),

  YEAR: scalar(1),
  QUARTER: scalar(1),
  MONTH: scalar(1),
  DAY: scalar(1),
  DAYOFYEAR: scalar(1),
  HOUR: scalar(1),
  MINUTE: scalar(1),
  SECOND: scalar(1),
  TO_DATE: scalar(1, 1, ([x]) => `CAST(${x} AS DATE)`),
  TO_TIMESTAMP: scalar(1, 1, ([x]) => `CAST(${x} AS TIMESTAMP)`),

  CONCAT: scalar(1, many),
  LENGTH: scalar(1),
  LOWER: scalar(1),
  UPPER: scalar(1),
  TRIM: scalar(1),
  LTRIM: scalar(1),
  RTRIM: scalar(1),
  LEFT: scalar(2),
  RIGHT: scalar(2),
  SUBSTRING: scalar(2, 3),
  REPLACE: scalar(3),
  SPLIT_PART: scalar(3),
  CHARINDEX: scalar(2, 2, ([needle, hay]) => `strpos(${hay}, ${needle})`),
  CONTAINS: test(2, named('contains')),
  STARTSWITH: test(2, named('starts_with')),
  ENDSWITH: test(2, named('ends_with')),
  REGEXP_LIKE: test(2, named('regexp_matches')),
  REGEXP_EXTRACT: scalar(2),
  REGEXP_REPLACE: scalar(3, 3, (args) => `regexp_replace(${args.join(', ')}, 'g')`),
  REGEXP_COUNT: scalar(2, 2, (args) => `len(regexp_extract_all(${args.join(', ')}))`),

  ABS: scalar(1),
  ROUND: scalar(1, 2),
  FLOOR: scalar(1),
  CEIL: scalar(1),
  CEILING: scalar(1),
  TRUNC: scalar(1, 2),
  TRUNCATE: scalar(1, 2, named('trunc')),
  MOD: scalar(2),
  SIGN: scalar(1),
  POWER: scalar(2),
  SQRT: scalar(1),
  EXP: scalar(1),
  LN: scalar(1),
  LOG: scalar(2),
  LOG10: scalar(1),
  SIN: scalar(1),
  COS: scalar(1),
  TAN: scalar(1),
  ASIN: scalar(1),
  ACOS: scalar(1),
  ATAN: scalar(1),
  ATAN2: scalar(2),
  RADIANS: scalar(1),
  DEGREES: scalar(1),
  PI: scalar(0),
  GREATEST: scalar(1, many, nullIfAnyIsNull('greatest')),
  LEAST: scalar(1, many, nullIfAnyIsNull('least')),

  IF: scalar(3, 3, ([test, yes, no]) => `CASE WHEN ${test} THEN ${yes} ELSE ${no} END`),
  IFF: scalar(3, 3, ([test, yes, no]) => `CASE WHEN ${test} THEN ${yes} ELSE ${no} END`),
  NULLIF: scalar(2),
  COALESCE: scalar(1, many),
  IFNULL: scalar(2, 2, named('COALESCE')),
  NVL: scalar(2, 2, named('COALESCE')),
  NVL2: scalar(3, 3, ([x, there, missing]) => `CASE WHEN (${x}) IS NOT NULL THEN ${there} ELSE ${missing} END`),
  ZEROIFNULL: scalar(1, 1, ([x]) => `COALESCE(${x}, 0)`),
  NULLIFZERO: scalar(1, 1, ([x]) => `NULLIF(${x}, 0)`),

  // These take a date part, so sql.ts writes them.
  DATE_PART: scalar(2),
  DATE_TRUNC: scalar(2),
  DATEADD: scalar(3),
  DATEDIFF: scalar(3),
}

/** The functions that can give a value for NULL. Every other one gives NULL if any argument is NULL. */
export const ANSWERS_NULL = new Set(['CONCAT', 'NULLIF', 'COALESCE', 'IFNULL', 'NVL', 'NVL2', 'ZEROIFNULL', 'NULLIFZERO', 'IF', 'IFF', 'PI'])

/** AGG evaluates a metric inside another metric. It has its own rules, so it isn't in the table. */
export const isAgg = (name: string): boolean => name.toUpperCase() === 'AGG'
export const isMetricCall = (name: string): boolean => name.toUpperCase() === 'METRIC'

export const functionInfo = (name: string): FunctionInfo | undefined =>
  Object.hasOwn(FUNCTIONS, name.toUpperCase()) ? FUNCTIONS[name.toUpperCase()] : undefined

/** Parts for DATE_TRUNC, DATEADD and DATEDIFF. */
export const DATE_UNITS = ['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND']

/** Parts for EXTRACT and DATE_PART, with DuckDB's name for each. DAYOFWEEK counts from Monday = 1. */
export const DATE_PARTS: Record<string, string> = {
  YEAR: 'year',
  QUARTER: 'quarter',
  MONTH: 'month',
  WEEK: 'week',
  DAY: 'day',
  DAYOFWEEK: 'isodow',
  DAYOFYEAR: 'dayofyear',
  HOUR: 'hour',
  MINUTE: 'minute',
  SECOND: 'second',
  MILLISECOND: 'millisecond',
}

export const CAST_TYPES: Record<string, string> = {
  VARCHAR: 'VARCHAR',
  STRING: 'VARCHAR',
  INTEGER: 'INTEGER',
  INT: 'INTEGER',
  BIGINT: 'BIGINT',
  DECIMAL: 'DECIMAL',
  NUMERIC: 'DECIMAL',
  // DuckDB's own FLOAT keeps about seven digits, so 1234567.89 would become 1234567.875.
  FLOAT: 'DOUBLE',
  DOUBLE: 'DOUBLE',
  BOOLEAN: 'BOOLEAN',
  DATE: 'DATE',
  TIMESTAMP: 'TIMESTAMP',
  TIMESTAMP_NTZ: 'TIMESTAMP',
  TIME: 'TIME',
}
