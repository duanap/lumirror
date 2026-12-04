import { averageFromTenths, AGGREGATION_VERSION } from '../../domain/aggregate-score.mjs'
import { AppError, parseJson, json, transaction, touch } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'
import { minimumSample, resultActivity, suppressResult } from '../../domain/privacy-policy.mjs'
import { rulesSignature } from '../../domain/evaluation/rules-signature.mjs'
import { activityStatus } from '../../domain/activity.mjs'

export function applyPublicationSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS evaluation_publications (
      evaluation_id TEXT PRIMARY KEY REFERENCES evaluation_activities(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK(state IN ('published','withdrawn')),
      published_at TEXT NOT NULL,snapshot_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS published_results (
      evaluation_id TEXT NOT NULL REFERENCES evaluation_publications(evaluation_id) ON DELETE CASCADE,
      target_type TEXT NOT NULL,target_id TEXT NOT NULL,total REAL,payload_json TEXT NOT NULL,
      PRIMARY KEY(evaluation_id,target_type,target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_published_results_target ON published_results(target_type,target_id,evaluation_id);
    CREATE INDEX IF NOT EXISTS idx_published_results_rank ON published_results(evaluation_id,total DESC,target_id);
  `)
}

export class SqlitePublicationRepository {
  constructor(storage,scoreRepository) { this.database=storage.database; this.scoreRepository=scoreRepository }
  context(actor,id) {
    if (!['admin','team_leader'].includes(actor.role)) throw new AppError('无权发布评价结果',403,'FORBIDDEN')
    const row=this.scoreRepository.visibleEvaluationRows(actor).find((item)=>item.id===id)
    if (!row || (actor.role==='team_leader' && row.team_id!==actor.teamId)) throw new AppError('评价活动不存在',404,'NOT_FOUND')
    return this.scoreRepository.evaluationView(row)
  }
  get(actor,id) {
    const activity=this.scoreRepository.visibleEvaluationRows(actor).find((row)=>row.id===id)
    if (!activity) throw new AppError('评价活动不存在',404,'NOT_FOUND')
    const row=this.database.prepare('SELECT * FROM evaluation_publications WHERE evaluation_id=?').get(id)
    const payload=parseJson(activity.payload_json)
    return {publicationStatus:row?.state || 'unpublished',publishedAt:row?.published_at || null,minimumSampleSize:minimumSample(payload),immutable:Boolean(row)}
  }
  publish(actor,id) {
    return transaction(this.database,()=> {
      const activity=this.context(actor,id)
      if (!['ended','archived','terminated'].includes(activityStatus(activity))) throw new AppError('活动结束后才能发布结果',409,'PUBLICATION_NOT_ENDED')
      const existing=this.database.prepare('SELECT * FROM evaluation_publications WHERE evaluation_id=?').get(id)
      const now=new Date().toISOString()
      if (existing) {
        // Restoring visibility never recalculates a previous publication.
        this.database.prepare("UPDATE evaluation_publications SET state='published' WHERE evaluation_id=?").run(id)
      } else {
        const rules=activity.rules
        const threshold=minimumSample(activity)
        const signature=rulesSignature(rules,activity.rounding || 'one_decimal',activity.scoringVersion)
        const aggregates=new Map(this.database.prepare(`SELECT s.target_type,s.target_id,COUNT(*) AS count,
          COUNT(DISTINCT CASE WHEN v.participant_employee_id IS NOT NULL THEN 'employee:'||v.participant_employee_id ELSE 'invite:'||v.id END) AS reviewers,
          SUM(CASE WHEN v.id IS NULL THEN 1 ELSE 0 END) AS missing,SUM(CAST(ROUND(s.total*10) AS INTEGER)) AS total_tenths
          FROM scores s LEFT JOIN evaluation_tasks t ON t.id=s.task_id LEFT JOIN verification_codes v ON v.id=t.verification_code_id
          WHERE s.evaluation_id=? GROUP BY s.target_type,s.target_id`).all(id).map((row)=>[`${row.target_type}:${row.target_id}`,row]))
        const values=new Map(this.database.prepare(`SELECT s.target_type,s.target_id,sv.rule_id,COUNT(*) AS count,SUM(CAST(sv.value AS INTEGER))*10 AS value_tenths FROM scores s
          JOIN score_values sv ON sv.score_id=s.id WHERE s.evaluation_id=? GROUP BY s.target_type,s.target_id,sv.rule_id`).all(id).map((row)=>[`${row.target_type}:${row.target_id}:${row.rule_id}`,row]))
        const items=this.scoreRepository.resultTargets(activity).map((target)=> {
          const key=`${target.targetType}:${target.id}`,aggregate=aggregates.get(key)
          const count=Number(aggregate?.count || 0),reviewers=Number(aggregate?.reviewers || 0)
          const item={...target,reviewCount:reviewers,rulesSignature:signature,values:null,total:null,rank:null}
          if (!aggregate || reviewers<threshold) return suppressResult(item,'MINIMUM_SAMPLE')
          if (aggregate.missing || reviewers!==count) return suppressResult(item,'INDEPENDENT_SAMPLE_UNVERIFIED')
          if (rules.filter((rule)=>rule.enabled).some((rule)=>Number(values.get(`${key}:${rule.id}`)?.count)!==count)) return suppressResult(item,'INCOMPLETE_DIMENSIONS')
          return {...item,suppressed:false,suppressionReason:null,total:averageFromTenths(aggregate.total_tenths,count),values:Object.fromEntries(rules.filter((rule)=>rule.enabled).map((rule)=>[rule.id,averageFromTenths(values.get(`${key}:${rule.id}`).value_tenths,count)]))}
        }).sort((a,b)=>(b.total ?? -Infinity)-(a.total ?? -Infinity) || a.id.localeCompare(b.id))
        let rank=0
        for (const item of items) if (!item.suppressed) item.rank=++rank
        const snapshot={aggregationVersion:AGGREGATION_VERSION,activity:{...resultActivity(activity),rulesSignature:signature,publicationStatus:'published',publishedAt:now},rules,minimumSampleSize:threshold,signature,createdAt:now}
        this.database.prepare("INSERT INTO evaluation_publications VALUES (?,'published',?,?)").run(id,now,json(snapshot))
        const insert=this.database.prepare('INSERT INTO published_results VALUES (?,?,?,?,?)')
        for (const item of items) insert.run(id,item.targetType,item.id,item.total,json(item))
      }
      this.database.prepare("UPDATE evaluation_activities SET payload_json=json_set(payload_json,'$.publicationState','published','$.publicationStatus','published','$.publishedAt',?,'$.updatedAt',?) WHERE id=?").run(existing?.published_at || now,now,id)
      appendAuditRecord(this.database,'evaluation.publish',{evaluationId:id,restored:Boolean(existing)},actor,now)
      touch(this.database,now)
      return this.get(actor,id)
    })
  }
  withdraw(actor,id,input={}) {
    return transaction(this.database,()=> {
      this.context(actor,id)
      const reason=String(input.reason || '').trim()
      if (reason.length<5 || reason.length>500) throw new AppError('撤回原因需为 5-500 个字符')
      const row=this.database.prepare('SELECT state FROM evaluation_publications WHERE evaluation_id=?').get(id)
      if (!row) throw new AppError('尚未发布结果',409,'NOT_PUBLISHED')
      const now=new Date().toISOString()
      this.database.prepare("UPDATE evaluation_publications SET state='withdrawn' WHERE evaluation_id=?").run(id)
      this.database.prepare("UPDATE evaluation_activities SET payload_json=json_set(payload_json,'$.publicationState','withdrawn','$.publicationStatus','withdrawn','$.updatedAt',?) WHERE id=?").run(now,id)
      appendAuditRecord(this.database,'evaluation.withdraw',{evaluationId:id,reason},actor,now)
      touch(this.database,now)
      return this.get(actor,id)
    })
  }
  exportStatistics() {
    const rows=this.database.prepare(`SELECT r.payload_json,p.snapshot_json FROM published_results r JOIN evaluation_publications p ON p.evaluation_id=r.evaluation_id WHERE p.state='published' AND r.total IS NOT NULL ORDER BY p.published_at,r.evaluation_id,r.target_id`).all()
    return {format:'lumirror-statistics-v2',restorable:false,generatedAt:new Date().toISOString(),items:rows.map((row)=> {
      const item=parseJson(row.payload_json),snapshot=parseJson(row.snapshot_json)
      return {activityName:snapshot.activity.name,periodName:snapshot.activity.periodName || '',targetType:item.targetType,targetName:item.name,count:item.reviewCount,average:item.total,dimensions:Object.fromEntries(snapshot.rules.filter((rule)=>rule.enabled).map((rule)=>[rule.name,item.values[rule.id]]))}
    })}
  }
}
