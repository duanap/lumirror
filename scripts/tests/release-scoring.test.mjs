import assert from 'node:assert/strict'
import { test } from 'node:test'
import { calculateScore } from '../../shared/scoring.mjs'

import { randomBytes, createHash } from 'node:crypto'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { publicRoutes } from '../../server/http/public-routes.mjs'
import { rulesSignature } from '../../server/domain/evaluation/rules-signature.mjs'


const rule = (id,weight=100,operation='add') => ({id,name:id,min:0,max:99,weight,operation,enabled:true})
const exact='integer-weight-v1'

test('integer weighted scoring rounds decimal half boundaries once, without changing legacy results',()=> {
  const rules=[rule('a',1),rule('b',99)]
  assert.equal(calculateScore({a:2,b:17},rules,'one_decimal',exact),16.9)
  assert.equal(calculateScore({a:2,b:17},rules,'one_decimal'),16.8)
  assert.equal(calculateScore({a:2,b:17},rules,'round',exact),17)
  assert.equal(calculateScore({a:2,b:17},rules,'floor',exact),16)
})

const actor={userId:'user_admin',username:'admin',role:'admin',authVersion:0,teamId:'',departmentId:''}
async function fixture(callback) {
  const storage=new RelationalSqliteStorage(':memory:')
  try {
    const configuration={APP_ENV:'test',INITIAL_ADMIN_PASSWORD:'Scoring-release-fixture-password',BOOTSTRAP_DEMO_DATA:'true',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex')}
    await bootstrapDatabase(storage,configuration)
    const env=createApplication(storage,configuration)
    await callback({storage,env})
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(),[])
  } finally {storage.close()}
}
function create(env) {
  return env.EVALUATION_REPOSITORY.createActivity({name:'Scoring version release fixture',teamId:'team_rd',participantMode:'quantity',participantCount:3,targetMode:'selected',targetEmployeeIds:['emp_002'],excludeSelf:false,rules:[rule('a',1),rule('b',99)],rounding:'one_decimal',startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString()},actor)
}
async function route(env,path,input={},token='') {
  const route=publicRoutes.find((item)=>item.path===path)
  return (await route.handler({env,input,clientAddress:'scoring-fixture',request:new Request(`https://fixture.invalid${path}`,{headers:token ? {authorization:`Bearer ${token}`} : {}})})).json()
}
async function submitAll(env,created,expected,version) {
  for (const code of created.verifyCodes) {
    const entered=await route(env,'/public/verify-entry',{evaluationCode:created.activity.linkCode,verifyCode:code.code})
    const task=(await route(env,'/public/current-task',{},entered.token)).data
    assert.equal(task.scoringVersion,version)
    assert.equal(task.ruleSignature,created.activity.rulesSignature)
    assert.equal(calculateScore({a:2,b:17},task.rules,task.rounding,task.scoringVersion),expected,'browser shared calculator must equal the accepted server total')
    const result=await route(env,'/public/submit-score',{taskId:task.id,scores:{a:2,b:17},ruleSignature:task.ruleSignature},entered.token)
    assert.equal(result.data.total,expected)
  }
  env.EVALUATION_REPOSITORY.terminate(created.activity.id,{reason:'Completed synthetic scoring fixture'},actor)
  env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)
}

test('integer scoring handles subtraction, negative halves, all rounding modes and equal averages',()=> {
  const signed=[rule('a',100),rule('b',10),rule('c',10,'subtract')]
  for (const [rounding,expected] of [['one_decimal',-1.5],['round',-1],['floor',-2]]) assert.equal(calculateScore({a:0,b:0,c:15},signed,rounding,exact),expected)
  assert.equal(calculateScore({a:0,b:2,c:17},[rule('a',100),rule('b',1),rule('c',1,'subtract')],'one_decimal',exact),-0.1)
  const equal=[rule('a'),rule('b'),rule('c'),rule('d')]
  assert.equal(calculateScore({a:80,b:81,c:82,d:83},equal,'one_decimal',exact),81.5)
  const maximum=Array.from({length:12},(_,index)=>rule(String(index)))
  assert.equal(calculateScore(Object.fromEntries(maximum.map((item)=>[item.id,99])),maximum,'one_decimal',exact),99)
  for (const rounding of ['round','floor','one_decimal']) for (const a of [0,2,5,10,41,98,99]) for (const b of [0,17,65,87,90,99]) {
    const numerator=a+b*99
    const expected=rounding==='one_decimal' ? Math.round(numerator/10)/10 : rounding==='floor' ? Math.floor(numerator/100) : Math.round(numerator/100)
    assert.equal(calculateScore({a,b},[rule('a',1),rule('b',99)],rounding,exact),expected)
  }
})

test('unsupported arithmetic and unsafe or out-of-range scoring inputs fail closed',()=> {
  const rules=[rule('a',1),rule('b',99)]
  for (const version of ['unknown',null,1,{}]) assert.equal(calculateScore({a:2,b:17},rules,'one_decimal',version),null)
  for (const a of [NaN,Infinity,Number.MAX_SAFE_INTEGER,100,-1,0.5,'2']) assert.equal(calculateScore({a,b:17},rules,'one_decimal',exact),null)
  assert.equal(calculateScore({a:2,b:17},[{...rules[0],weight:Number.MAX_SAFE_INTEGER},rules[1]],'one_decimal',exact),null)
  assert.equal(calculateScore({a:2,b:17},[{...rules[0],max:Infinity},rules[1]],'one_decimal',exact),null)
  assert.equal(calculateScore(Object.create({a:2,b:17}),rules,'one_decimal',exact),null)
  assert.throws(()=>rulesSignature(rules,'one_decimal','unknown'),/Unsupported scoring version/)
  // The serialized legacy signature definition must remain byte-for-byte v1.
  const legacy=createHash('sha256').update(JSON.stringify({version:1,rounding:'one_decimal',dimensions:rules})).digest('hex')
  assert.equal(rulesSignature(rules,'one_decimal'),legacy)
  assert.equal(rulesSignature(rules,'one_decimal','legacy-float-v1'),legacy)
  assert.notEqual(rulesSignature(rules,'one_decimal',exact),legacy)
})

test('new and unversioned historical activities submit, publish and import without rewriting historical totals',async()=> fixture(async({storage,env})=> {
  const current=create(env),legacy=create(env)
  assert.equal(current.activity.scoringVersion,exact)
  const historical=legacy.activity
  delete historical.scoringVersion
  historical.rulesSignature=rulesSignature(historical.rules,historical.rounding)
  storage.database.prepare("UPDATE evaluation_activities SET payload_json=json_remove(json_set(payload_json,'$.rulesSignature',?),'$.scoringVersion') WHERE id=?").run(historical.rulesSignature,historical.id)
  await submitAll(env,legacy,16.8,undefined)
  await submitAll(env,current,16.9,exact)
  const original=env.SCORE_REPOSITORY.listResults(actor,historical.id).items
  assert.equal(original[0].total,16.8)
  assert.equal(env.SCORE_REPOSITORY.listResults(actor,current.activity.id).items[0].total,16.9)
  const trend=env.SCORE_REPOSITORY.listTrends(actor,{targetType:'employee',targetId:'emp_002'})
  assert.equal(trend.comparable,false)
  assert.equal(trend.ruleGroups.length,2)
  env.PUBLICATION_REPOSITORY.withdraw(actor,historical.id,{reason:'Temporary synthetic history review'})
  env.PUBLICATION_REPOSITORY.publish(actor,historical.id)
  assert.deepEqual(env.SCORE_REPOSITORY.listResults(actor,historical.id).items,original)
  const snapshot=await env.MAINTENANCE_REPOSITORY.readSnapshot()
  const restored=env.MAINTENANCE_REPOSITORY.prepare(snapshot)
  assert.deepEqual(restored.scores.map((item)=>item.total),[16.8,16.8,16.8,16.9,16.9,16.9])
  assert.equal(restored.evaluationCodes.find((item)=>item.id===historical.id).scoringVersion,undefined)
  assert.equal(restored.evaluationCodes.find((item)=>item.id===current.activity.id).scoringVersion,exact)
  for (const mutate of [
    (data)=>{data.evaluationCodes.find((item)=>item.id===historical.id).scoringVersion='future-v2'},
    (data)=>{data.scores[0].scoringVersion=exact},
    (data)=>{data.scores[0].total=16.9},
    (data)=>{data.publications.find((item)=>item.evaluationId===historical.id).snapshot.activity.scoringVersion=exact}
  ]) {
    const bad=structuredClone(snapshot);mutate(bad)
    assert.throws(()=>env.MAINTENANCE_REPOSITORY.prepare(bad),(error)=>error.status===400)
  }
}))

test('editing score rules retains the activity arithmetic version and binds its replacement signature',async()=> fixture(async({storage,env})=> {
  const created=create(env)
  const replacement=[rule('a',50),rule('b',50)]
  env.SETTINGS_REPOSITORY.updateScoreRules(created.activity.id,{rules:replacement,rounding:'floor'},actor)
  const payload=JSON.parse(storage.database.prepare('SELECT payload_json FROM evaluation_activities WHERE id=?').get(created.activity.id).payload_json)
  assert.equal(payload.scoringVersion,exact)
  assert.equal(payload.rulesSignature,rulesSignature(replacement,'floor',exact))
  env.SETTINGS_REPOSITORY.updateScoreRules('eval_demo',{rules:replacement,rounding:'floor'},actor)
  const legacy=JSON.parse(storage.database.prepare("SELECT payload_json FROM evaluation_activities WHERE id='eval_demo'").get().payload_json)
  assert.equal(legacy.scoringVersion,undefined)
  assert.equal(legacy.rulesSignature,rulesSignature(replacement,'floor'))
}))
