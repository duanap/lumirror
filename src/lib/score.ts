import type { ScoreRule } from '../types'

// Public preview and the Node submission path use the same versioned calculator.
export { calculateScore } from '../../shared/scoring.mjs'

export function ruleFormula(rules: ScoreRule[]) {
  const enabled = rules.filter((rule) => rule.enabled)
  if (enabled.length && enabled.every((rule) => (rule.operation || 'add') === 'add' && Number(rule.weight) === 100)) return `等权平均：(${enabled.map((rule) => rule.name).join(' + ')}) / ${enabled.length}`
  return enabled.map((rule,index) => {
    const subtract = (rule.operation || 'add') === 'subtract'
    const prefix = subtract ? '− ' : index > 0 ? '+ ' : ''
    return `${prefix}${rule.name} ${rule.weight}%`
  }).join(' ')
}
