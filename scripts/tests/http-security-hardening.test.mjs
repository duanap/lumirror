import assert from 'node:assert/strict'
import { test } from 'node:test'
import http from 'node:http'
import { once } from 'node:events'
import { mkdtemp,rm,readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { createRequestHandler } from '../../server/http/node-adapter.mjs'
import { MAX_UPLOAD_BYTES } from '../../server/storage/backup.mjs'

const password='HTTP-security-initial-password'
async function fixture() {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-http-security-'))
  const storage=new RelationalSqliteStorage(':memory:')
  await bootstrapDatabase(storage,{INITIAL_ADMIN_PASSWORD:password,BOOTSTRAP_DEMO_DATA:'true'})
  const env=createApplication(storage,{APP_ENV:'test',ADMIN_TOKEN_SECRET:'synthetic-http-admin-secret-32bytes',PUBLIC_TOKEN_SECRET:'synthetic-http-public-secret-32bytes',INVITATION_HASH_SECRET:'synthetic-http-invitation-secret-32bytes',SESSION_COOKIE_SECURE:'false',BACKUP_DIR:directory,BACKUP_PASSPHRASE:'synthetic-http-backup-password'})
  const user=env.USER_REPOSITORY.findUser('user_admin')
  env.USER_REPOSITORY.updateRow({...user,mustChangePassword:false})
  const server=http.createServer((req,res)=>{void createRequestHandler(env,{logger:{log(){},error(){}}})(req,res)})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const base=`http://127.0.0.1:${server.address().port}/api`
  const call=async(route,{method='GET',body,cookie='',headers={}}={})=>{
    const response=await fetch(`${base}${route}`,{method,headers:{'content-type':'application/json','x-lumirror-request':'fetch',...(cookie?{cookie}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})})
    return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0] || ''}
  }
  const login=await call('/admin/login',{method:'POST',body:{username:'admin',password}})
  assert.equal(login.status,200)
  return {storage,env,directory,base,call,cookie:login.cookie,close:async()=>{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});storage.close();await rm(directory,{recursive:true,force:true})}}
}
function headersOnlyUpload(base,headers) {
  return new Promise((resolve,reject)=>{
    const request=http.request(`${base}/admin/import/upload`,{method:'POST',headers:{'content-type':'application/json','content-length':MAX_UPLOAD_BYTES+1,'x-lumirror-request':'fetch',connection:'close',...headers}},response=>{
      const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>{resolve({status:response.statusCode,data:JSON.parse(Buffer.concat(chunks).toString())});request.destroy()})
    })
    request.on('error',reject)
    request.setTimeout(3000,()=>request.destroy(new Error('Upload was read before authorization/length validation')))
    request.flushHeaders()
  })
}

test('large upload authenticates and reauthenticates before consuming a declared oversized body',async()=>{
  const f=await fixture()
  try {
    const anonymous=await headersOnlyUpload(f.base,{})
    assert.equal(anonymous.status,403)
    const stale=await headersOnlyUpload(f.base,{cookie:f.cookie})
    assert.equal(stale.data.code,'REAUTH_REQUIRED')
    assert.equal((await f.call('/admin/reauth',{method:'POST',cookie:f.cookie,body:{password}})).status,200)
    const excessive=await headersOnlyUpload(f.base,{cookie:f.cookie})
    assert.equal(excessive.status,413)
    assert.equal(excessive.data.code,'PAYLOAD_TOO_LARGE')
    assert.deepEqual(await readdir(f.directory),[])
    assert.equal(f.env.activeUploads || 0,0)
  } finally {await f.close()}
})

test('dedicated upload accepts a valid backup over 2 MiB while ordinary routes stay bounded',async()=>{
  const f=await fixture()
  try {
    assert.equal((await f.call('/admin/reauth',{method:'POST',cookie:f.cookie,body:{password}})).status,200)
    const data=await f.storage.get('employee_review_db_v1',{type:'json'})
    data.syntheticPadding='x'.repeat(2*1024*1024+1024)
    const ordinary=await f.call('/admin/import/preflight',{method:'POST',cookie:f.cookie,body:{data}})
    assert.equal(ordinary.status,413)
    const uploaded=await f.call('/admin/import/upload',{method:'POST',cookie:f.cookie,body:{data}})
    assert.equal(uploaded.status,200,JSON.stringify(uploaded.data))
    assert.match(uploaded.data.data.uploadId,/^[A-Za-z0-9_-]{43}$/)
    assert.equal(uploaded.data.data.valid,true)
    assert.deepEqual(await readdir(path.join(f.directory,'incoming')),[],'plaintext incoming temporary must be removed')
    assert.equal((await readdir(path.join(f.directory,'uploads'))).length,1)
    for (const route of ['/admin/results','/admin/tasks','/admin/verify-codes','/admin/timed-invites','/admin/dashboard','/admin/settings/score-rules']) {
      const response=await f.call(`${route}?evaluationCodeId=not-accessible`,{cookie:f.cookie})
      assert.equal(response.status,404,route)
    }
  } finally {await f.close()}
})
