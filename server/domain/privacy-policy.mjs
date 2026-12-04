import { AppError } from '../http/errors.mjs'

export const DEFAULT_MINIMUM_SAMPLE = 3
export function minimumSample(activity = {}) {
  const value = Number(activity.minSampleSize ?? activity.minimumSampleSize ?? DEFAULT_MINIMUM_SAMPLE)
  if (!Number.isInteger(value) || value < 3 || value > 100) throw new AppError('匿名样本门槛必须为 3-100 的整数',400,'INVALID_PRIVACY_POLICY')
  return value
}
export function publicationStatus(activity = {}) {
  return activity.publicationState || activity.publicationStatus || 'unpublished'
}
// All result surfaces consume the same immutable published projection. No live
// counts or rounded running means may be substituted for suppressed results.
export function suppressResult(item,reason) {
  return {...item,values:null,total:null,rank:null,suppressed:true,suppressionReason:reason}
}
export function resultActivity(activity) {
  return {
    id:activity.id,name:activity.name,code:activity.code,targetType:activity.targetType,
    periodId:activity.periodId,periodName:activity.periodName,teamId:activity.teamId,
    teamName:activity.teamName,departmentId:activity.departmentId,departmentName:activity.departmentName,
    status:activity.status,startTime:activity.startTime,endTime:activity.endTime,
    rounding:activity.rounding || 'one_decimal',scoringVersion:activity.scoringVersion,rulesSignature:activity.rulesSignature,
    minSampleSize:minimumSample(activity),publicationStatus:publicationStatus(activity),publishedAt:activity.publishedAt || null
  }
}

export function resultRow(item,rules) {
  return {id:item.id,targetType:item.targetType,name:item.name,status:item.status,
    genderLabel:item.genderLabel || '',departmentName:item.departmentName || '',teamName:item.teamName || '',position:item.position || '',
    ...(item.memberCount===undefined ? {} : {memberCount:item.memberCount}),reviewCount:item.reviewCount,
    rulesSignature:item.rulesSignature,suppressed:Boolean(item.suppressed),suppressionReason:item.suppressionReason || null,
    total:item.suppressed ? null : item.total,rank:item.suppressed ? null : item.rank,
    values:item.suppressed ? null : Object.fromEntries(rules.filter((rule)=>rule.enabled).map((rule)=>[rule.id,item.values?.[rule.id] ?? null]))}
}
