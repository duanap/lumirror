import { createHash } from 'node:crypto'

// Include labels and disabled dimensions: differently named or scored dimensions
// must not silently become a continuous historical trend.
export function rulesSignature(rules, rounding = 'one_decimal') {
  const dimensions = rules.map((rule) => ({id:rule.id,name:rule.name,min:Number(rule.min),max:Number(rule.max),weight:Number(rule.weight),operation:rule.operation || 'add',enabled:Boolean(rule.enabled)}))
    .sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return createHash('sha256').update(JSON.stringify({version:1,rounding,dimensions})).digest('hex')
}
