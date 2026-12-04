export interface ScoringRule {
  id: string
  min: number
  max: number
  weight: number
  operation?: 'add' | 'subtract'
  enabled: boolean
}
export type ScoringVersion = 'legacy-float-v1' | 'integer-weight-v1'
export const LEGACY_SCORING_VERSION: ScoringVersion
export const CURRENT_SCORING_VERSION: ScoringVersion
export const SCORING_VERSIONS: readonly ScoringVersion[]
export const ROUNDING_MODES: readonly string[]
export function calculateScore(values: Record<string, number | undefined>, rules: ScoringRule[], rounding?: string, scoringVersion?: ScoringVersion): number | null
