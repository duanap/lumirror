import { createHash } from 'node:crypto'
import { LEGACY_SCORING_VERSION, SCORING_VERSIONS } from '../../../shared/scoring.mjs'

// Include labels and disabled dimensions: differently named or scored dimensions
// must not silently become a continuous historical trend.
export function rulesSignature(rules, rounding = 'one_decimal', scoringVersion = LEGACY_SCORING_VERSION) {
  if (!SCORING_VERSIONS.includes(scoringVersion)) throw new TypeError('Unsupported scoring version')
  const dimensions = rules.map((rule) => ({id:rule.id,name:rule.name,min:Number(rule.min),max:Number(rule.max),weight:Number(rule.weight),operation:rule.operation || 'add',enabled:Boolean(rule.enabled)}))
    .sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const definition = scoringVersion === LEGACY_SCORING_VERSION
    ? {version:1,rounding,dimensions}
    : {version:2,scoringVersion,rounding,dimensions}
  return createHash('sha256').update(JSON.stringify(definition)).digest('hex')
}
