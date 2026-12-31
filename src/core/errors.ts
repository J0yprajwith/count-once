// The ways a query can be refused, in the order the spec checks them
// (core-spec/wide_table_semantics.md, section 8).

export const REFUSALS = {
  E_INVALID_QUERY: 'The question isn’t written correctly.',
  E_DEFERRED_MULTIPLE_FILTERS: 'Only one filter is allowed for now.',
  E_EMPTY_AGGREGATION_QUERY: 'Nothing was asked for.',
  E_NAME_NOT_FOUND: 'The model has nothing by that name.',
  E_METRIC_IN_DIMENSIONS: 'You can’t split by a total.',
  E_FIELD_IN_METRICS: 'You can’t add up a plain field.',
  E_AGGREGATE_IN_WHERE: 'A filter looks at one row at a time, so it can’t use a total.',
  E_WINDOW_IN_WHERE: 'A filter looks at one row at a time, so it can’t use a window function.',
  E_CROSS_DATASET_FILTER: 'A filter can only look at one dataset.',
  E_UNAGGREGATED_FINER_GRAIN_REFERENCE: 'This metric mixes a total with a single row’s value.',
  E_DEFERRED_WINDOWED_METRIC: 'Running totals and rankings aren’t in this version of the spec.',
  E_AMBIGUOUS_MEASURE_GRAIN: 'It isn’t clear which rows this total should count.',
  E_NO_PATH: 'These can’t be split that way.',
  E_PARTIAL_DIMENSION_REACHABILITY: 'Only some of these totals can be split that way.',
  E_NO_ANCHOR: 'These fields aren’t connected without a total between them.',
  E_UNSUPPORTED_FILTER_PATH: 'The filter doesn’t apply to everything you asked for.',
  E_AMBIGUOUS_PATH: 'There is more than one way to connect these.',
  E_UNSUPPORTED_QUERY: 'Count Once can’t answer this yet.',
  // Not in section 8: it belongs to the JSON form of the result (section 3.8.2).
  E_NAME_COLLISION: 'Two columns would have the same name.',
} as const

export type RefusalCode = keyof typeof REFUSALS

/** Raised instead of an answer that might be wrong. */
export class Refusal extends Error {
  code: RefusalCode
  /** What to do about it, if there is something. */
  remedy?: string

  constructor(code: RefusalCode, detail: string, remedy?: string) {
    super(detail)
    this.name = 'Refusal'
    this.code = code
    this.remedy = remedy
  }
}
