import { applyPublicationSchema } from '../../repositories/sqlite/publication-repository.mjs'
import { migrateSecuritySchema } from '../../security/sessions.mjs'
import { applyBatchSchema } from '../../repositories/sqlite/batch-schema.mjs'
import { rulesSignature } from '../../domain/evaluation/rules-signature.mjs'

export const SCHEMA_VERSION = 5
// Run after the established relational migrations. The production startup guard
// requires an explicit migration flag for an existing Schema 4 database.
export function migratePrivacySchema(database) {
  database.exec('BEGIN IMMEDIATE')
  try {
    applyPublicationSchema(database)
    migrateSecuritySchema(database)
    applyBatchSchema(database)
    database.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_runs (
        id TEXT PRIMARY KEY,kind TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,
        status TEXT NOT NULL,summary_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_runs_kind ON maintenance_runs(kind,started_at);
      CREATE TABLE IF NOT EXISTS historical_access_grants (
        evaluation_id TEXT NOT NULL REFERENCES evaluation_activities(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,actor_id TEXT NOT NULL,reason TEXT NOT NULL,
        PRIMARY KEY(evaluation_id,user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_evaluations_department ON evaluation_activities(department_id,list_order);
      CREATE INDEX IF NOT EXISTS idx_evaluations_end ON evaluation_activities(end_time,id);
    `)
    const now=new Date().toISOString()
    const rows=database.prepare(`SELECT e.*,t.name AS team_name,d.name AS department_name FROM evaluation_activities e LEFT JOIN teams t ON t.id=e.team_id LEFT JOIN departments d ON d.id=e.department_id`).all()
    for (const row of rows) {
      const payload=JSON.parse(row.payload_json)
      if (payload.privacySchemaVersion===5) continue
      const rules=database.prepare('SELECT payload_json FROM evaluation_rules WHERE evaluation_id=? ORDER BY list_order').all(row.id).map((item)=>JSON.parse(item.payload_json))
      const next={...payload,privacySchemaVersion:5,minSampleSize:Math.max(3,Number(payload.minSampleSize || 3)),publicationState:payload.publicationState || 'unpublished',publicationStatus:payload.publicationState || 'unpublished',ruleVersion:Number(payload.ruleVersion || 1),rulesSignature:rulesSignature(rules,payload.rounding || 'one_decimal',payload.scoringVersion),
        organizationSnapshot:payload.organizationSnapshot || {departmentId:row.department_id,departmentName:row.department_name || '',teamId:row.team_id,teamName:row.team_name || '',capturedAt:now,source:'migration-baseline',historicalAccuracy:'unknown-before-migration'}}
      if (!next.targetOrganizationSnapshots) next.targetOrganizationSnapshots=database.prepare(`SELECT et.target_type,et.target_id,COALESCE(emp.name,team.name) AS name,COALESCE(emp.team_id,team.id) AS team_id,COALESCE(emp.department_id,team.department_id) AS department_id FROM evaluation_targets et LEFT JOIN employees emp ON et.target_type='employee' AND emp.id=et.target_id LEFT JOIN teams team ON et.target_type='team' AND team.id=et.target_id WHERE et.evaluation_id=? ORDER BY et.list_order`).all(row.id).map((target)=> {
        const history=database.prepare('SELECT payload_json FROM scores WHERE evaluation_id=? AND target_type=? AND target_id=? ORDER BY list_order LIMIT 1').get(row.id,target.target_type,target.target_id)
        const snapshot=history ? JSON.parse(history.payload_json).targetSnapshot : null
        const teamName=database.prepare('SELECT name FROM teams WHERE id=?').get(target.team_id)?.name || ''
        const departmentName=database.prepare('SELECT name FROM departments WHERE id=?').get(target.department_id)?.name || ''
        return {targetType:target.target_type,targetId:target.target_id,targetName:snapshot?.name || target.name || '',teamId:target.team_id,teamName:snapshot?.teamName || teamName,departmentId:target.department_id,departmentName:snapshot?.departmentName || departmentName,capturedAt:now,source:snapshot ? 'first-score-baseline' : 'migration-baseline',historicalAccuracy:'unknown-before-migration'}
      })
      database.prepare('UPDATE evaluation_activities SET payload_json=? WHERE id=?').run(JSON.stringify(next),row.id)
    }
    database.prepare('UPDATE app_state SET schema_version=5,domain_version=5 WHERE singleton=1 AND (schema_version<5 OR domain_version<5)').run()
    database.exec('PRAGMA user_version=5; COMMIT')
  } catch (error) { database.exec('ROLLBACK'); throw error }
}
