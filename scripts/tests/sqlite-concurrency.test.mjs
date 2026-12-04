import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { mkdtemp, readFile, readdir, rm, writeFile, rename } from 'node:fs/promises'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RelationalSqliteStorage as CoreStorage } from '../../server/storage/sqlite.mjs'
import { RelationalSqliteStorage, assertSupportedSchema } from '../../server/repositories/sqlite/storage.mjs'
import { transaction } from '../../server/repositories/sqlite/common.mjs'
import { runRepositoryWorkers } from './fixtures/worker-group.mjs'

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(),'lumirror-sqlite-concurrency-'))
  const databaseFile = path.join(directory,'database.sqlite')
  new RelationalSqliteStorage(databaseFile).close()
  return {directory,databaseFile,close:() => rm(directory,{recursive:true,force:true})}
}

async function lock(databaseFile, options = {}) {
  const worker = new Worker(new URL('./fixtures/sqlite-lock-worker.mjs',import.meta.url),{workerData:{databaseFile,...options}})
  let released = false
  const exited = new Promise((resolve,reject) => {
    worker.once('exit',(code) => code === 0 ? resolve() : reject(new Error(`Lock worker exited ${code}`)))
    worker.once('error',reject)
  })
  // The caller can synchronously block in SQLite after the lock acknowledgement;
  // the independent worker's timer must remain able to release the lock.
  await new Promise((resolve,reject) => {
    worker.on('message',(message) => {
      if (message.locked) resolve()
      if (message.released) released = true
    })
    worker.once('error',reject)
  })
  return {get released() {return released},async close() {worker.postMessage('release');await exited}}
}

test('read-only schema probe waits for an existing exclusive lock before opening',async() => {
  const f = await fixture()
  const holder = await lock(f.databaseFile,{journalMode:'DELETE',releaseAfterMs:300})
  let storage
  try {
    storage = new CoreStorage(f.databaseFile)
    assert.equal(storage.getSchemaVersion(),5)
    assert.equal(storage.database.prepare('PRAGMA busy_timeout').get().timeout,5000)
  } finally {storage?.close();await holder.close();await f.close()}
})

test('exported schema guard uses the same bounded waiting policy',async() => {
  const f = await fixture()
  const holder = await lock(f.databaseFile,{journalMode:'DELETE',releaseAfterMs:300})
  try {assert.doesNotThrow(() => assertSupportedSchema(f.databaseFile))}
  finally {await holder.close();await f.close()}
})

test('opening a complete Schema 5 database does not acquire a write transaction',async() => {
  const f = await fixture()
  const holder = await lock(f.databaseFile)
  let storage
  try {
    storage = new RelationalSqliteStorage(f.databaseFile,{busyTimeout:100})
    assert.equal(storage.database.prepare('PRAGMA user_version').get().user_version,5)
    assert.equal(storage.database.prepare('PRAGMA foreign_keys').get().foreign_keys,1)
    assert.equal(storage.database.prepare('PRAGMA synchronous').get().synchronous,2)
  } finally {await holder.close();storage?.close();await f.close()}
})

test('a held exclusive lock fails within the configured timeout and a later open succeeds',async() => {
  const f = await fixture()
  const holder = await lock(f.databaseFile,{journalMode:'DELETE'})
  try {
    const started = performance.now()
    assert.throws(() => new RelationalSqliteStorage(f.databaseFile,{busyTimeout:100}),(error) => (error.errcode & 255) === 5)
    const elapsed = performance.now()-started
    assert.ok(elapsed >= 80 && elapsed < 2000,`bounded lock wait took ${elapsed} ms`)
  } finally {await holder.close()}
  try {new RelationalSqliteStorage(f.databaseFile).close()}
  finally {await f.close()}
})

test('DELETE-to-WAL setup has one bounded deadline even when a reader prevents mode switching',async() => {
  const f=await fixture()
  const holder=await lock(f.databaseFile,{journalMode:'DELETE',shared:true})
  try {
    const started=performance.now()
    assert.throws(() => new RelationalSqliteStorage(f.databaseFile,{busyTimeout:100}),(error) => (error.errcode & 255) === 5)
    assert.ok(performance.now()-started < 1500,'WAL configuration must not retry forever or restart the timeout')
  } finally {await holder.close()}
  try {new RelationalSqliteStorage(f.databaseFile).close()}
  finally {await f.close()}
})

test('future user/schema/domain versions are rejected without changing database bytes or creating a WAL',async() => {
  for (const futureField of ['user','schema','domain']) {
    const directory = await mkdtemp(path.join(tmpdir(),'lumirror-future-schema-'))
    const file = path.join(directory,'database.sqlite')
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE app_state(singleton INTEGER PRIMARY KEY,schema_version INTEGER,domain_version INTEGER);INSERT INTO app_state VALUES(1,${futureField === 'schema' ? 6 : 5},${futureField === 'domain' ? 6 : 5});PRAGMA user_version=${futureField === 'user' ? 6 : 5}`)
    db.close()
    const before = await readFile(file)
    try {
      for (const Storage of [CoreStorage,RelationalSqliteStorage]) assert.throws(() => new Storage(file),/newer application/)
      assert.throws(() => assertSupportedSchema(file),/newer application/)
      assert.deepEqual(await readFile(file),before)
      assert.deepEqual(await readdir(directory),['database.sqlite'])
    } finally {await rm(directory,{recursive:true,force:true})}
  }
})

test('malformed schema metadata is rejected read-only instead of being coerced into a migration',async() => {
  const corruptions=[
    'PRAGMA user_version=-1',
    "UPDATE app_state SET schema_version='unknown'",
    "UPDATE app_state SET schema_version=''",
    'UPDATE app_state SET schema_version=1.5',
    'UPDATE app_state SET domain_version=-1',
    "UPDATE app_state SET schema_version=6,domain_version='unknown'"
  ]
  for (const sql of corruptions) {
    const f=await fixture()
    const db=new DatabaseSync(f.databaseFile)
    db.exec("PRAGMA journal_mode=DELETE; INSERT INTO app_state VALUES(1,5,5,NULL,NULL,'{}')")
    db.exec(sql)
    db.close()
    const before=await readFile(f.databaseFile)
    try {
      for (const Storage of [CoreStorage,RelationalSqliteStorage]) assert.throws(() => new Storage(f.databaseFile),/schema metadata is invalid/)
      assert.throws(() => assertSupportedSchema(f.databaseFile),/schema metadata is invalid/)
      assert.deepEqual(await readFile(f.databaseFile),before)
      assert.deepEqual(await readdir(f.directory),['database.sqlite'])
    } finally {await f.close()}
  }
})

test('a current-version database missing a required table fails instead of silently recreating it',async() => {
  for (const table of ['published_results','maintenance_runs']) {
    const f = await fixture()
    const db = new DatabaseSync(f.databaseFile)
    db.exec(`DROP TABLE ${table}`)
    db.close()
    try {assert.throws(() => new RelationalSqliteStorage(f.databaseFile),/incomplete|missing/i)}
    finally {await f.close()}
  }
})

test('production startup rejects outdated or future app_state versions before changing an existing database',async() => {
  for (const version of [4,6]) {
    const f=await fixture()
    const file=path.join(f.directory,'lumirror.sqlite')
    await rename(f.databaseFile,file)
    const db=new DatabaseSync(file)
    db.prepare('INSERT INTO app_state VALUES(1,?,?,NULL,NULL,?)').run(version,version,'{}')
    db.close()
    const before=await readFile(file)
    try {
      const result=spawnSync(process.execPath,['scripts/production-server.mjs'],{cwd:process.cwd(),timeout:3000,encoding:'utf8',env:{...process.env,APP_ENV:'production',DATA_DIR:f.directory,BACKUP_DIR:`${f.directory}-backups`,BOOTSTRAP_DEMO_DATA:'false',SESSION_COOKIE_SECURE:'true',ALLOWED_ORIGINS:'https://lumirror.test',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex')}})
      assert.equal(result.status,1,result.stderr)
      assert.match(result.stderr,version === 4 ? /db:migrate/ : /newer application/)
      assert.deepEqual(await readFile(file),before)
    } finally {await f.close()}
  }
})

test('simultaneous initial opens create one complete schema',async() => {
  const directory = await mkdtemp(path.join(tmpdir(),'lumirror-first-open-'))
  try {
    for (let index=0;index<10;index++) {
      const file=path.join(directory,`database-${index}.sqlite`)
      const results=await runRepositoryWorkers(file,[{operation:'open'},{operation:'open'},{operation:'open'}])
      assert.ok(results.every((result) => result.ok && result.schemaVersion === 5))
      const checked=new RelationalSqliteStorage(file)
      try {
        assert.equal(checked.database.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
        assert.deepEqual(checked.database.prepare('PRAGMA foreign_key_check').all(),[])
      } finally {checked.close()}
    }
  } finally {await rm(directory,{recursive:true,force:true})}
})

test('concurrent reopen recovers a committed WAL after an abrupt exit and discards uncommitted data',async() => {
  const f=await fixture()
  try {
    execFileSync(process.execPath,['--input-type=module','-e',`
      import { DatabaseSync } from 'node:sqlite'
      const db=new DatabaseSync(process.argv[1])
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE recovery_probe(id INTEGER PRIMARY KEY); INSERT INTO recovery_probe VALUES(1); BEGIN IMMEDIATE; INSERT INTO recovery_probe VALUES(2)')
      process.exit(0)
    `,f.databaseFile],{stdio:'pipe'})
    assert.ok((await readFile(`${f.databaseFile}-wal`)).length > 32,'the crash fixture must leave a real WAL to recover')
    const results=await runRepositoryWorkers(f.databaseFile,[{operation:'open'},{operation:'open'},{operation:'open'}])
    assert.ok(results.every((result) => result.ok))
    const storage=new RelationalSqliteStorage(f.databaseFile)
    try {
      assert.deepEqual(storage.database.prepare('SELECT id FROM recovery_probe ORDER BY id').all().map((row) => row.id),[1])
      assert.equal(storage.database.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
      assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(),[])
    } finally {storage.close()}
  } finally {await f.close()}
})

test('a failed transaction leaves neither its data nor a held write lock',async() => {
  const f=await fixture()
  const storage=new RelationalSqliteStorage(f.databaseFile)
  try {
    assert.throws(() => transaction(storage.database,() => {
      storage.database.exec("INSERT INTO settings VALUES(1,'Rollback fixture',120,90)")
      throw new Error('synthetic write failure')
    }),/synthetic write failure/)
    assert.equal(storage.database.prepare('SELECT COUNT(*) AS count FROM settings').get().count,0)
    const second=new RelationalSqliteStorage(f.databaseFile,{busyTimeout:100})
    try {transaction(second.database,() => second.database.exec("INSERT INTO settings VALUES(1,'After rollback',120,90)"))}
    finally {second.close()}
    assert.equal(storage.database.prepare('SELECT system_name FROM settings').get().system_name,'After rollback')
  } finally {storage.close();await f.close()}
})

test('a malformed database fails without retry or file mutation',async() => {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-corrupt-schema-'))
  const file=path.join(directory,'database.sqlite')
  const bytes=Buffer.from('synthetic invalid SQLite fixture'.repeat(32))
  await writeFile(file,bytes)
  try {
    assert.throws(() => new RelationalSqliteStorage(file),(error) => error.errcode === 26)
    assert.deepEqual(await readFile(file),bytes)
    assert.deepEqual(await readdir(directory),['database.sqlite'])
  } finally {await rm(directory,{recursive:true,force:true})}
})
