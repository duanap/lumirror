import path from 'node:path'

const invalid=(name,message)=>{ throw new Error(`${name}: ${message}`) }
function integer(env,name,fallback,min,max) {
  const value=Number(env[name] || fallback)
  if (!Number.isInteger(value) || value<min || value>max) invalid(name,`must be an integer between ${min} and ${max}`)
  return value
}
function directory(env,name) {
  const value=String(env[name] || '').trim()
  if (!value || !path.isAbsolute(value)) invalid(name,'must be an explicit absolute persistent directory')
  const resolved=path.resolve(value),relative=path.relative(process.cwd(),resolved)
  if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) invalid(name,'must be outside the application release directory')
  return resolved
}
export function productionConfiguration(env=process.env) {
  if ((env.APP_ENV || 'production')!=='production') invalid('APP_ENV','must be production')
  const secrets={}
  for (const name of ['ADMIN_TOKEN_SECRET','PUBLIC_TOKEN_SECRET','INVITATION_HASH_SECRET']) {
    const value=String(env[name] || '').trim()
    if (Buffer.byteLength(value)<32 || /replace|example|changeme|your[-_ ]|test[-_ ]|password|default/i.test(value) || new Set(value).size<12) invalid(name,'generate a distinct random secret of at least 32 bytes (for example openssl rand -hex 32)')
    secrets[name]=value
  }
  if (new Set(Object.values(secrets)).size!==3) invalid('secrets','admin, public and invitation keys must be different')
  if ((env.SESSION_COOKIE_SECURE || 'true')!=='true') invalid('SESSION_COOKIE_SECURE','HTTPS production requires secure cookies')
  if (!['false',undefined,''].includes(env.BOOTSTRAP_DEMO_DATA)) invalid('BOOTSTRAP_DEMO_DATA','production demo bootstrapping is disabled; use a local synthetic fixture')
  const origins=String(env.ALLOWED_ORIGINS || '').split(',').map((item)=>item.trim()).filter(Boolean)
  if (!origins.length || origins.some((item)=>{try {const url=new URL(item);return url.protocol!=='https:' || url.origin!==item || Boolean(url.username || url.password)} catch{return true}})) invalid('ALLOWED_ORIGINS','supply HTTPS origins without paths, wildcards or credentials')
  const proxy=env.TRUST_PROXY || 'loopback'
  if (!['loopback','false'].includes(proxy)) invalid('TRUST_PROXY','must be loopback or false')
  const initial=env.INITIAL_ADMIN_PASSWORD || ''
  if (initial && (initial.length<12 || /replace|changeme|example/i.test(initial))) invalid('INITIAL_ADMIN_PASSWORD','must be at least 12 characters and must not be a placeholder')
  if (env.BACKUP_PASSPHRASE && (env.BACKUP_PASSPHRASE.length<12 || /replace|changeme|example/i.test(env.BACKUP_PASSPHRASE))) invalid('BACKUP_PASSPHRASE','use an independent passphrase of at least 12 characters')
  const dataDir=directory(env,'DATA_DIR'),backupDir=directory(env,'BACKUP_DIR')
  if (dataDir===backupDir || backupDir.startsWith(`${dataDir}${path.sep}`)) invalid('BACKUP_DIR','must be separate from DATA_DIR')
  return {APP_ENV:'production',APP_VERSION:env.APP_VERSION || '1.6.0',...secrets,INITIAL_ADMIN_PASSWORD:initial,
    ALLOWED_ORIGINS:origins.join(','),SESSION_COOKIE_SECURE:'true',BOOTSTRAP_DEMO_DATA:'false',TRUST_PROXY:proxy,
    ADMIN_SESSION_SECONDS:integer(env,'ADMIN_SESSION_SECONDS',28800,60,604800),PUBLIC_SESSION_SECONDS:integer(env,'PUBLIC_SESSION_SECONDS',7200,60,14400),TIMED_INVITE_SECONDS:integer(env,'TIMED_INVITE_SECONDS',300,30,3600),
    HOST:env.HOST || '127.0.0.1',PORT:integer(env,'PORT',3020,1,65535),DATA_DIR:dataDir,BACKUP_DIR:backupDir,
    BACKUP_PASSPHRASE:env.BACKUP_PASSPHRASE || '',BACKUP_RETENTION_DAYS:integer(env,'BACKUP_RETENTION_DAYS',30,7,365),MAINTENANCE_ENABLED:env.MAINTENANCE_ENABLED!=='false'}
}
