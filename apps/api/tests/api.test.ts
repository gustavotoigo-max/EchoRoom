import { describe, expect, it, beforeEach } from 'vitest'
import { generateKeyPairSync, createSign } from 'node:crypto'
import worker from '../src/index'
import type { Env } from '../src/env'
import { Db } from '../src/db'
import { chatDeletes, youtubeMaintenance } from '../src/maintenance'
import { LIMITES, zerarLimites } from '../src/ratelimit'

// ---- chaves de teste ---------------------------------------------------------------
const sa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const firebaseKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA = {
  project_id: 'echoroom-test',
  client_email: 'svc@echoroom-test.iam.gserviceaccount.com',
  private_key: sa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
}
const ORIGIN = 'https://gustavotoigo-max.github.io'
const ADMIN = 'discord_111111111111111111'
const env: Env = {
  DISCORD_CLIENT_ID: '1234567890123456789',
  DISCORD_CLIENT_SECRET: 's3cret',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify(SA),
  ALLOWED_ORIGIN: ORIGIN,
  ADMIN_UIDS: ADMIN,
  GOOGLE_CLIENT_ID: 'gclient.apps.googleusercontent.com',
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url')
/** Token de login do Firebase (o que o site manda para a API de admin). */
function idToken(uid: string, opts: { aud?: string; exp?: number; extra?: Record<string, unknown> } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const head = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))
  const body = b64u(
    JSON.stringify({ aud: opts.aud ?? SA.project_id, iss: `https://securetoken.google.com/${opts.aud ?? SA.project_id}`, sub: uid, iat: now, exp: opts.exp ?? now + 3600, dn: 'Gustavo', ...opts.extra }),
  )
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(firebaseKeys.privateKey)
  return `${head}.${body}.${b64u(sig)}`
}

// ---- banco falso (REST do Realtime Database) ------------------------------------------
let tree: Record<string, unknown> = {}
const split = (p: string) => p.split('/').filter(Boolean)
function getAt(parts: string[]): unknown {
  let n: unknown = tree
  for (const k of parts) {
    if (!n || typeof n !== 'object') return null
    n = (n as Record<string, unknown>)[k]
  }
  return n ?? null
}
function prune(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v
  const o: Record<string, unknown> = {}
  for (const [k, c] of Object.entries(v)) {
    const p = prune(c)
    if (p !== null && p !== undefined) o[k] = p
  }
  return Object.keys(o).length ? o : null
}
function setAt(parts: string[], v: unknown) {
  if (!parts.length) {
    tree = (prune(v) as Record<string, unknown>) ?? {}
    return
  }
  let n = tree as Record<string, unknown>
  for (const k of parts.slice(0, -1)) {
    if (!n[k] || typeof n[k] !== 'object') n[k] = {}
    n = n[k] as Record<string, unknown>
  }
  n[parts.at(-1)!] = v
  tree = (prune(tree) as Record<string, unknown>) ?? {}
}
let pushN = 0
/** uids que o Worker mandou apagar do Firebase Authentication. */
let authDeleted: string[] = []
/** E-mails que o Worker mandou para o Resend. */
let mails: { from: string; to: string[]; subject: string; text: string }[] = []
let resendStatus = 200
const discordUser = { id: '222222222222222222', username: 'ana.lima', global_name: 'Ana', avatar: null }

// ---- YouTube falso (oEmbed e Data API v3) ------------------------------------------------
type YtItem = { videoId: string; title: string; author?: string }
let ytVideos: Record<string, { title: string; author: string }> = {}
let ytPlaylists: Record<string, { title: string; items: YtItem[] }> = {}
/** Chamadas feitas ao YouTube (caminho + parâmetros principais). */
let ytCalls: string[] = []
let ytDown = false

function fakeYoutube(url: URL): Response {
  if (ytDown) return new Response('erro', { status: 500 })
  if (url.hostname === 'www.youtube.com') {
    const target = new URL(url.searchParams.get('url')!)
    const id = target.searchParams.get('v') ?? target.searchParams.get('list')!
    ytCalls.push(`oembed:${id}`)
    const v = ytVideos[id] ?? (ytPlaylists[id] && { title: ytPlaylists[id].title, author: 'Canal' })
    return v ? Response.json({ title: v.title, author_name: v.author, type: 'video' }) : new Response('Not Found', { status: 404 })
  }
  const what = url.pathname.split('/').pop()!
  if (url.searchParams.get('key') !== 'ytkey') return Response.json({ error: { code: 400 } }, { status: 400 })
  ytCalls.push(`${what}:${url.searchParams.get('id') ?? url.searchParams.get('playlistId')}`)
  const ids = (url.searchParams.get('id') ?? '').split(',')
  if (what === 'videos') return Response.json({ items: ids.filter((id) => ytVideos[id]).map((id) => ({ id, snippet: { title: ytVideos[id].title, channelTitle: ytVideos[id].author } })) })
  if (what === 'playlists') return Response.json({ items: ids.filter((id) => ytPlaylists[id]).map((id) => ({ id, snippet: { title: ytPlaylists[id].title, channelTitle: 'Canal' } })) })
  const pl = ytPlaylists[url.searchParams.get('playlistId')!]
  if (!pl) return Response.json({ error: { code: 404, errors: [{ reason: 'playlistNotFound' }] } }, { status: 404 })
  const from = Number(url.searchParams.get('pageToken') || 0)
  const page = pl.items.slice(from, from + 50)
  return Response.json({
    ...(from + 50 < pl.items.length ? { nextPageToken: String(from + 50) } : {}),
    items: page.map((it) => ({
      snippet: { title: it.title, resourceId: { videoId: it.videoId }, ...(it.author ? { videoOwnerChannelTitle: it.author } : {}) },
      contentDetails: { videoId: it.videoId },
    })),
  })
}

let fetchCount = 0
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetchCount++
  const url = new URL(String(input))
  const method = init?.method ?? 'GET'
  if (url.hostname === 'discord.com' && url.pathname.endsWith('/oauth2/token')) {
    const body = new URLSearchParams(String(init?.body))
    return body.get('code') === 'ok' ? Response.json({ access_token: 'dtok', token_type: 'Bearer' }) : new Response('no', { status: 400 })
  }
  if (url.hostname === 'discord.com' && url.pathname.endsWith('/users/@me')) return Response.json(discordUser)
  if (url.hostname === 'identitytoolkit.googleapis.com' && url.pathname.endsWith('/accounts:batchDelete')) {
    authDeleted.push(...(JSON.parse(String(init?.body)) as { localIds: string[] }).localIds)
    return Response.json({})
  }
  if (url.hostname === 'www.youtube.com' || (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/youtube/v3/'))) return fakeYoutube(url)
  if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'gtok', expires_in: 3600 })
  if (url.hostname === 'www.googleapis.com') {
    const jwk = firebaseKeys.publicKey.export({ format: 'jwk' })
    return Response.json({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] }, { headers: { 'Cache-Control': 'max-age=60' } })
  }
  if (url.hostname.endsWith('firebaseio.com')) {
    if (url.searchParams.get('access_token') !== 'gtok') return new Response('401', { status: 401 })
    const parts = split(url.pathname.replace(/\.json$/, ''))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (method === 'GET') {
      const v = getAt(parts)
      if (url.searchParams.get('shallow') && v && typeof v === 'object') return Response.json(Object.fromEntries(Object.keys(v).map((k) => [k, true])))
      if (url.searchParams.get('limitToLast') && v && typeof v === 'object') {
        const n = Number(url.searchParams.get('limitToLast'))
        return Response.json(Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).slice(-n)))
      }
      if (url.searchParams.get('startAt') && v && typeof v === 'object') {
        const from = JSON.parse(url.searchParams.get('startAt')!)
        const to = JSON.parse(url.searchParams.get('endAt') ?? '"\uf8ff"')
        return Response.json(Object.fromEntries(Object.entries(v).filter(([k]) => k >= from && k <= to)))
      }
      return Response.json(v)
    }
    if (method === 'PUT') setAt(parts, body)
    if (method === 'DELETE') setAt(parts, null)
    if (method === 'PATCH') for (const [k, v] of Object.entries(body)) setAt([...parts, ...split(k)], v)
    if (method === 'POST') {
      const id = `-N${String(++pushN).padStart(6, '0')}`
      setAt([...parts, id], body)
      return Response.json({ name: id })
    }
    return Response.json(body ?? null)
  }
  if (url.hostname === 'api.resend.com') {
    if (init?.headers && (init.headers as Record<string, string>).Authorization !== 'Bearer re_test') return new Response('401', { status: 401 })
    mails.push(JSON.parse(String(init?.body)))
    return Response.json({ id: 'mail1' }, { status: resendStatus })
  }
  throw new Error('fetch inesperado: ' + url)
}) as typeof fetch

const call = (method: string, path: string, opts: { body?: unknown; token?: string; origin?: string } = {}) =>
  worker.fetch(
    new Request(`https://api.test${path}`, {
      method,
      headers: {
        Origin: opts.origin ?? ORIGIN,
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    env,
  )
const loginAs = (code = 'ok') => call('POST', '/discord', { body: { code, redirectUri: `${ORIGIN}/EchoRoom/` } })
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).claims

describe('login', () => {
  beforeEach(() => {
    tree = {}
  })

  it('cria o token do Firebase e registra o cadastro', async () => {
    const res = await loginAs()
    expect(res.status).toBe(200)
    const data = (await res.json()) as { firebaseToken: string }
    expect(claimsOf(data.firebaseToken).dn).toBe('Ana')
    expect(claimsOf(data.firebaseToken).adm).toBe(undefined)
    const rec = getAt(['admin', 'users', 'discord_222222222222222222']) as { logins: number; firstAt: number }
    expect(rec.logins).toBe(1)
    await loginAs()
    expect((getAt(['admin', 'users', 'discord_222222222222222222']) as { logins: number }).logins).toBe(2)
  })

  it('recusa quem está suspenso', async () => {
    setAt(['admin', 'suspended', 'discord_222222222222222222'], { at: 1, reason: 'spam' })
    const res = await loginAs()
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('suspended')
  })

  it('modo aprovação: cria pedido; depois de aprovado, entra', async () => {
    setAt(['admin', 'config'], { access: 'approval' })
    const res = await loginAs()
    expect(((await res.json()) as { error: string }).error).toBe('pending')
    expect(!!getAt(['admin', 'requests', 'discord_222222222222222222'])).toBe(true)
    setAt(['admin', 'approved', 'discord_222222222222222222'], true)
    expect((await loginAs()).status).toBe(200)
  })

  it('app do celular: sem origem, com o retorno do app', async () => {
    const res = await worker.fetch(
      new Request('https://api.test/discord', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'ok', redirectUri: 'https://api.test/discord/app' }),
      }),
      env,
    )
    expect(res.status).toBe(200)
    // Sem origem e com retorno de outro lugar: recusado.
    const bad = await worker.fetch(
      new Request('https://api.test/discord', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'ok', redirectUri: 'https://evil.com/discord/app' }),
      }),
      env,
    )
    expect(bad.status).toBe(403)
  })

  it('página de retorno repassa só code e state para o app', async () => {
    const res = await worker.fetch(new Request('https://api.test/discord/app?code=abc123&state=1-2-3&x=%3Cscript%3E'), env)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('intent://auth?code=abc123&state=1-2-3#Intent;scheme=echoroom;package=com.echoroom.app;end')
    expect(html).not.toContain('<script>alert')
    expect(html.includes('x=')).toBe(false)
    const evil = await (await worker.fetch(new Request('https://api.test/discord/app?code=%22%3E%3Cimg'), env)).text()
    expect(evil).toContain('intent://auth?#Intent')
  })

  it('recusa origem estranha e code inválido', async () => {
    expect((await call('POST', '/discord', { origin: 'https://evil.com', body: { code: 'ok', redirectUri: `${ORIGIN}/x` } })).status).toBe(403)
    expect((await loginAs('ruim')).status).toBe(401)
  })
})

describe('admin', () => {
  beforeEach(() => {
    tree = {
      admin: {
        users: {
          [ADMIN]: { name: 'Gustavo', username: 'gustoigo', firstAt: Date.now() - 86_400_000 * 3, lastLoginAt: Date.now(), logins: 5 },
          discord_222222222222222222: { name: 'Ana', username: 'ana', firstAt: Date.now(), lastLoginAt: Date.now(), logins: 1 },
        },
      },
      roomIndex: { ABCDE: { createdAt: Date.now(), ownerUid: ADMIN } },
      rooms: {
        ['a'.repeat(64)]: {
          meta: { roomId: 'ABCDE', name: 'Sexta', ownerUid: ADMIN, ownerName: 'Gustavo', createdAt: Date.now() },
          members: { [ADMIN]: { name: 'Gustavo' }, discord_222222222222222222: { name: 'Ana' } },
          participants: {
            [ADMIN]: { conns: { c1: true }, beat: Date.now() },
            guestAAAAAAAAAAAAAAAAAAAAAAAAAA: { conns: { c2: true }, beat: Date.now() - 60_000 },
            // Aba esquecida / conexão que não fechou: sem sinal há 10 min, não conta como online.
            discord_333333333333333333: { conns: { c3: true }, beat: Date.now() - 10 * 60_000 },
            // Sem beat nenhum (registro velho): também não conta.
            discord_444444444444444444: { conns: { c4: true } },
          },
          state: { queue: { 0: { title: 'segredo' } } },
        },
      },
      activity: { [new Date().toISOString().slice(0, 10)]: { [ADMIN]: true, guestAAAAAAAAAAAAAAAAAAAAAAAAAA: true } },
      stats: { daily: { [new Date().toISOString().slice(0, 10)]: { adds: 7, extension: 2 } } },
      users: { discord_222222222222222222: { rooms: { ABCDE: { key: 'a'.repeat(64), name: 'Sexta', role: 'member' } } } },
      profiles: { discord_222222222222222222: { name: 'Ana' } },
    }
  })

  it('exige login de admin', async () => {
    expect((await call('GET', '/admin/overview')).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken('discord_222222222222222222') })).status).toBe(403)
    expect((await call('GET', '/admin/overview', { token: idToken(ADMIN, { aud: 'outro' }) })).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken(ADMIN, { exp: 10 }) })).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken(ADMIN) + 'x' })).status).toBe(401)
  })

  it('visão geral sem conteúdo das salas', async () => {
    const res = await call('GET', '/admin/overview', { token: idToken(ADMIN) })
    expect(res.status).toBe(200)
    const o = (await res.json()) as Record<string, any>
    expect(o.totals.users).toBe(2)
    expect(o.totals.rooms).toBe(1)
    expect(o.now.peopleOnline).toBe(2)
    expect(o.now.guestsOnline).toBe(1)
    expect(o.active.today).toBe(1)
    expect(o.days.at(-1).adds).toBe(7)
    expect(o.days.at(-1).activeGuests).toBe(1)
    expect(JSON.stringify(o).includes('segredo')).toBe(false)
  })

  it('pessoas: lista, detalhe, suspender, reativar', async () => {
    const t = idToken(ADMIN)
    const users = (await (await call('GET', '/admin/users', { token: t })).json()) as any[]
    expect(users.length).toBe(2)
    const ana = 'discord_222222222222222222'
    const detail = (await (await call('GET', `/admin/users/${ana}`, { token: t })).json()) as any
    expect(detail.rooms[0].roomId).toBe('ABCDE')
    expect((await call('POST', `/admin/users/${ana}/suspend`, { token: t, body: { reason: 'spam' } })).status).toBe(200)
    expect((getAt(['admin', 'suspended', ana]) as any).reason).toBe('spam')
    expect((await call('POST', `/admin/users/${ADMIN}/suspend`, { token: t, body: {} })).status).toBe(400)
    await call('POST', `/admin/users/${ana}/unsuspend`, { token: t })
    expect(getAt(['admin', 'suspended', ana])).toBe(null)
  })

  it('apagar cadastro remove perfil, salas da lista e presença', async () => {
    const ana = 'discord_222222222222222222'
    await call('POST', `/admin/users/${ana}/delete`, { token: idToken(ADMIN) })
    expect(getAt(['users', ana])).toBe(null)
    expect(getAt(['profiles', ana])).toBe(null)
    expect(getAt(['rooms', 'a'.repeat(64), 'members', ana])).toBe(null)
    expect(!!getAt(['rooms', 'a'.repeat(64), 'members', ADMIN])).toBe(true)
  })

  it('apagar cadastro solta as formas de entrar e apaga do Authentication', async () => {
    const acct = 'acct_Ezzzzzzzzzzzzzzzzzzzzzzzzzz1'
    setAt(['admin', 'users', acct], { name: 'Teste', username: 'teste', links: { discord: { id: '333333333333333333', username: 'x' }, email: false } })
    setAt(['admin', 'identities', 'discord', '333333333333333333'], acct)
    setAt(['admin', 'identities', 'email', 'Ezzzzzzzzzzzzzzzzzzzzzzzzzz1'], false)
    authDeleted = []
    expect((await call('POST', `/admin/users/${acct}/delete`, { token: idToken(ADMIN) })).status).toBe(200)
    expect(getAt(['admin', 'users', acct])).toBe(null)
    expect(getAt(['admin', 'identities'])).toBe(null)
    expect(authDeleted.sort()).toEqual(['Ezzzzzzzzzzzzzzzzzzzzzzzzzz1', acct])
  })

  it('salas: lista (sem fila), trocar dono, encerrar', async () => {
    const t = idToken(ADMIN)
    const rooms = (await (await call('GET', '/admin/rooms', { token: t })).json()) as any[]
    expect(rooms[0].members).toBe(2)
    expect(rooms[0].online).toBe(2)
    expect(JSON.stringify(rooms).includes('segredo')).toBe(false)
    await call('POST', '/admin/rooms/ABCDE/owner', { token: t, body: { uid: 'discord_222222222222222222' } })
    expect((getAt(['rooms', 'a'.repeat(64), 'meta']) as any).ownerName).toBe('Ana')
    await call('POST', '/admin/rooms/ABCDE/close', { token: t })
    expect(getAt(['rooms', 'a'.repeat(64)])).toBe(null)
    expect(getAt(['roomIndex', 'ABCDE'])).toBe(null)
  })

  it('muitas salas cabem no limite de 50 subrequisições do Worker grátis', async () => {
    for (let i = 0; i < 40; i++) {
      const key = i.toString(16).padStart(64, 'b')
      setAt(['rooms', key], { meta: { roomId: `R${i}`, createdAt: i }, members: { x: true }, participants: { y: { conns: { c: true }, beat: Date.now() } } })
    }
    setAt(['activity', '2020-01-01'], { velho: true })
    const t = idToken(ADMIN)
    for (const path of ['/admin/overview', '/admin/rooms', '/admin/users']) {
      fetchCount = 0
      const res = await call('GET', path, { token: t })
      expect(res.status).toBe(200)
      expect(fetchCount).toBeLessThan(20)
    }
    fetchCount = 0
    const o = (await (await call('GET', '/admin/overview', { token: t })).json()) as any
    expect(o.now.peopleOnline).toBe(42)
    expect(o.active.month).toBe(1)
  })

  it('acesso por aprovação e registro de ações', async () => {
    const t = idToken(ADMIN)
    await call('POST', '/admin/access', { token: t, body: { mode: 'approval' } })
    expect((getAt(['admin', 'config']) as any).access).toBe('approval')
    expect(getAt(['admin', 'approved', 'discord_222222222222222222'])).toBe(true) // quem já tinha cadastro continua
    setAt(['admin', 'requests', 'discord_333333333333333333'], { name: 'João', at: 1 })
    const acc = (await (await call('GET', '/admin/access', { token: t })).json()) as any
    expect(acc.requests.length).toBe(1)
    await call('POST', '/admin/requests/discord_333333333333333333/approve', { token: t })
    expect(getAt(['admin', 'approved', 'discord_333333333333333333'])).toBe(true)
    const log = (await (await call('GET', '/admin/audit', { token: t })).json()) as any[]
    expect(log.map((l) => l.action).join(',')).toBe('aprovar acesso,modo de acesso')
  })

  it('rotina diária grava totais e apaga atividade antiga', async () => {
    setAt(['activity', '2020-01-01'], { x: true })
    await worker.scheduled({}, env)
    const today = new Date().toISOString().slice(0, 10)
    expect((getAt(['admin', 'stats', 'daily', today]) as any).usersTotal).toBe(2)
    expect(getAt(['activity', '2020-01-01'])).toBe(null)
  })
})

describe('contas por e-mail', () => {
  beforeEach(() => {
    tree = {}
  })
  /** Token do usuário de e-mail do Firebase (entrou pelo link). */
  const emailToken = (uid: string, verified = true) =>
    idToken(uid, { extra: { email: `${uid}@x.com`, email_verified: verified, firebase: { sign_in_provider: 'password' } } })
  const emailLogin = (uid: string, body: Record<string, unknown> = {}) => call('POST', '/email', { body: { idToken: emailToken(uid), ...body } })
  const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error
  const discordLink = (token: string) =>
    call('POST', '/discord', { token, body: { code: 'ok', redirectUri: `${ORIGIN}/EchoRoom/`, link: true } })

  it('conta nova pede nome e usuário e vira acct_<uid>', async () => {
    expect(await errorOf(await emailLogin('Eaaaaaaaaaaaaaaaaaaaaaaaaaa1'))).toBe('needs_profile')
    expect(await errorOf(await emailLogin('Eaaaaaaaaaaaaaaaaaaaaaaaaaa1', { name: 'Bia', username: 'Não Vale' }))).toBe('bad_profile')
    const res = await emailLogin('Eaaaaaaaaaaaaaaaaaaaaaaaaaa1', { name: 'Bia', username: '@Bia.Souza' })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { firebaseToken: string; profile: { uid: string } }
    expect(data.profile.uid).toBe('acct_Eaaaaaaaaaaaaaaaaaaaaaaaaaa1')
    const claims = claimsOf(data.firebaseToken)
    expect(claims.un).toBe('bia.souza')
    expect(String(claims.av).startsWith('data:image/svg+xml,')).toBe(true)
    // Na próxima vez entra direto, sem pedir o perfil.
    expect((await emailLogin('Eaaaaaaaaaaaaaaaaaaaaaaaaaa1')).status).toBe(200)
  })

  it('recusa e-mail não confirmado e usuário repetido', async () => {
    const bad = await call('POST', '/email', { body: { idToken: emailToken('Ebbbbbbbbbbbbbbbbbbbbbbbbbb1', false) } })
    expect(await errorOf(bad)).toBe('email_unverified')
    setAt(['admin', 'users', 'discord_222222222222222222'], { name: 'Ana', username: 'ana.lima' })
    expect(await errorOf(await emailLogin('Ebbbbbbbbbbbbbbbbbbbbbbbbbb1', { name: 'Ana 2', username: 'ana.lima' }))).toBe('username_taken')
  })

  it('limite de 90 contas: a nova vira pedido; aprovada, entra', async () => {
    for (let i = 0; i < 90; i++) setAt(['admin', 'users', `discord_${String(i).padStart(18, '0')}`], { name: `p${i}`, username: `p${i}` })
    const res = await emailLogin('Ecccccccccccccccccccccccccc1', { name: 'Caio', username: 'caio' })
    expect(res.status).toBe(403)
    expect(await errorOf(res)).toBe('full')
    expect(!!getAt(['admin', 'requests', 'acct_Ecccccccccccccccccccccccccc1'])).toBe(true)
    // Quem já tem conta continua entrando.
    expect((await loginAs()).status).toBe(403) // Ana ainda não tem conta: também não cabe
    setAt(['admin', 'users', 'discord_222222222222222222'], { name: 'Ana', username: 'ana.lima' })
    expect((await loginAs()).status).toBe(200)
    setAt(['admin', 'approved', 'acct_Ecccccccccccccccccccccccccc1'], true)
    expect((await emailLogin('Ecccccccccccccccccccccccccc1', { name: 'Caio', username: 'caio' })).status).toBe(200)
  })

  it('conta antiga do Discord vincula e-mail e entra por ele na mesma conta', async () => {
    await loginAs()
    const ana = idToken('discord_222222222222222222')
    expect((await call('POST', '/link/email', { token: ana, body: { idToken: emailToken('Edddddddddddddddddddddddddd1') } })).status).toBe(200)
    const res = await emailLogin('Edddddddddddddddddddddddddd1')
    expect(((await res.json()) as { profile: { uid: string } }).profile.uid).toBe('discord_222222222222222222')
    const info = (await (await call('GET', '/account', { token: ana })).json()) as { methods: { discord: unknown; email: boolean } }
    expect(info.methods).toEqual({ discord: { username: 'ana.lima' }, email: true, google: null })
  })

  it('conta por e-mail vincula o Discord; Discord com conta própria é recusado', async () => {
    await emailLogin('Eeeeeeeeeeeeeeeeeeeeeeeeeee1', { name: 'Edu', username: 'edu' })
    const edu = idToken('acct_Eeeeeeeeeeeeeeeeeeeeeeeeeee1')
    expect((await discordLink(edu)).status).toBe(200)
    const res = await loginAs()
    const data = (await res.json()) as { firebaseToken: string }
    expect(JSON.parse(Buffer.from(data.firebaseToken.split('.')[1], 'base64url').toString()).uid).toBe('acct_Eeeeeeeeeeeeeeeeeeeeeeeeeee1')
    expect(claimsOf(data.firebaseToken).dn).toBe('Edu')
    // Outra conta tentando o mesmo Discord.
    await emailLogin('Efffffffffffffffffffffffffff', { name: 'Fê', username: 'fe' })
    expect(await errorOf(await discordLink(idToken('acct_Efffffffffffffffffffffffffff')))).toBe('discord_in_use')
  })

  it('desvincular: nunca a última forma; depois o Discord desvinculado não entra', async () => {
    await loginAs()
    const ana = idToken('discord_222222222222222222')
    expect(await errorOf(await call('POST', '/unlink', { token: ana, body: { provider: 'discord' } }))).toBe('last_method')
    await call('POST', '/link/email', { token: ana, body: { idToken: emailToken('Egggggggggggggggggggggggggg1') } })
    expect((await call('POST', '/unlink', { token: ana, body: { provider: 'discord' } })).status).toBe(200)
    expect(await errorOf(await loginAs())).toBe('unlinked')
    // Vincular de novo (logado pelo e-mail) volta a valer.
    expect((await discordLink(ana)).status).toBe(200)
    expect((await loginAs()).status).toBe(200)
  })

  it('exige login para vincular e ver a conta; convidado não vale', async () => {
    expect((await call('GET', '/account')).status).toBe(401)
    expect((await call('GET', '/account', { token: idToken('guestAAAAAAAAAAAAAAAAAAAAAAAAAA') })).status).toBe(401)
  })

  it('página do celular repassa só os parâmetros do link', async () => {
    const res = await worker.fetch(new Request('https://api.test/email/app?apiKey=k1&oobCode=c-2&mode=signIn&x=%3Cb%3E'), env)
    const html = await res.text()
    expect(html).toContain('intent://email?apiKey=k1&oobCode=c-2&mode=signIn#Intent')
    expect(html.includes('x=')).toBe(false)
  })
})

describe('login com Google', () => {
  beforeEach(() => {
    tree = {}
  })
  /** ID token do "Fazer login com o Google". */
  const googleCred = (sub: string, opts: { aud?: string; name?: string } = {}) => {
    const now = Math.floor(Date.now() / 1000)
    const head = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))
    const body = b64u(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: opts.aud ?? env.GOOGLE_CLIENT_ID,
        sub,
        email: 'mesmo@gmail.com',
        name: opts.name ?? 'Gabi Google',
        picture: 'https://lh3.googleusercontent.com/a/abc=s96-c',
        iat: now,
        exp: now + 3600,
      }),
    )
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(firebaseKeys.privateKey)
    return `${head}.${body}.${b64u(sig)}`
  }
  const google = (sub: string, body: Record<string, unknown> = {}, token?: string) =>
    call('POST', '/google', { token, body: { credential: googleCred(sub), ...body } })
  const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error

  it('conta nova vira acct_g_<sub>, com a foto do Google', async () => {
    expect(await errorOf(await google('100000000000000000001'))).toBe('needs_profile')
    const res = await google('100000000000000000001', { username: 'gabi' })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { firebaseToken: string; profile: { uid: string; name: string } }
    expect(data.profile.uid).toBe('acct_g_100000000000000000001')
    expect(data.profile.name).toBe('Gabi Google')
    expect(claimsOf(data.firebaseToken).av).toBe('https://lh3.googleusercontent.com/a/abc=s96-c')
    expect((await google('100000000000000000001')).status).toBe(200)
  })

  it('recusa token de outro Client ID', async () => {
    const res = await call('POST', '/google', { body: { credential: googleCred('100000000000000000002', { aud: 'outro' }) } })
    expect(await errorOf(res)).toBe('google_rejected')
  })

  it('conta do Discord vincula o Google e entra por ele; nunca junta pelo e-mail', async () => {
    await loginAs()
    const ana = idToken('discord_222222222222222222')
    expect((await google('100000000000000000003', { link: true }, ana)).status).toBe(200)
    const res = await google('100000000000000000003')
    expect(((await res.json()) as { profile: { uid: string } }).profile.uid).toBe('discord_222222222222222222')
    const info = (await (await call('GET', '/account', { token: ana })).json()) as { methods: unknown }
    expect(info.methods).toEqual({ discord: { username: 'ana.lima' }, email: false, google: { name: 'Gabi Google' } })
    // Outra conta Google com o mesmo e-mail continua sendo outra conta.
    expect(await errorOf(await google('100000000000000000004'))).toBe('needs_profile')
  })

  it('Google com conta própria não vai para outra; desvincular o próprio Google', async () => {
    await google('100000000000000000005', { username: 'gabi5' })
    await loginAs()
    const ana = idToken('discord_222222222222222222')
    expect(await errorOf(await google('100000000000000000005', { link: true }, ana))).toBe('google_in_use')
    const gabi = idToken('acct_g_100000000000000000005')
    expect(await errorOf(await call('POST', '/unlink', { token: gabi, body: { provider: 'google' } }))).toBe('last_method')
    // O Discord da Ana já tem conta própria: o vínculo é recusado.
    const link = await call('POST', '/discord', { token: gabi, body: { code: 'ok', redirectUri: `${ORIGIN}/EchoRoom/`, link: true } })
    expect(await errorOf(link)).toBe('discord_in_use')
    // Com um e-mail vinculado, o próprio Google pode sair; depois ele não entra mais.
    const emailTok = idToken('Ehhhhhhhhhhhhhhhhhhhhhhhhhh1', { extra: { email_verified: true, firebase: { sign_in_provider: 'password' } } })
    expect((await call('POST', '/link/email', { token: gabi, body: { idToken: emailTok } })).status).toBe(200)
    expect((await call('POST', '/unlink', { token: gabi, body: { provider: 'google' } })).status).toBe(200)
    expect(await errorOf(await google('100000000000000000005'))).toBe('unlinked')
  })
})

describe('handoff (app do Windows entra com a conta do navegador)', () => {
  beforeEach(() => {
    tree = {}
  })
  const UID = 'discord_222222222222222222'

  it('devolve um token da mesma conta para quem já está logado', async () => {
    await loginAs()
    const res = await call('POST', '/handoff', { token: idToken(UID) })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { firebaseToken: string; profile: { uid: string; name: string } }
    expect(data.profile.uid).toBe(UID)
    expect(claimsOf(data.firebaseToken).dn).toBe('Ana')
    // Token curto (5 min) e login registrado no painel do admin.
    const payload = JSON.parse(Buffer.from(data.firebaseToken.split('.')[1], 'base64url').toString()) as { iat: number; exp: number }
    expect(payload.exp - payload.iat).toBe(300)
    expect((tree.admin as { users: Record<string, { logins: number }> }).users[UID].logins).toBe(2)
  })

  it('exige login, conta existente, origem do site e respeita a suspensão', async () => {
    expect((await call('POST', '/handoff')).status).toBe(401)
    expect((await call('POST', '/handoff', { token: idToken(UID) })).status).toBe(404)
    await loginAs()
    expect((await call('POST', '/handoff', { token: idToken(UID), origin: 'https://evil.example' })).status).toBe(403)
    tree = { ...tree, admin: { ...(tree.admin as object), suspended: { [UID]: true } } }
    expect((await call('POST', '/handoff', { token: idToken(UID) })).status).toBe(403)
  })
})

describe('metadados do YouTube', () => {
  const keyEnv: Env = { ...env, YOUTUBE_API_KEY: 'ytkey' }
  const get = (path: string, e: Env = env) => worker.fetch(new Request(`https://api.test${path}`, { headers: { Origin: ORIGIN } }), e)
  beforeEach(() => {
    ytVideos = { dQw4w9WgXcQ: { title: 'Never Gonna Give You Up', author: 'Rick Astley' } }
    ytPlaylists = {}
    ytCalls = []
    ytDown = false
  })

  it('/yt/video devolve título e autor pelo oEmbed, com CORS', async () => {
    const res = await get('/yt/video?id=dQw4w9WgXcQ')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ title: 'Never Gonna Give You Up', author: 'Rick Astley' })
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(ytCalls).toEqual(['oembed:dQw4w9WgXcQ'])
  })

  it('/yt/video: id inválido 400, inexistente 404, YouTube fora 502', async () => {
    expect((await get('/yt/video?id=curto')).status).toBe(400)
    expect((await get('/yt/video?id=dQw4w9WgXc%22')).status).toBe(400)
    expect((await get('/yt/video?id=aaaaaaaaaaa')).status).toBe(404)
    ytDown = true
    expect((await get('/yt/video?id=dQw4w9WgXcQ')).status).toBe(502)
  })

  it('/yt/playlist sem chave responde 503 not_configured', async () => {
    const res = await get('/yt/playlist?list=PLabcdefghij')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'not_configured' })
  })

  it('/yt/playlist lê até 4 páginas (200 itens) e pula privadas e apagadas', async () => {
    const items: YtItem[] = Array.from({ length: 260 }, (_, i) => ({ videoId: `v${String(i).padStart(10, '0')}`, title: `Música ${i}`, author: 'Banda' }))
    items[1] = { videoId: 'priv0000000', title: 'Private video' }
    items[2] = { videoId: 'dele0000000', title: 'Deleted video' }
    ytPlaylists = { PLabcdefghij: { title: 'Minha lista', items } }
    const res = await get('/yt/playlist?list=PLabcdefghij', keyEnv)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { title: string; items: YtItem[] }
    expect(body.title).toBe('Minha lista')
    expect(body.items.length).toBe(198) // 200 lidos menos a privada e a apagada
    expect(body.items[0]).toEqual({ videoId: 'v0000000000', title: 'Música 0', author: 'Banda' })
    expect(body.items.some((it) => it.videoId.startsWith('priv') || it.videoId.startsWith('dele'))).toBe(false)
    // playlists.list + 4 páginas de 50 (cota limitada a 5 unidades).
    expect(ytCalls.filter((c) => c.startsWith('playlistItems')).length).toBe(4)
  })

  it('/yt/playlist: id inválido 400, inexistente 404, erro da API 502', async () => {
    expect((await get('/yt/playlist?list=curto', keyEnv)).status).toBe(400)
    expect((await get('/yt/playlist?list=PLnaoexiste1', keyEnv)).status).toBe(404)
    ytDown = true
    expect((await get('/yt/playlist?list=PLnaoexiste1', keyEnv)).status).toBe(502)
  })
})

describe('rotina diária: títulos do YouTube e bate-papo', () => {
  const NOW = Date.UTC(2026, 10, 10)
  const DAY = 86_400_000
  const ROOM = 'a'.repeat(64)
  const db = () => new Db(SA, env)
  beforeEach(() => {
    tree = {}
    ytCalls = []
    ytDown = false
    ytVideos = {
      AAAAAAAAAAA: { title: 'Título novo A', author: 'Autor A' },
      BBBBBBBBBBB: { title: 'Título B', author: 'Autor B' },
      DDDDDDDDDDD: { title: 'Título novo D', author: 'Autor D' },
    }
    ytPlaylists = { PLlista0001: { title: 'Lista nova', items: [] } }
  })

  it('chatDeletes guarda as 200 mais recentes e nada com mais de 30 dias', () => {
    const chat: Record<string, { at: number }> = {}
    for (let i = 0; i < 205; i++) chat[`m${String(i).padStart(4, '0')}`] = { at: NOW - i * 1000 }
    chat.velha = { at: NOW - 31 * DAY }
    chat.semData = {} as { at: number }
    const del = chatDeletes(chat, NOW)
    expect(del.length).toBe(7) // 5 além das 200 + velha + semData
    expect(del).toContain('velha')
    expect(del).toContain('semData')
    expect(del).toContain('m0204')
    expect(del).not.toContain('m0000')
    expect(chatDeletes({ a: { at: NOW - 40 * DAY }, b: { at: NOW } }, NOW)).toEqual(['a'])
  })

  it('atualiza títulos vencidos pela Data API, apaga sumidos e poda o chat', async () => {
    const chat: Record<string, unknown> = {}
    for (let i = 0; i < 203; i++) chat[`msg${String(i).padStart(8, '0')}`] = { uid: 'u', name: 'n', text: 't', at: NOW - i * 1000 }
    chat.msgantiga00 = { uid: 'u', name: 'n', text: 't', at: NOW - 31 * DAY }
    setAt(['rooms', ROOM], {
      meta: { roomId: 'ABCDE', createdAt: 1 },
      chat,
      library: {
        tracks: {
          AAAAAAAAAAA: { title: 'Título velho A', author: 'x', count: 2, lastAt: NOW - 40 * DAY },
          BBBBBBBBBBB: { title: 'Título B', author: 'Autor B', count: 1, lastAt: NOW - 2 * DAY },
          CCCCCCCCCCC: { title: 'Sumiu', author: 'y', count: 1, lastAt: NOW - 40 * DAY },
        },
        playlists: { PLlista0001: { title: 'Lista velha', size: 3, count: 1, lastAt: NOW - 50 * DAY } },
      },
      playlists: {
        p1: { kind: 'room', name: 'Sala', createdBy: 'u', tracks: { t0: { videoId: 'DDDDDDDDDDD', title: 'Velho D', author: 'z', at: 1 } } },
      },
    })
    setAt(['users', 'discord_1', 'playlists', 'q1'], {
      name: 'Minha',
      tracks: {
        t0: { videoId: 'CCCCCCCCCCC', title: 'Sumiu', author: 'y', at: NOW - 60 * DAY },
        t1: { videoId: 'BBBBBBBBBBB', title: 'Título B', author: 'Autor B', at: NOW - DAY, titledAt: NOW - DAY },
      },
    })
    const report = await youtubeMaintenance(db(), { apiKey: 'ytkey', now: NOW })
    expect(report).toMatchObject({ entities: 2, refreshed: 3, gone: 2, pending: 0, chatDeleted: 4 })

    const room = (tree.rooms as any)[ROOM]
    expect(Object.keys(room.chat).length).toBe(200)
    expect(room.chat.msgantiga00).toBeUndefined()
    expect(room.library.tracks.AAAAAAAAAAA).toMatchObject({ title: 'Título novo A', author: 'Autor A', count: 2, titledAt: NOW })
    expect(room.library.tracks.BBBBBBBBBBB.titledAt).toBe(NOW - 2 * DAY) // ainda vale: só ganha a data
    expect(room.library.tracks.BBBBBBBBBBB.title).toBe('Título B')
    expect(room.library.tracks.CCCCCCCCCCC).toBeUndefined() // vídeo sumiu: sai das sugestões
    expect(room.library.playlists.PLlista0001).toMatchObject({ title: 'Lista nova', titledAt: NOW })
    expect(room.playlists.p1.tracks.t0).toMatchObject({ videoId: 'DDDDDDDDDDD', title: 'Título novo D', author: 'Autor D', at: 1, titledAt: NOW })
    const mine = (tree.users as any).discord_1.playlists.q1.tracks
    expect(mine.t0).toEqual({ videoId: 'CCCCCCCCCCC', at: NOW - 60 * DAY }) // fica só o id
    expect(mine.t1.title).toBe('Título B')
    // Uma chamada de videos.list para os 3 vídeos vencidos e uma de playlists.list.
    expect(ytCalls.filter((c) => c.startsWith('videos')).length).toBe(1)
    expect(ytCalls.filter((c) => c.startsWith('playlists')).length).toBe(1)
  })

  it('sem chave usa o oEmbed com limite; erro do YouTube não apaga nada', async () => {
    setAt(['users', 'discord_1', 'playlists', 'q1', 'tracks'], {
      t0: { videoId: 'AAAAAAAAAAA', title: 'Velho A', at: NOW - 40 * DAY },
      t1: { videoId: 'CCCCCCCCCCC', title: 'Velho C', at: NOW - 50 * DAY },
    })
    ytDown = true
    let report = await youtubeMaintenance(db(), { now: NOW })
    expect(report).toMatchObject({ refreshed: 0, gone: 0, pending: 2 })
    expect((tree.users as any).discord_1.playlists.q1.tracks.t1.title).toBe('Velho C')

    ytDown = false
    ytCalls = []
    report = await youtubeMaintenance(db(), { now: NOW, oembedPerRun: 1 })
    expect(ytCalls).toEqual(['oembed:CCCCCCCCCCC']) // o mais antigo primeiro
    expect(report).toMatchObject({ refreshed: 0, gone: 1, pending: 1 })
    report = await youtubeMaintenance(db(), { now: NOW, oembedPerRun: 1 })
    expect(report).toMatchObject({ refreshed: 1, gone: 0, pending: 0 })
    expect((tree.users as any).discord_1.playlists.q1.tracks.t0).toMatchObject({ title: 'Título novo A', author: 'Autor A', titledAt: NOW })
  })

  it('continua de onde parou a cada execução', async () => {
    for (const u of ['discord_1', 'discord_2', 'discord_3']) setAt(['users', u, 'rooms', 'x'], { key: 'k', name: 'n' })
    setAt(['rooms', ROOM, 'meta'], { roomId: 'ABCDE', createdAt: 1 })
    const seen: unknown[] = []
    for (let i = 0; i < 5; i++) {
      await youtubeMaintenance(db(), { now: NOW, entitiesPerRun: 2 })
      seen.push(getAt(['admin', 'maintenance', 'cursor']))
    }
    expect(seen).toEqual([`users/discord_1`, `users/discord_3`, `users/discord_1`, `users/discord_3`, `users/discord_1`])
  })

  it('o cron roda a manutenção junto com os totais', async () => {
    setAt(['users', 'discord_1', 'playlists', 'q1', 'tracks', 't0'], { videoId: 'AAAAAAAAAAA', title: 'Velho', at: 5 })
    await worker.scheduled({}, { ...env, YOUTUBE_API_KEY: 'ytkey' })
    expect((tree.users as any).discord_1.playlists.q1.tracks.t0.title).toBe('Título novo A')
    expect(getAt(['admin', 'maintenance', 'lastRun'])).toMatchObject({ refreshed: 1 })
  })
})

describe('sugestões do app', () => {
  const UID = 'discord_222222222222222222'
  const mailEnv: Env = { ...env, RESEND_API_KEY: 're_test', FEEDBACK_TO: 'dono@example.com' }
  const send = (body: unknown, opts: { token?: string; origin?: string; e?: Env } = {}) =>
    worker.fetch(
      new Request('https://api.test/feedback', {
        method: 'POST',
        headers: {
          Origin: opts.origin ?? ORIGIN,
          'Content-Type': 'application/json',
          ...(opts.token === '' ? {} : { Authorization: `Bearer ${opts.token ?? idToken(UID)}` }),
        },
        body: JSON.stringify(body),
      }),
      opts.e ?? mailEnv,
    )
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error
  beforeEach(async () => {
    tree = {}
    mails = []
    resendStatus = 200
    await loginAs()
  })

  it('manda por e-mail (texto puro) com nome, sala e versão, e guarda uma cópia', async () => {
    const res = await send({ text: '  Coloca tema claro <b>pf</b>  ', room: 'ABC123', version: '0.7.0' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { left: number }).left).toBe(2)
    expect(mails).toHaveLength(1)
    expect(mails[0].to).toEqual(['dono@example.com'])
    expect(mails[0].subject).toBe('Sugestão de Ana')
    expect(mails[0].text.startsWith('Coloca tema claro <b>pf</b>\n')).toBe(true)
    expect(mails[0].text).toContain('De: Ana (@ana.lima)')
    expect(mails[0].text).toContain('Sala: ABC123')
    expect(mails[0].text).toContain('App: 0.7.0')
    const saved = Object.values((tree.admin as { feedback: Record<string, { text: string; uid: string; emailed?: boolean }> }).feedback)
    expect(saved).toEqual([expect.objectContaining({ text: 'Coloca tema claro <b>pf</b>', uid: UID, emailed: true })])
  })

  it('aceita até 300 caracteres e recusa vazio ou maior', async () => {
    expect((await send({ text: 'é'.repeat(300) })).status).toBe(200)
    const long = await send({ text: 'a'.repeat(301) })
    expect(long.status).toBe(400)
    expect(await errorOf(long)).toBe('feedback_too_long')
    expect(await errorOf(await send({ text: '   ' }))).toBe('feedback_empty')
    expect(await errorOf(await send({ text: 42 }))).toBe('feedback_empty')
  })

  it('no máximo 3 por pessoa por dia', async () => {
    for (let i = 0; i < 3; i++) expect((await send({ text: `ideia ${i}` })).status).toBe(200)
    const res = await send({ text: 'mais uma' })
    expect(res.status).toBe(429)
    expect(await errorOf(res)).toBe('feedback_limit')
    expect(mails).toHaveLength(3)
  })

  it('exige login, origem do site e conta não suspensa', async () => {
    expect((await send({ text: 'oi' }, { token: '' })).status).toBe(401)
    expect((await send({ text: 'oi' }, { token: idToken('guestAAAAAAAAAAAAAAAAAAAAAAAAAA') })).status).toBe(401)
    expect((await send({ text: 'oi' }, { origin: 'https://evil.example' })).status).toBe(403)
    tree = { ...tree, admin: { ...(tree.admin as object), suspended: { [UID]: true } } }
    expect((await send({ text: 'oi' })).status).toBe(403)
    expect(mails).toHaveLength(0)
  })

  it('sem Resend configurado (ou se ele falhar) a sugestão fica guardada', async () => {
    expect((await send({ text: 'sem e-mail' }, { e: env })).status).toBe(200)
    resendStatus = 500
    expect((await send({ text: 'resend fora' })).status).toBe(200)
    const saved = Object.values((tree.admin as { feedback: Record<string, { emailed?: boolean }> }).feedback)
    expect(saved.map((f) => f.emailed ?? false)).toEqual([false, false])
  })
})

describe('origem das pessoas (links pessoais, chegada, primeira visita)', () => {
  const KEY = 'a'.repeat(64)
  const OWNER = 'discord_333333333333333333'
  const ANA = 'discord_222222222222222222'
  const GUEST = 'guestBBBBBBBBBBBBBBBBBBBBBBBBBB'
  const post = (path: string, uid: string, body: unknown) => call('POST', path, { token: idToken(uid), body })
  const room = () => ({
    roomIndex: { ABX72: { ownerUid: OWNER, createdAt: 1 } },
    rooms: {
      [KEY]: {
        meta: { roomId: 'ABX72', name: 'Sala da galera', ownerUid: OWNER, createdAt: 1 },
        members: { [OWNER]: { name: 'Dono' } },
        participants: { [OWNER]: { name: 'Dono', conns: { c1: true } } },
      },
    },
  })
  const rooms = () => (tree.rooms as Record<string, { members: Record<string, unknown> }>)[KEY]
  const admin = () => tree.admin as Record<string, Record<string, unknown>>
  beforeEach(() => {
    tree = room()
  })

  it('só quem é da sala gera link; o link vale 24 h e diz quem gerou', async () => {
    expect((await post('/ref/link', ANA, { roomId: 'ABX72', roomKey: KEY })).status).toBe(403)
    expect((await post('/ref/link', OWNER, { roomId: 'ZZZZZ', roomKey: KEY })).status).toBe(404)
    const res = await post('/ref/link', OWNER, { roomId: 'abx72', roomKey: KEY })
    expect(res.status).toBe(200)
    const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: number }
    expect(expiresAt - Date.now()).toBeGreaterThan(23.9 * 3600_000)
    const check = await call('GET', `/ref/link?t=${token}`)
    expect(await check.json()).toEqual({ ok: true, roomId: 'ABX72', fromName: 'Dono', expiresAt })
    expect((await call('GET', '/ref/link?t=naoexiste12')).status).toBe(404)
    ;(admin().refLinks[token] as { expiresAt: number }).expiresAt = Date.now() - 1
    const old = await call('GET', `/ref/link?t=${token}`)
    expect(old.status).toBe(410)
    expect(((await old.json()) as { error: string }).error).toBe('link_expired')
  })

  it('primeira entrada pelo link registra quem gerou, quando e quem estava na sala (só uma vez)', async () => {
    const { token } = (await (await post('/ref/link', OWNER, { roomId: 'ABX72', roomKey: KEY })).json()) as { token: string }
    rooms().members[GUEST] = { name: 'Bia' }
    const res = await post('/ref/arrival', GUEST, { roomId: 'ABX72', roomKey: KEY, ref: token })
    expect(await res.json()).toEqual({ ok: true, recorded: true, via: 'link' })
    const a = (admin().arrivals[GUEST] as Record<string, Record<string, unknown>>).ABX72
    expect(a).toMatchObject({ via: 'link', fromUid: OWNER, fromName: 'Dono', roomName: 'Sala da galera' })
    expect(Object.values(a.present as object)).toEqual([{ uid: OWNER, name: 'Dono' }])
    expect(typeof a.sentAt).toBe('number')
    const again = await post('/ref/arrival', GUEST, { roomId: 'ABX72', roomKey: KEY })
    expect(((await again.json()) as { recorded: boolean }).recorded).toBe(false)
  })

  it('sem link: dono, convite pelo site ou sem origem', async () => {
    expect(((await (await post('/ref/arrival', OWNER, { roomId: 'ABX72', roomKey: KEY })).json()) as { via: string }).via).toBe('owner')
    rooms().members[ANA] = { name: 'Ana' }
    const inv = await post('/ref/arrival', ANA, { roomId: 'ABX72', roomKey: KEY, invite: { fromUid: OWNER, sentAt: Date.now() - 1000 } })
    expect(((await inv.json()) as { via: string }).via).toBe('invite')
    rooms().members[GUEST] = { name: 'Bia' }
    const fake = await post('/ref/arrival', GUEST, { roomId: 'ABX72', roomKey: KEY, invite: { fromUid: 'discord_999999999999999999' }, ref: 'qualquer1234' })
    expect(((await fake.json()) as { via: string }).via).toBe('code')
  })

  it('conta nova guarda a primeira visita e quem trouxe; a pergunta é opcional e aparece uma vez', async () => {
    const { token } = (await (await post('/ref/link', OWNER, { roomId: 'ABX72', roomKey: KEY })).json()) as { token: string }
    await loginAs()
    const visit = { at: Date.now() - 5000, landing: '/', referrer: 'www.google.com', source: 'instagram', medium: '', campaign: 'natal' }
    const res = await post('/ref/origin', ANA, { firstVisit: visit, ref: token })
    expect(await res.json()).toEqual({ ok: true, ask: true })
    expect(admin().origins[ANA]).toMatchObject({ firstVisit: visit, invitedBy: { uid: OWNER, name: 'Dono', via: 'link', roomId: 'ABX72' } })
    expect((await post('/ref/heard', ANA, { answer: 'tiktok' })).status).toBe(400)
    expect((await post('/ref/heard', ANA, { answer: 'redes', detail: 'Instagram do Gustavo' })).status).toBe(200)
    expect(admin().origins[ANA]).toMatchObject({ heard: 'redes', heardDetail: 'Instagram do Gustavo', heardSkipped: false })
    expect(await (await post('/ref/origin', ANA, {})).json()).toEqual({ ok: true, ask: false })
    // Aparece na tela da pessoa no admin.
    const detail = (await (await call('GET', `/admin/users/${ANA}`, { token: idToken(ADMIN) })).json()) as { origin: { invitedBy: { name: string }; heard: string } }
    expect(detail.origin.invitedBy.name).toBe('Dono')
    expect(detail.origin.heard).toBe('redes')
  })

  it('conta antiga e convidado não ganham origem', async () => {
    await loginAs()
    ;(admin().users[ANA] as { firstAt: number }).firstAt = Date.now() - 30 * 86400_000
    expect(await (await post('/ref/origin', ANA, { firstVisit: { at: 1, landing: '/' } })).json()).toEqual({ ok: true, ask: false })
    expect(admin().origins).toBeUndefined()
    expect((await post('/ref/origin', GUEST, {})).status).toBe(401)
  })
})

describe('apoio (Pix): selo de apoiador e medidor', () => {
  const ANA = 'discord_222222222222222222'
  const BIA = 'acct_bbbbbbbbbbbbbbbbbbbb'
  const admin = () => tree.admin as Record<string, Record<string, unknown>>
  beforeEach(() => {
    tree = {
      admin: {
        users: {
          [ANA]: { name: 'Ana', avatar: 'https://cdn/ana.png', firstAt: 1, lastLoginAt: 2 },
          [BIA]: { name: 'Bia', firstAt: 1, lastLoginAt: 3 },
        },
      },
    }
  })

  it('sem nada configurado, o medidor começa com meta de R$ 100 e nada arrecadado', async () => {
    const res = await call('GET', '/support')
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toContain('public')
    const body = (await res.json()) as { meter: { goal: number; raised: number; month: string }; supporters: unknown[]; uids?: unknown }
    expect(body.meter.goal).toBe(100)
    expect(body.meter.raised).toBe(0)
    expect(body.meter.month).toMatch(/^\d{4}-\d{2}$/)
    expect(body.supporters).toEqual([])
    expect(body.uids).toBeUndefined()
  })

  it('só admin marca apoiador e muda o medidor; aparece em Pessoas e no registro', async () => {
    const asAdmin = { token: idToken(ADMIN) }
    expect((await call('POST', '/admin/support/supporter', { token: idToken(ANA), body: { uid: ANA, on: true } })).status).toBe(403)
    expect((await call('POST', '/admin/support/supporter', { ...asAdmin, body: { uid: 'discord_999999999999999999', on: true } })).status).toBe(404)
    expect((await call('POST', '/admin/support/supporter', { ...asAdmin, body: { uid: ANA, on: true } })).status).toBe(200)
    expect((await call('POST', '/admin/support/meter', { ...asAdmin, body: { goal: 100, raised: -1 } })).status).toBe(400)
    const meter = await call('POST', '/admin/support/meter', { ...asAdmin, body: { goal: '120,50', raised: 30 } })
    expect(await meter.json()).toMatchObject({ goal: 120.5, raised: 30 })

    const users = (await (await call('GET', '/admin/users', asAdmin)).json()) as { uid: string; supporter: boolean }[]
    expect(users.find((u) => u.uid === ANA)?.supporter).toBe(true)
    expect(users.find((u) => u.uid === BIA)?.supporter).toBe(false)
    const all = (await (await call('GET', '/admin/support', asAdmin)).json()) as { supporters: { uid: string; name: string; public: boolean }[] }
    expect(all.supporters).toEqual([expect.objectContaining({ uid: ANA, name: 'Ana', public: false })])
    const audit = Object.values(admin().audit as Record<string, { action: string }>).map((a) => a.action)
    expect(audit).toEqual(expect.arrayContaining(['marcar apoiador', 'medidor de apoio']))

    // Público: medidor novo; Ana ainda não aceitou aparecer.
    const pub = (await (await call('GET', '/support')).json()) as { meter: { goal: number; raised: number }; supporters: unknown[] }
    expect(pub.meter).toMatchObject({ goal: 120.5, raised: 30 })
    expect(pub.supporters).toEqual([])
  })

  it('com login vê os selos; o apoiador escolhe aparecer na página pública', async () => {
    await call('POST', '/admin/support/supporter', { token: idToken(ADMIN), body: { uid: ANA, on: true } })
    const asBia = (await (await call('GET', '/support', { token: idToken(BIA) })).json()) as { uids: string[]; me: unknown }
    expect(asBia.uids).toEqual([ANA])
    expect(asBia.me).toEqual({ supporter: false, public: false })
    expect((await call('POST', '/support/public', { token: idToken(BIA), body: { show: true } })).status).toBe(403)
    expect((await call('POST', '/support/public', { body: { show: true } })).status).toBe(401)

    expect((await call('POST', '/support/public', { token: idToken(ANA), body: { show: true } })).status).toBe(200)
    const pub = (await (await call('GET', '/support')).json()) as { supporters: { name: string; avatar: string }[] }
    expect(pub.supporters).toEqual([expect.objectContaining({ name: 'Ana', avatar: 'https://cdn/ana.png' })])
    const asAna = (await (await call('GET', '/support', { token: idToken(ANA) })).json()) as { me: unknown }
    expect(asAna.me).toEqual({ supporter: true, public: true })

    // Tirar o selo tira da página também.
    await call('POST', '/admin/support/supporter', { token: idToken(ADMIN), body: { uid: ANA, on: false } })
    expect(((await (await call('GET', '/support')).json()) as { supporters: unknown[] }).supporters).toEqual([])
  })

  it('o valor arrecadado volta a zero quando o mês vira', async () => {
    ;(tree.admin as Record<string, unknown>).support = { meter: { goal: 100, raised: 80, month: '2000-01' } }
    const pub = (await (await call('GET', '/support')).json()) as { meter: { goal: number; raised: number } }
    expect(pub.meter).toMatchObject({ goal: 100, raised: 0 })
  })

  it('meta zero desliga o medidor', async () => {
    await call('POST', '/admin/support/meter', { token: idToken(ADMIN), body: { goal: 0, raised: 0 } })
    expect(((await (await call('GET', '/support')).json()) as { meter: unknown }).meter).toBeNull()
  })
})

// ---- ataques: o que um atacante tentaria contra o Worker --------------------------------------
describe('ataques (testes de abuso)', () => {
  const forged = generateKeyPairSync('rsa', { modulusLength: 2048 })
  /** Login com a assinatura de outra chave (forjado). */
  function forgedToken(uid: string) {
    const head = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))
    const now = Math.floor(Date.now() / 1000)
    const body = b64u(JSON.stringify({ aud: SA.project_id, iss: `https://securetoken.google.com/${SA.project_id}`, sub: uid, iat: now, exp: now + 3600 }))
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(forged.privateKey)
    return `${head}.${body}.${b64u(sig)}`
  }
  const KEY = 'b'.repeat(64)

  beforeEach(() => {
    tree = {}
    zerarLimites()
    setAt(['admin', 'users', 'discord_vitima1'], { name: 'Vítima', logins: 1 })
  })

  it('admin com login forjado, vencido, de outro projeto ou sem ser admin é recusado', async () => {
    const now = Math.floor(Date.now() / 1000)
    expect((await call('GET', '/admin/overview', { token: forgedToken(ADMIN) })).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken(ADMIN, { exp: now - 3600 }) })).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken(ADMIN, { aud: 'outro-projeto' }) })).status).toBe(401)
    expect((await call('GET', '/admin/overview', { token: idToken('discord_333333333333333333') })).status).toBe(403)
    expect((await call('GET', '/admin/overview')).status).toBe(401)
  })

  it('admin de um site estranho (outra origem) é recusado mesmo com login de admin', async () => {
    const res = await call('GET', '/admin/overview', { token: idToken(ADMIN), origin: 'https://site-malicioso.example' })
    expect(res.status).toBe(403)
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('https://site-malicioso.example')
  })

  it('o claim "adm" dentro do token não faz ninguém virar admin', async () => {
    const res = await call('GET', '/admin/overview', { token: idToken('discord_333333333333333333', { extra: { adm: true } }) })
    expect(res.status).toBe(403)
  })

  it.each([
    ['POST', '/admin/users/..%2Fadmin/suspend'],
    ['POST', '/admin/users/discord_vitima1%2F..%2F..%2Fconfig/delete'],
    ['GET', '/admin/users/a.b.c'],
    ['POST', '/admin/rooms/..%2F../close'],
  ])('injeção de caminho nas rotas de admin não chega no banco (%s %s)', async (method, path) => {
    const before = JSON.stringify(tree)
    const res = await call(method, path, { token: idToken(ADMIN), body: method === 'GET' ? undefined : { reason: 'x' } })
    expect([400, 404]).toContain(res.status)
    expect(JSON.stringify(tree)).toBe(before)
  })

  it.each(['../admin', 'b'.repeat(63), 'B'.repeat(64), `${'b'.repeat(60)}/../`])('injeção de caminho no roomKey de /ref/* é barrada (%s)', async (roomKey) => {
    const user = idToken('discord_444444444444444444')
    for (const path of ['/ref/link', '/ref/arrival']) {
      const res = await call('POST', path, { token: user, body: { roomId: 'ABX72', roomKey } })
      expect(res.status).toBe(400)
    }
  })

  it('uid malicioso no corpo das rotas de admin é recusado', async () => {
    for (const uid of ['../config', 'discord_1/../../x', '', 'a'.repeat(200)]) {
      const res = await call('POST', '/admin/support/supporter', { token: idToken(ADMIN), body: { uid, on: true } })
      expect(res.status).toBe(400)
    }
  })

  it('rotas que exigem login recusam login forjado', async () => {
    for (const [method, path, body] of [
      ['POST', '/handoff', {}],
      ['GET', '/account', undefined],
      ['POST', '/support/public', { on: true }],
      ['POST', '/ref/link', { roomId: 'ABX72', roomKey: KEY }],
    ] as const) {
      const res = await call(method, path, { token: forgedToken('discord_444444444444444444'), body })
      expect(res.status, `${method} ${path}`).toBe(401)
    }
  })

  it('JSON quebrado não derruba o Worker', async () => {
    const res = await worker.fetch(
      new Request('https://api.test/admin/users/discord_vitima1/suspend', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json', Authorization: `Bearer ${idToken(ADMIN)}` },
        body: '{"reason": [1,2,',
      }),
      env,
    )
    expect(res.status).toBe(400)
  })

  it('força bruta: o mesmo IP martelando o login leva 429', async () => {
    const statuses: number[] = []
    for (let i = 0; i < LIMITES.login + 5; i++) {
      const res = await worker.fetch(
        new Request('https://api.test/handoff', { method: 'POST', headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.9', 'Content-Type': 'application/json' }, body: '{}' }),
        env,
      )
      statuses.push(res.status)
    }
    expect(statuses.filter((s) => s === 429).length).toBe(5)
    // outro IP continua passando
    const other = await worker.fetch(
      new Request('https://api.test/handoff', { method: 'POST', headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.10', 'Content-Type': 'application/json' }, body: '{}' }),
      env,
    )
    expect(other.status).not.toBe(429)
  })
})
