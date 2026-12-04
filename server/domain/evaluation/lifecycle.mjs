import { AppError } from '../../http/errors.mjs'

export function assertDateRange(startTime, endTime) {
  const explicitZone = /(?:Z|[+-]\d{2}:\d{2})$/i
  const start = typeof startTime === 'string' && explicitZone.test(startTime) ? Date.parse(startTime) : NaN
  const end = typeof endTime === 'string' && explicitZone.test(endTime) ? Date.parse(endTime) : NaN
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new AppError('开始和结束时间必须包含时区，且结束时间晚于开始时间',400,'INVALID_DATE_RANGE')
  return {startTime:new Date(start).toISOString(),endTime:new Date(end).toISOString()}
}

export function assertWithinPeriod(startTime, endTime, period) {
  const range = assertDateRange(startTime,endTime)
  const parent = assertDateRange(period?.startTime ?? period?.start_time,period?.endTime ?? period?.end_time)
  if (Date.parse(range.startTime) < Date.parse(parent.startTime) || Date.parse(range.endTime) > Date.parse(parent.endTime)) throw new AppError('评价活动时间必须处于所属周期时间范围内',400,'ACTIVITY_OUTSIDE_PERIOD')
  return range
}

export function getActivityPhase(evaluation, now = Date.now()) {
  if (['terminated','archived'].includes(evaluation.status)) return evaluation.status
  const start = Date.parse(evaluation.startTime ?? evaluation.start_time)
  const end = Date.parse(evaluation.endTime ?? evaluation.end_time)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return 'invalid'
  if (now >= end) return 'ended'
  if (evaluation.status === 'disabled') return 'disabled'
  if (now < start) return 'upcoming'
  return 'active'
}

export const activityPhase = getActivityPhase
export const hasPublication = (evaluation) => Boolean(evaluation.publishedAt || ['published','withdrawn'].includes(evaluation.publicationState ?? evaluation.publicationStatus))
export const canAcceptScore = (evaluation, now = Date.now()) => getActivityPhase(evaluation,now) === 'active' && !hasPublication(evaluation)
export const canGenerateInvitation = (evaluation, now = Date.now()) => ['upcoming','active'].includes(getActivityPhase(evaluation,now)) && !hasPublication(evaluation)
export const canModifyRules = (evaluation, scoreCount = 0, now = Date.now()) => !scoreCount && ['upcoming','active','disabled'].includes(getActivityPhase(evaluation,now)) && !hasPublication(evaluation)
export const canPublish = (evaluation, now = Date.now()) => ['ended','terminated','archived'].includes(getActivityPhase(evaluation,now)) && !hasPublication(evaluation)
export const canArchive = (evaluation, now = Date.now()) => ['ended','terminated'].includes(getActivityPhase(evaluation,now))
export const canDelete = (evaluation, scoreCount = 0) => !scoreCount && evaluation.status !== 'archived' && !hasPublication(evaluation)
