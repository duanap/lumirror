export interface ScoreRule {
  id: string
  name: string
  min: number
  max: number
  weight: number
  operation: 'add' | 'subtract'
  enabled: boolean
}

export interface Employee {
  id: string
  name: string
  gender: 'male' | 'female' | 'unknown'
  departmentId: string
  departmentName?: string
  teamId: string
  teamName?: string
  position: string
  status: 'active' | 'inactive'
  avatar?: string
  tagIds?: string[]
  tags?: MemberTag[]
}

export interface MemberTag {
  id: string
  name: string
  memberCount?: number
  createdAt?: string
  updatedAt?: string
}

export interface EvaluationTarget {
  id: string
  name: string
  targetType: 'employee' | 'team'
  departmentId: string
  departmentName?: string
  teamId?: string
  teamName?: string
  gender?: 'male' | 'female' | 'unknown'
  position?: string
  status?: 'active' | 'inactive'
  avatar?: string
  memberCount?: number
}

export type BackendRole = 'admin' | 'team_leader' | 'leader' | 'member'

export interface BackendUser {
  id: string
  username: string
  displayName: string
  role: BackendRole
  roleLabel: string
  status: 'active' | 'inactive'
  teamId?: string
  departmentId?: string
  employeeId?: string
  permissions: string[]
  mustChangePassword?: boolean
}

export interface EvaluationTask {
  id: string
  targetType: 'employee' | 'team'
  target: EvaluationTarget
  evaluation: { id: string; name: string; code: string; teamName: string }
  rules: ScoreRule[]
  rounding: 'round' | 'one_decimal' | 'floor'
  scoringVersion?: 'legacy-float-v1' | 'integer-weight-v1'
  remaining: number
  timed?: boolean
  expiresAt?: string | null
  ruleSignature?: string
  rulesSignature?: string
}

export interface ApiResult<T = unknown> {
  success: boolean
  data?: T
  message?: string
  token?: string
  user?: BackendUser
  evaluation?: Record<string, unknown>
  remaining?: number
  timed?: boolean
  expiresAt?: string | null
}

export type PublicationStatus = 'unpublished' | 'published' | 'withdrawn'

export interface ActivitySummary {
  id: string
  name: string
  targetType: 'employee' | 'team'
  status: string
  lifecycleStatus?: string
  publicationStatus?: PublicationStatus
  publishedAt?: string
  minSampleSize?: number
  minimumSampleSize?: number
  scoreCount?: number
  canDelete?: boolean
}

export interface PublishedResultRow {
  id: string
  name: string
  departmentName?: string
  teamName?: string
  position?: string
  genderLabel?: string
  memberCount?: number
  rank: number | null
  reviewCount: number | null
  total: number | null
  values: Record<string, number> | null
  suppressed?: boolean
  suppressionReason?: string
}

export interface ResultsResponse {
  items: PublishedResultRow[]
  activities: ActivitySummary[]
  activity: ActivitySummary | null
  rules: ScoreRule[]
  targetType: 'employee' | 'team'
  publicationStatus?: PublicationStatus
  minimumSampleSize?: number
  publicationId?: string
  canPublish?: boolean
  canWithdraw?: boolean
  total: number
  limit: number
  offset: number
}
