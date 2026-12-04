import { randomInt } from 'node:crypto'
import { AppError } from '../http/errors.mjs'
import { prepareScoreRules } from './score-rules.mjs'
import { ROUNDING_MODES, SCORING_VERSIONS, LEGACY_SCORING_VERSION, calculateScore } from '../../shared/scoring.mjs'
import { assertDateRange, assertWithinPeriod, getActivityPhase } from './evaluation/lifecycle.mjs'
import { rulesSignature } from './evaluation/rules-signature.mjs'
import { CREDENTIAL_VERSION, progressState } from '../security/credentials.mjs'

const limits = Object.freeze({departments:1000,teams:1000,employees:5000,memberTags:1000,periods:1000,evaluationCodes:1000,verifyCodes:50000,tasks:200000,scores:200000,timedInvites:50000,logs:50000})
const fail = (message, code = 'IMPORT_INVALID') => { throw new AppError(message,400,code) }
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const unique = (value) => [...new Set((Array.isArray(value) ? value : []).map(String))]
const time = (value) => typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value))
const targetType = (item) => item.targetType === 'team' || item.targetTeamId ? 'team' : 'employee'
const targetId = (item) => String(item.targetId || (targetType(item) === 'team' ? item.targetTeamId : item.targetEmployeeId) || '')

function organizationSnapshot(input, requireRef, {target = false} = {}) {
  if (!plain(input)) fail('Invalid historical organization snapshot')
  const fields = {teamId:128,departmentId:128,teamName:100,departmentName:100,...(target ? {targetType:8,targetId:128,targetName:100} : {})}
  for (const [key,max] of Object.entries(fields)) if (typeof input[key] !== 'string' || input[key].length > max || ((key.endsWith('Id') || key === 'targetType') && !input[key])) fail(`Invalid historical organization ${key}`)
  requireRef('teams',input.teamId,'historical target team')
  requireRef('departments',input.departmentId,'historical target department')
  const output = Object.fromEntries(Object.keys(fields).map((key) => [key,input[key]]))
  if (input.capturedAt !== undefined) {
    if (!time(input.capturedAt)) fail('Invalid historical organization capture time')
    output.capturedAt = input.capturedAt
  }
  for (const key of ['source','historicalAccuracy']) if (input[key] !== undefined) {
    if (typeof input[key] !== 'string' || input[key].length > 100) fail(`Invalid historical organization ${key}`)
    output[key] = input[key]
  }
  return output
}

// Validate all cross-collection relationships before the destructive replacement transaction.
// Account credentials are intentionally taken from the current database, never from an upload.
export function prepareImportSnapshot(input, currentUsers) {
  if (!plain(input)) fail('导入数据必须是 JSON 对象')
  if (input.restorable === false || input.format === 'lumirror-statistics-v1') fail('统计报告不是备份，不能用于恢复','NOT_A_BACKUP')
  const version = Number(input.version || 1)
  if (!Number.isInteger(version) || version < 1 || version > 5 || Number(input.schemaVersion || 0) > 5) fail('备份版本不受支持','UNSUPPORTED_BACKUP_VERSION')
  const data = structuredClone(input)
  const maps = {}
  for (const [key,max] of Object.entries(limits)) {
    if (data[key] === undefined && ['memberTags','timedInvites','logs'].includes(key)) data[key] = []
    if (!Array.isArray(data[key])) fail(`Missing ${key} array`)
    if (data[key].length > max) throw new AppError(`${key} exceeds import limit`,413,'IMPORT_TOO_LARGE')
    const map = new Map()
    for (const item of data[key]) {
      if (!plain(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 128 || map.has(item.id)) fail(`Invalid or duplicate ${key} id`)
      map.set(item.id,item)
    }
    maps[key] = map
  }
  const requireRef = (key,id,label) => { if (!maps[key].has(id)) fail(`Invalid ${label} reference`) }
  for (const collection of ['departments','teams','employees']) for (const item of data[collection]) {
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > (collection === 'employees' ? 80 : 100)) fail(`Invalid ${collection} name`)
    if (!['active','inactive'].includes(item.status)) fail(`Invalid ${collection} status`)
  }
  for (const team of data.teams) requireRef('departments',team.departmentId,'team department')
  const tagNames = new Set()
  for (const tag of data.memberTags) {
    tag.name = String(tag.name || '').trim().replace(/\s+/g,' ')
    const key = tag.name.toLocaleLowerCase('zh-CN')
    if (!tag.name || tag.name.length > 20 || tagNames.has(key)) fail('Invalid or duplicate member tag name')
    tagNames.add(key)
  }
  for (const employee of data.employees) {
    requireRef('teams',employee.teamId,'employee team')
    requireRef('departments',employee.departmentId,'employee department')
    if (maps.teams.get(employee.teamId).departmentId !== employee.departmentId) fail('Employee team and department are inconsistent')
    delete employee.phone
    delete employee.employeeNo
    employee.tagIds = unique(employee.tagIds)
    for (const id of employee.tagIds) requireRef('memberTags',id,'employee tag')
  }
  for (const period of data.periods) {
    assertDateRange(period.startTime,period.endTime)
    if (!['active','inactive'].includes(period.status) || !String(period.name || '').trim()) fail('Invalid period name or status')
  }
  const linkCodes = new Set()
  const evaluationCodes = new Set()
  for (const evaluation of data.evaluationCodes) {
    requireRef('teams',evaluation.teamId,'evaluation team')
    requireRef('departments',evaluation.departmentId,'evaluation department')
    requireRef('periods',evaluation.periodId,'evaluation period')
    const period = maps.periods.get(evaluation.periodId)
    assertWithinPeriod(evaluation.startTime,evaluation.endTime,period)
    if (period.status === 'inactive' && ['active','upcoming','disabled'].includes(getActivityPhase(evaluation))) fail('Inactive period has an open evaluation')
    const owner = evaluation.organizationSnapshot === undefined ? undefined : organizationSnapshot(evaluation.organizationSnapshot,requireRef)
    if (owner && (owner.teamId !== evaluation.teamId || owner.departmentId !== evaluation.departmentId)) fail('Historical evaluation ownership is inconsistent')
    if (owner) evaluation.organizationSnapshot = owner
    if (!owner && maps.teams.get(evaluation.teamId).departmentId !== evaluation.departmentId) fail('Evaluation team and department differ without a historical ownership snapshot')
    if (!evaluation.code || evaluationCodes.has(evaluation.code)) fail('Invalid or duplicate evaluation code')
    evaluationCodes.add(evaluation.code)
    if (!evaluation.linkCode) {
      do { evaluation.linkCode = Array.from({length:8},() => randomInt(10)).join('') } while (linkCodes.has(evaluation.linkCode))
    }
    if (linkCodes.has(evaluation.linkCode)) fail('Duplicate invitation link')
    linkCodes.add(evaluation.linkCode)
    if (!['active','disabled','terminated','archived'].includes(evaluation.status || 'active')) fail('Invalid evaluation status')
    if (evaluation.status === 'terminated' && !time(evaluation.terminatedAt)) fail('Terminated evaluation is missing its termination time')
    if (evaluation.minSampleSize !== undefined && (!Number.isInteger(evaluation.minSampleSize) || evaluation.minSampleSize < 3 || evaluation.minSampleSize > 100)) fail('Invalid privacy sample threshold')
    evaluation.minSampleSize ??= 3
    if (evaluation.targetType !== undefined && !['employee','team'].includes(evaluation.targetType)) fail('Invalid evaluation target type')
    evaluation.targetType = evaluation.targetType === 'team' ? 'team' : 'employee'
    evaluation.rules = prepareScoreRules(evaluation.rules)
    evaluation.rounding ||= 'one_decimal'
    if (!ROUNDING_MODES.includes(evaluation.rounding)) fail('Invalid rounding mode')
    if (!SCORING_VERSIONS.includes(evaluation.scoringVersion === undefined ? LEGACY_SCORING_VERSION : evaluation.scoringVersion)) fail('Unsupported scoring version','IMPORT_SCORING_VERSION')
    const signature = rulesSignature(evaluation.rules,evaluation.rounding,evaluation.scoringVersion)
    if (evaluation.rulesSignature && evaluation.rulesSignature !== signature) fail('Evaluation scoring signature does not match historical rules','IMPORT_RULE_MISMATCH')
    if (evaluation.ruleVersion !== undefined && (!Number.isInteger(evaluation.ruleVersion) || evaluation.ruleVersion < 1)) fail('Invalid rule version')
    evaluation.rulesSignature = signature
    evaluation.ruleVersion ??= 1
    evaluation.targetEmployeeIds = unique(evaluation.targetEmployeeIds)
    evaluation.targetTeamIds = unique(evaluation.targetTeamIds)
    evaluation.participantEmployeeIds = unique(evaluation.participantEmployeeIds)
    for (const id of evaluation.targetEmployeeIds) requireRef('employees',id,'evaluation target employee')
    for (const id of evaluation.targetTeamIds) requireRef('teams',id,'evaluation target team')
    for (const id of evaluation.participantEmployeeIds) requireRef('employees',id,'evaluation participant')
    if (evaluation.targetOrganizationSnapshots !== undefined) {
      const targets = evaluation.targetType === 'team' ? evaluation.targetTeamIds : evaluation.targetEmployeeIds
      if (!Array.isArray(evaluation.targetOrganizationSnapshots) || evaluation.targetOrganizationSnapshots.length > targets.length) fail('Invalid historical target organization collection')
      const seen = new Set()
      evaluation.targetOrganizationSnapshots = evaluation.targetOrganizationSnapshots.map((raw) => {
        const snapshot = organizationSnapshot(raw,requireRef,{target:true})
        if (snapshot.targetType !== evaluation.targetType || !targets.includes(snapshot.targetId) || seen.has(snapshot.targetId)) fail('Historical target snapshot is duplicate or outside its evaluation')
        if (snapshot.targetType === 'team' && snapshot.teamId !== snapshot.targetId) fail('Historical team target identity is inconsistent')
        seen.add(snapshot.targetId)
        return snapshot
      })
    }
  }
  const verifyHashes = new Set()
  for (const verify of data.verifyCodes) {
    requireRef('evaluationCodes',verify.evaluationCodeId,'verification evaluation')
    if (verify.participantEmployeeId) requireRef('employees',verify.participantEmployeeId,'verification participant')
    if (!/^[a-f0-9]{64}$/i.test(verify.codeHash || '') || !/^[a-f0-9]{64}$/i.test(verify.codeFingerprint || '')) fail('邀请码哈希缺失或已脱敏','NOT_A_BACKUP')
    if (verify.credentialVersion !== undefined && verify.credentialVersion !== CREDENTIAL_VERSION) fail('Unsupported invitation credential version')
    if (verify.accessStatus !== undefined && !['enabled','locked','disabled'].includes(verify.accessStatus)) fail('Invalid invitation access status')
    if (!['unused','in_progress','completed','no_tasks','locked','disabled'].includes(verify.status)) fail('Invalid invitation status')
    if (verify.evaluatorHash !== undefined && !/^[a-f0-9]{64}$/i.test(verify.evaluatorHash)) fail('Invalid invitation evaluator identifier')
    const key = `${verify.evaluationCodeId}:${verify.codeHash}`
    if (verifyHashes.has(key)) fail('Duplicate verification hash')
    verifyHashes.add(key)
    // A legacy full backup may contain a plaintext code; never persist it on import.
    const suffix = String(verify.suffix || verify.code || '').slice(-2)
    delete verify.code
    verify.codeMask = suffix ? `****${suffix}` : '******'
    verify.participantEmployeeId ||= ''
  }
  const progress = new Map()
  const taskTargets = new Set()
  for (const task of data.tasks) {
    requireRef('evaluationCodes',task.evaluationCodeId,'task evaluation')
    requireRef('verifyCodes',task.verifyCodeId,'task verification')
    if (maps.verifyCodes.get(task.verifyCodeId).evaluationCodeId !== task.evaluationCodeId) fail('Task crosses evaluation boundary')
    if (task.targetType !== undefined && !['employee','team'].includes(task.targetType)) fail('Invalid task target type')
    task.targetType = targetType(task)
    task.targetId = targetId(task)
    requireRef(task.targetType === 'team' ? 'teams' : 'employees',task.targetId,'task target')
    if (!['pending','submitted'].includes(task.status)) fail('Invalid task status')
    const evaluation = maps.evaluationCodes.get(task.evaluationCodeId)
    const targets = evaluation.targetType === 'team' ? evaluation.targetTeamIds : evaluation.targetEmployeeIds
    if (task.targetType !== evaluation.targetType || (task.status === 'pending' && !targets.includes(task.targetId))) fail('Task target is outside its evaluation scope')
    const targetKey = JSON.stringify([task.verifyCodeId,task.targetType,task.targetId])
    if (taskTargets.has(targetKey)) fail('Duplicate target for one invitation')
    taskTargets.add(targetKey)
    const value = progress.get(task.verifyCodeId) || {expected:0,submitted:0}
    value.expected++
    if (task.status === 'submitted') value.submitted++
    progress.set(task.verifyCodeId,value)
  }
  const scoredTasks = new Set()
  for (const score of data.scores) {
    requireRef('tasks',score.taskId,'score task')
    const task = maps.tasks.get(score.taskId)
    score.targetType = score.targetType || task.targetType
    score.targetId = targetId(score) || task.targetId
    if (score.evaluationCodeId !== task.evaluationCodeId || score.targetType !== task.targetType || score.targetId !== task.targetId || task.status !== 'submitted') fail('Score and task are inconsistent')
    if (scoredTasks.has(score.taskId) || !Number.isFinite(score.total) || !time(score.createdAt) || !plain(score.values)) fail('Invalid or duplicate score')
    if (Object.entries(score.values).some(([key,value]) => ['__proto__','constructor','prototype'].includes(key) || !Number.isFinite(value))) fail('Invalid score values')
    const evaluation = maps.evaluationCodes.get(score.evaluationCodeId)
    const enabled = evaluation.rules.filter((rule) => rule.enabled).map((rule) => rule.id)
    if (Object.keys(score.values).length !== enabled.length || Object.keys(score.values).some((key) => !enabled.includes(key))) fail(`Score ${score.id} has missing or unexpected dimensions`,'IMPORT_SCORE_INVALID')
    const calculated = calculateScore(score.values,evaluation.rules,evaluation.rounding,evaluation.scoringVersion)
    if (calculated === null || calculated !== score.total) fail(`Score ${score.id} does not match its integer ranges and historical calculation`,'IMPORT_SCORE_INVALID')
    if (score.scoringVersion !== undefined && score.scoringVersion !== (evaluation.scoringVersion === undefined ? LEGACY_SCORING_VERSION : evaluation.scoringVersion)) fail('Score calculation version differs from its activity','IMPORT_SCORING_VERSION')
    if ((score.rulesSignature && score.rulesSignature !== evaluation.rulesSignature) || (score.ruleVersion !== undefined && score.ruleVersion !== evaluation.ruleVersion)) fail(`Score ${score.id} references a different rule version`,'IMPORT_RULE_MISMATCH')
    scoredTasks.add(score.taskId)
  }
  for (const task of data.tasks) if (task.status === 'submitted' && !scoredTasks.has(task.id)) fail('Submitted task is missing its score')
  for (const verify of data.verifyCodes) {
    const value = progress.get(verify.id) || {expected:0,submitted:0}
    Object.assign(verify,progressState(verify,value.expected,value.submitted))
  }
  for (const invite of data.timedInvites) {
    requireRef('verifyCodes',invite.verifyCodeId,'timed invitation verification')
    if (maps.verifyCodes.get(invite.verifyCodeId).evaluationCodeId !== invite.evaluationCodeId) fail('Timed invitation crosses evaluation boundary')
    const link = invite.linkDigest || invite.linkCode
    const validLink = invite.credentialVersion === CREDENTIAL_VERSION ? /^[a-f0-9]{64}$/i.test(invite.linkDigest || '') : /^\d{8}$/.test(invite.linkCode || '')
    if (!validLink || linkCodes.has(link) || (invite.expiresAt && !time(invite.expiresAt))) fail('Invalid timed invitation credential or expiry')
    if (!['unused','active','in_progress','completed','expired','disabled','revoked'].includes(invite.status)) fail('Invalid timed invitation status')
    if (invite.firstOpenedAt && (!time(invite.firstOpenedAt) || !invite.expiresAt || Date.parse(invite.firstOpenedAt) >= Date.parse(invite.expiresAt))) fail('Invalid timed invitation claim interval')
    if (invite.credentialVersion === CREDENTIAL_VERSION) delete invite.linkCode
    delete invite.claimSecret
    linkCodes.add(link)
  }
  data.users = structuredClone(currentUsers)
  for (const user of data.users) {
    if (user.departmentId) requireRef('departments',user.departmentId,'retained account department')
    if (user.teamId) requireRef('teams',user.teamId,'retained account team')
    if (user.employeeId) requireRef('employees',user.employeeId,'retained account employee')
  }
  data.admins = []
  data.version = 5
  data.schemaVersion = 5
  data.settings ||= {systemName:'和光镜鉴',publicSessionMinutes:120,logRetentionDays:90}
  const settings = data.settings
  if (!plain(settings) || !String(settings.systemName || '').trim() || String(settings.systemName).length > 40 || !Number.isInteger(settings.publicSessionMinutes) || settings.publicSessionMinutes < 5 || settings.publicSessionMinutes > 240 || !Number.isInteger(settings.logRetentionDays) || settings.logRetentionDays < 7 || settings.logRetentionDays > 3650) fail('Invalid imported settings')
  for (const log of data.logs) if (!time(log.createdAt) || !String(log.action || '').trim()) fail('Invalid audit log')
  return data
}
