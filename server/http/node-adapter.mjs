import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { resolveAdminActor } from '../security/tokens.mjs'
import { assertOrigin } from './responses.mjs'
import { MAX_UPLOAD_BYTES } from '../storage/backup.mjs'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { handleNodeDirectRoute } from '../node-direct-routes.mjs'
import { AppError, normalizeError, errorLogRecord } from './errors.mjs'
import { MAX_BODY_BYTES } from './validation.mjs'
import { jsonResponse, responseHeaders } from './responses.mjs'

function headersOf(req) {
  const headers = new Headers()
  for (const [name,value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name,item))
    else if (value !== undefined) headers.set(name,value)
  }
  return headers
}
export function trustedClientAddress(req,env) {
  const remote = req.socket.remoteAddress || 'unknown'
  const loopback = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote)
  const forwarded = String(req.headers['x-real-ip'] || '').trim()
  return env.TRUST_PROXY !== 'false' && loopback && isIP(forwarded) ? forwarded : remote
}
function readBody(req) {
  if (['GET','HEAD'].includes(req.method)) return Promise.resolve(undefined)
  const length = Number(req.headers['content-length'] || 0)
  if (length > MAX_BODY_BYTES) return Promise.reject(new AppError('请求体过大',413,'PAYLOAD_TOO_LARGE'))
  return new Promise((resolve,reject) => {
    const chunks = []
    const timer=setTimeout(()=>{rejected=true;chunks.length=0;reject(new AppError('请求超时',408,'REQUEST_TIMEOUT'))},15000)
    req.once('end',()=>clearTimeout(timer));req.once('error',()=>clearTimeout(timer));req.once('aborted',()=>clearTimeout(timer))
    let size = 0
    let rejected = false
    req.on('data',(chunk) => {
      if (rejected) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) { rejected = true; chunks.length = 0; reject(new AppError('请求体过大',413,'PAYLOAD_TOO_LARGE')); return }
      chunks.push(chunk)
    })
    req.once('end',() => { if (!rejected) resolve(chunks.length ? Buffer.concat(chunks) : undefined) })
    req.once('error',reject)
    req.once('aborted',() => reject(new AppError('Request aborted',400,'REQUEST_ABORTED')))
  })
}
async function readUpload(req,env,request) {
  assertOrigin(request,env)
  const actor=resolveAdminActor(request,env)
  if (!actor || actor.mustChangePassword || actor.role!=='admin') throw new AppError('无权上传备份',403,'FORBIDDEN')
  if (request.headers.get('x-lumirror-request')!=='fetch') throw new AppError('缺少后台安全请求头',403,'CSRF_REQUIRED')
  env.SESSION_REPOSITORY.requireReauthentication(actor)
  if ((env.activeUploads || 0)>=2) throw new AppError('已有上传正在处理',429,'UPLOAD_BUSY')
  if (Number(req.headers['content-length'] || 0)>MAX_UPLOAD_BYTES) throw new AppError('请求体过大',413,'PAYLOAD_TOO_LARGE')
  env.activeUploads=(env.activeUploads || 0)+1
  const directory=path.join(env.MAINTENANCE_REPOSITORY.directory,'incoming')
  const file=path.join(directory,`${randomUUID()}.json`)
  let writer
  try {
    await mkdir(directory,{recursive:true,mode:0o700})
    writer=createWriteStream(file,{flags:'wx',mode:0o600})
    await new Promise((resolve,reject)=> {
      let size=0,finished=false
      const timer=setTimeout(()=>fail(new AppError('上传超时',408,'UPLOAD_TIMEOUT')),60000)
      const fail=(error)=>{if(finished)return;finished=true;clearTimeout(timer);writer.destroy();req.resume();reject(error)}
      writer.once('error',fail)
      writer.once('finish',()=>{if(finished)return;finished=true;clearTimeout(timer);resolve()})
      req.on('data',(chunk)=> {
        if (finished) return
        size+=chunk.length
        if (size>MAX_UPLOAD_BYTES) {fail(new AppError('请求体过大',413,'PAYLOAD_TOO_LARGE'));return}
        if (!writer.write(chunk)) {req.pause();writer.once('drain',()=>req.resume())}
      })
      req.once('end',()=>writer.end());req.once('error',fail)
      req.once('aborted',()=>fail(new AppError('上传已中止',400,'REQUEST_ABORTED')))
    })
    return await readFile(file)
  } finally {writer?.destroy();env.activeUploads--;await rm(file,{force:true})}
}
export function createRequestHandler(env,{dispatch = handleNodeDirectRoute,logger = console} = {}) {
  return async (req,res) => {
    const started = performance.now()
    const requestId = randomUUID()
    const ctx = {env,requestId,routeTemplate:'/api/[unmatched]',clientAddress:trustedClientAddress(req,env),actor:null}
    let status = 500, errorCode = null
    try {
      const headers = headersOf(req)
      const loopback = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
      const proto = loopback && env.TRUST_PROXY !== 'false' && headers.get('x-forwarded-proto') === 'https' ? 'https' : 'http'
      const host = headers.get('host') || 'localhost'
      const url=`${proto}://${host}${req.url || '/'}`
      const isUpload=req.method==='POST' && new URL(url).pathname==='/api/admin/import/upload'
      const body = isUpload ? await readUpload(req,env,new Request(url,{method:req.method,headers})) : await readBody(req)
      ctx.request = new Request(`${proto}://${host}${req.url || '/'}`,{method:req.method,headers,body})
      const result = await dispatch(ctx)
      if (!(result instanceof Response)) throw new Error('HTTP route did not return a Response')
      const response = responseHeaders(result,ctx)
      status = response.status
      const bytes = Buffer.from(await response.arrayBuffer())
      const outputHeaders = Object.fromEntries(response.headers)
      const cookies = response.headers.getSetCookie()
      if (cookies.length) outputHeaders['set-cookie'] = cookies
      if (!res.destroyed) { res.writeHead(status,outputHeaders); res.end(req.method === 'HEAD' ? undefined : bytes) }
    } catch (error) {
      const normalized = normalizeError(error)
      status = normalized.status
      errorCode = normalized.code
      if (status >= 500) logger.error(JSON.stringify(errorLogRecord(error,requestId)))
      if (res.headersSent) { res.end(); return }
      if (res.destroyed) return
      const extra = {'x-request-id':requestId}
      if (error.retryAfter || status === 429 || normalized.code === 'DATABASE_BUSY') extra['retry-after'] = String(Math.max(1,Math.ceil(Number(error.retryAfter) || (status === 429 ? 60 : 1))))
      if (error.allow) extra.allow = error.allow
      if (status === 413) extra.connection = 'close'
      let response = jsonResponse({success:false,...normalized,requestId},status,extra)
      if (ctx.request) response = responseHeaders(response,ctx)
      res.writeHead(status,Object.fromEntries(response.headers))
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()))
    } finally {
      const durationMs = Math.round((performance.now()-started)*100)/100
      logger.log(JSON.stringify({timestamp:new Date().toISOString(),requestId,method:req.method || 'GET',route:ctx.routeTemplate,status,durationMs,userRole:ctx.actor?.role || 'anonymous',errorCode,level:status>=500 ? 'error' : status>=400 || durationMs>500 ? 'warn' : 'info'}))
    }
  }
}
