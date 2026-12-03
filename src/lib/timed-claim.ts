function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}

export async function timedClaimSecret(linkCode: string) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(linkCode))
  const key = `lumirror.timed.claim.${base64url(new Uint8Array(digest))}`
  const existing = sessionStorage.getItem(key)
  if (existing && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)))
  sessionStorage.setItem(key,secret)
  return secret
}
