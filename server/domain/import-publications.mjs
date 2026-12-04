import { averageScore, AGGREGATION_VERSION } from './aggregate-score.mjs'
import { AppError } from '../http/errors.mjs'
import { rulesSignature } from './evaluation/rules-signature.mjs'
import { prepareScoreRules } from './score-rules.mjs'
import { minimumSample, resultActivity, resultRow } from './privacy-policy.mjs'

const fail=(message)=>{throw new AppError(message,400,'IMPORT_INVALID_PUBLICATION')}
const plain=(value)=>value!==null && typeof value==='object' && !Array.isArray(value)
export function validateImportedPublications(data) {
  const publications=data.publications || [],results=data.publishedResults || [],grants=data.historicalAccessGrants || []
  if (!Array.isArray(publications) || publications.length>1000 || !Array.isArray(results) || results.length>200000 || !Array.isArray(grants) || grants.length>10000) fail('Invalid publication collections')
  const activities=new Map(data.evaluationCodes.map((item)=>[item.id,item])),tasks=new Map(data.tasks.map((item)=>[item.id,item])),verifies=new Map(data.verifyCodes.map((item)=>[item.id,item]))
  const published=new Map(),targetResults=new Map(),scoreGroups=new Map(),scoredTargets=new Map(),resultGroups=new Map()
  for (const score of data.scores) {
    const key=JSON.stringify([score.evaluationCodeId,score.targetType,score.targetId])
    if (!scoreGroups.has(key)) scoreGroups.set(key,[])
    scoreGroups.get(key).push(score)
    if (!scoredTargets.has(score.evaluationCodeId)) scoredTargets.set(score.evaluationCodeId,new Set())
    scoredTargets.get(score.evaluationCodeId).add(score.targetId)
  }
  for (const item of publications) {
    if (!plain(item) || !plain(item.snapshot) || !plain(item.snapshot.activity)) fail('Invalid publication object')
    const activity=activities.get(item.evaluationId),snapshot=item.snapshot
    if (!activity || published.has(item.evaluationId) || !['published','withdrawn'].includes(item.state) || !Number.isFinite(Date.parse(item.publishedAt)) || !snapshot?.activity || snapshot.activity.id!==activity.id || !Array.isArray(snapshot.rules)) fail('Invalid publication identity or state')
    if (snapshot.aggregationVersion && snapshot.aggregationVersion!==AGGREGATION_VERSION) fail('Unsupported publication aggregation version')
    if (snapshot.activity.scoringVersion !== activity.scoringVersion) fail('Publication scoring version does not match activity')
    const signature=rulesSignature(activity.rules,activity.rounding || 'one_decimal',activity.scoringVersion)
    if (snapshot.signature!==signature || rulesSignature(prepareScoreRules(snapshot.rules),snapshot.activity.rounding || 'one_decimal',snapshot.activity.scoringVersion)!==signature || snapshot.minimumSampleSize!==minimumSample(activity)) fail('Publication scoring rules or privacy policy do not match')
    if (Date.parse(item.publishedAt)<Date.parse(activity.terminatedAt || activity.endTime)) fail('Publication predates activity close')
    if ((activity.publicationState || activity.publicationStatus)!==item.state || activity.publishedAt!==item.publishedAt) fail('Publication metadata do not match activity')
    published.set(item.evaluationId,item)
  }
  for (const activity of activities.values()) if ((activity.publishedAt || ['published','withdrawn'].includes(activity.publicationState)) && !published.has(activity.id)) fail('Published activity is missing its frozen snapshot')
  for (const item of results) {
    if (!plain(item)) fail('Invalid published result object')
    const publication=published.get(item.evaluationId),key=JSON.stringify([item.evaluationId,item.targetType,item.targetId])
    if (!publication || !['employee','team'].includes(item.targetType) || item.id!==item.targetId || targetResults.has(key)) fail('Invalid or duplicate published target')
    const activity=activities.get(item.evaluationId)
    const targets=item.targetType==='team' ? activity.targetTeamIds || [] : activity.targetEmployeeIds || []
    const scores=scoreGroups.get(key) || []
    if (!targets.includes(item.targetId) && !scores.length) fail('Publication includes an unrelated target')
    const reviewers=new Set(scores.map((score)=>{const verify=verifies.get(tasks.get(score.taskId)?.verifyCodeId);return verify?.participantEmployeeId ? `employee:${verify.participantEmployeeId}` : `invite:${verify?.id}`}))
    const enough=reviewers.size>=publication.snapshot.minimumSampleSize && reviewers.size===scores.length
    if (item.reviewCount!==reviewers.size || item.rulesSignature!==publication.snapshot.signature) fail('Invalid publication sample or rule signature')
    if (!enough) {
      if (!item.suppressed || item.total!==null || item.values!==null || item.rank!==null) fail('Insufficient samples must remain suppressed')
    } else {
      const enabled=activity.rules.filter((rule)=>rule.enabled)
      if (item.suppressed || item.total!==averageScore(scores.map((score)=>score.total)) || !item.values || Object.keys(item.values).length!==enabled.length) fail('Published average does not match scores')
      for (const rule of enabled) if (item.values[rule.id]!==averageScore(scores.map((score)=>score.values[rule.id]))) fail('Published dimension does not match scores')
    }
    targetResults.set(key,item)
    if (!resultGroups.has(item.evaluationId)) resultGroups.set(item.evaluationId,[])
    resultGroups.get(item.evaluationId).push(item)
  }
  for (const [id,publication] of published) {
    const activity=activities.get(id),type=activity.targetType==='team' ? 'team' : 'employee'
    const ids=new Set(type==='team' ? activity.targetTeamIds : activity.targetEmployeeIds)
    for (const targetId of scoredTargets.get(id) || []) ids.add(targetId)
    for (const targetId of ids) if (!targetResults.has(JSON.stringify([id,type,targetId]))) fail('Frozen publication is missing a target')
    const ranked=(resultGroups.get(id) || []).filter((item)=>!item.suppressed).sort((a,b)=>b.total-a.total || a.id.localeCompare(b.id))
    ranked.forEach((item,index)=>{if (item.rank!==index+1) fail('Published ranking is inconsistent')})
  }
  const users=new Set(data.users.map((item)=>item.id)),grantKeys=new Set()
  for (const grant of grants) {
    if (!plain(grant)) fail('Invalid historical access object')
    const key=JSON.stringify([grant.evaluation_id,grant.user_id])
    if (!activities.has(grant.evaluation_id) || !users.has(grant.user_id) || grantKeys.has(key) || !Number.isFinite(Date.parse(grant.created_at)) || typeof grant.reason!=='string' || grant.reason.length<5 || grant.reason.length>500) fail('Invalid historical access grant')
    grantKeys.add(key)
  }
  data.publications=publications.map((item)=>({evaluationId:item.evaluationId,state:item.state,publishedAt:item.publishedAt,snapshot:{aggregationVersion:AGGREGATION_VERSION,activity:resultActivity(item.snapshot.activity),rules:activities.get(item.evaluationId).rules,minimumSampleSize:item.snapshot.minimumSampleSize,signature:item.snapshot.signature,createdAt:item.snapshot.createdAt}}))
  data.publishedResults=results.map((item)=>({evaluationId:item.evaluationId,targetId:item.targetId,...resultRow(item,activities.get(item.evaluationId).rules)}))
  data.historicalAccessGrants=grants.map((item)=>({evaluation_id:item.evaluation_id,user_id:item.user_id,created_at:item.created_at,actor_id:String(item.actor_id || ''),reason:item.reason}))
  return data
}
