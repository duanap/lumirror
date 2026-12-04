export const ROUNDING_MODES = Object.freeze(['round','floor','one_decimal'])
export const LEGACY_SCORING_VERSION = 'legacy-float-v1'
export const CURRENT_SCORING_VERSION = 'integer-weight-v1'
export const SCORING_VERSIONS = Object.freeze([LEGACY_SCORING_VERSION,CURRENT_SCORING_VERSION])

export function calculateScore(values, rules, rounding = 'round', scoringVersion = LEGACY_SCORING_VERSION) {
  if (!SCORING_VERSIONS.includes(scoringVersion)) return null
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Array.isArray(rules) || !ROUNDING_MODES.includes(rounding)) return null
  const enabled = rules.filter((rule) => rule.enabled)
  if (!enabled.length) return null
  for (const rule of enabled) {
    const value = values[rule.id]
    if (!Object.hasOwn(values,rule.id) || !Number.isInteger(value) || value < rule.min || value > rule.max) return null
    if (!Number.isInteger(Number(rule.weight)) || Number(rule.weight) < 0 || Number(rule.weight) > 100 || !['add','subtract'].includes(rule.operation || 'add')) return null
  }
  const equalAverage = enabled.every((rule) => (rule.operation || 'add') === 'add' && Number(rule.weight) === 100)
  const netWeight = enabled.reduce((sum,rule) => sum + ((rule.operation || 'add') === 'subtract' ? -1 : 1) * Number(rule.weight),0)
  if (!equalAverage && netWeight !== 100) return null
  if (scoringVersion === CURRENT_SCORING_VERSION) {
    // Inputs are bounded integers. Sum the exact numerator before dividing once;
    // per-dimension floating point division can turn 16.85 into 16.849999999999998.
    if (enabled.length > 12 || enabled.some((rule) => !Number.isInteger(rule.min) || !Number.isInteger(rule.max) || rule.min < 0 || rule.max > 99 || rule.min >= rule.max)) return null
    const numerator = enabled.reduce((sum,rule) => sum + values[rule.id] * (equalAverage ? 1 : ((rule.operation || 'add') === 'subtract' ? -1 : 1) * Number(rule.weight)),0)
    const denominator = equalAverage ? enabled.length : 100
    if (!Number.isSafeInteger(numerator)) return null
    if (rounding === 'one_decimal') return Math.round(numerator * 10 / denominator) / 10
    return rounding === 'floor' ? Math.floor(numerator / denominator) : Math.round(numerator / denominator)
  }
  // Unversioned historical activities retain their original arithmetic. Never
  // recalculate stored scores or silently change an in-progress activity.
  const result = equalAverage
    ? enabled.reduce((sum,rule) => sum+values[rule.id],0)/enabled.length
    : enabled.reduce((sum,rule) => sum+((rule.operation || 'add') === 'subtract' ? -1 : 1)*values[rule.id]*Number(rule.weight)/100,0)
  if (!Number.isFinite(result)) return null
  if (rounding === 'one_decimal') return Math.round(result*10)/10
  return rounding === 'floor' ? Math.floor(result) : Math.round(result)
}
