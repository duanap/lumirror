import http from 'node:http'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { RelationalSqliteStorage } from '../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../server/app/bootstrap.mjs'
import { createApplication } from '../server/app/create-application.mjs'
import { createRequestHandler } from '../server/http/node-adapter.mjs'

// Local-only synthetic development data. Production validates different, explicit secrets.
const dataDir=path.resolve(process.env.DEV_DATA_DIR || 'data/development')
await mkdir(dataDir,{recursive:true,mode:0o700})
const configuration={APP_ENV:'development',APP_VERSION:'1.6.0',SESSION_COOKIE_SECURE:'false',TRUST_PROXY:'false',
  ADMIN_TOKEN_SECRET:'local-admin-development-secret-only',PUBLIC_TOKEN_SECRET:'local-public-development-secret-only',INVITATION_HASH_SECRET:'local-invitation-development-secret-only',
  INITIAL_ADMIN_PASSWORD:process.env.INITIAL_ADMIN_PASSWORD || 'Local-only-password-2026!',BOOTSTRAP_DEMO_DATA:'true',
  BACKUP_DIR:path.join(dataDir,'backups'),BACKUP_PASSPHRASE:process.env.BACKUP_PASSPHRASE || 'Local-only-backup-2026!',MAINTENANCE_ENABLED:false}
const storage=new RelationalSqliteStorage(path.join(dataDir,'lumirror.sqlite'))
await bootstrapDatabase(storage,configuration)
const handler=createRequestHandler(createApplication(storage,configuration))
const server=http.createServer((req,res)=>{void handler(req,res)})
server.listen(8088,'127.0.0.1',()=>console.log('Local native Node API listening on http://127.0.0.1:8088'))
const stop=()=>{server.close(()=>storage.close());server.closeIdleConnections()}
process.once('SIGTERM',stop);process.once('SIGINT',stop)
