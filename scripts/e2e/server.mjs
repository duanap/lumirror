// A disposable local fixture using the production dependency graph, with synthetic data only.
import http from 'node:http'
import path from 'node:path'
import { mkdtemp, mkdir, rm, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { createRequestHandler } from '../../server/http/node-adapter.mjs'

const root = path.resolve(import.meta.dirname,'../..')
const dataDir = await mkdtemp(path.join(tmpdir(),'lumirror-browser-'))
const backupDir = path.join(dataDir,'backups')
await mkdir(backupDir,{mode:0o700})
const configuration = {
  APP_ENV:'development',APP_VERSION:'1.6.0-browser-fixture',
  DATA_DIR:dataDir,BACKUP_DIR:backupDir,BACKUP_PASSPHRASE:'Browser-recovery-fixture-2026!',
  INITIAL_ADMIN_PASSWORD:'Browser-fixture-only-2026!',
  ADMIN_TOKEN_SECRET:'browser-admin-fixture-'.padEnd(64,'a'),
  PUBLIC_TOKEN_SECRET:'browser-public-fixture-'.padEnd(64,'p'),
  INVITATION_HASH_SECRET:'browser-invitation-fixture-'.padEnd(64,'i'),
  SESSION_COOKIE_SECURE:'false',BOOTSTRAP_DEMO_DATA:'true',TRUST_PROXY:'false',
  ADMIN_SESSION_SECONDS:3600,PUBLIC_SESSION_SECONDS:7200,TIMED_INVITE_SECONDS:300,
  ALLOWED_ORIGINS:'http://127.0.0.1:18181'
}
const storage = new RelationalSqliteStorage(path.join(dataDir,'fixture.sqlite'))
await bootstrapDatabase(storage,configuration)
// The bootstrap password-change UI is covered by existing auth tests; this fixture starts with a provisioned account.
storage.database.prepare("UPDATE users SET payload_json=json_set(payload_json,'$.mustChangePassword',json('false')) WHERE id='user_admin'").run()
const env = createApplication(storage,configuration)
const handler = createRequestHandler(env,{logger:{log(){},error:console.error}})
const dist = path.join(root,'dist')
const contentTypes = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'}
const api = http.createServer(async (request,response) => {
  if (request.url?.startsWith('/api/')) return void handler(request,response)
  try {
    const pathname = decodeURIComponent(new URL(request.url || '/','http://127.0.0.1').pathname)
    let file = path.resolve(dist,`.${pathname}`)
    if (file !== dist && !file.startsWith(`${dist}${path.sep}`)) { response.writeHead(404);response.end();return }
    if (!(await stat(file).catch(()=>null))?.isFile()) file = path.join(dist,'index.html')
    const bytes = await readFile(file)
    response.writeHead(200,{'content-type':contentTypes[path.extname(file)] || 'application/octet-stream','cache-control':'no-store'})
    response.end(bytes)
  } catch { response.writeHead(500);response.end('Fixture unavailable') }
})
await new Promise((resolve,reject) => { api.once('error',reject); api.listen(18181,'127.0.0.1',resolve) })
let closing = false
async function close() {
  if (closing) return
  closing = true
  await new Promise((resolve) => { api.close(resolve); api.closeAllConnections() })
  storage.close()
  await rm(dataDir,{recursive:true,force:true})
}
process.once('SIGTERM',() => { void close() })
process.once('SIGINT',() => { void close() })
