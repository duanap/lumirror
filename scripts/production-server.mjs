import { existsSync } from 'node:fs'
import { openSqliteConnection, inspectSchema, assertSchemaVersion } from '../server/storage/connection.mjs'
import { productionConfiguration } from '../server/config/production.mjs'
import { SCHEMA_VERSION } from '../server/storage/migrations/005-privacy.mjs'
import { startMaintenanceScheduler } from '../server/maintenance/scheduler.mjs'
import http from 'node:http'
import { chmod, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { RelationalSqliteStorage } from '../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../server/app/bootstrap.mjs'
import { createApplication } from '../server/app/create-application.mjs'
import { createRequestHandler } from '../server/http/node-adapter.mjs'

const configuration=productionConfiguration(process.env)
const host=configuration.HOST,port=configuration.PORT
const dataDir=configuration.DATA_DIR
const databaseFile=path.join(dataDir,'lumirror.sqlite')
if (existsSync(databaseFile)) {
  const probe=openSqliteConnection(databaseFile,{readOnly:true})
  try {
    const schema=inspectSchema(probe)
    assertSchemaVersion(schema,SCHEMA_VERSION)
    if (schema.version<SCHEMA_VERSION || schema.hasState && Math.min(schema.schemaVersion,schema.domainVersion)<SCHEMA_VERSION) throw new Error('Run npm run db:migrate with a verified encrypted backup before starting Schema 5; the production process does not migrate an existing database automatically')
  } finally { probe.close() }
}
process.umask(0o077)
await mkdir(dataDir,{recursive:true,mode:0o700})
const storage = new RelationalSqliteStorage(databaseFile)
try {
  await bootstrapDatabase(storage,configuration)
  if (!storage.readiness()) throw new Error('Database is not ready; an active administrator is required')
  await chmod(dataDir,0o700)
  await chmod(databaseFile,0o600)
} catch (error) { storage.close(); throw error }
const env = createApplication(storage,configuration)
const stopMaintenance = startMaintenanceScheduler(env)
const handleRequest = createRequestHandler(env)
const server = http.createServer((req, res) => { void handleRequest(req, res) })
server.requestTimeout = 65000
server.headersTimeout = 10000
server.keepAliveTimeout = 5000
server.listen(port,host,() => console.log(JSON.stringify({event:'server.ready',host,port,storage:'sqlite-relational',schemaVersion:SCHEMA_VERSION})))

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  const maintenanceStopped=stopMaintenance()
  console.log(JSON.stringify({event:'server.stopping',signal}))
  server.close(async () => {
    try { await maintenanceStopped;storage.close(); process.exitCode = 0 }
    catch { process.exitCode = 1 }
  })
  server.closeIdleConnections()
  setTimeout(() => { server.closeAllConnections(); process.exit(1) },10000).unref()
}
process.once('SIGTERM',() => shutdown('SIGTERM'))
process.once('SIGINT',() => shutdown('SIGINT'))
