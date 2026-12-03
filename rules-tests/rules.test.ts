// Testes de ataque contra as regras do Firebase Realtime Database (database.rules.json).
// Rodam no emulador local do Firebase (projeto "demo-echoroom", que não existe na nuvem):
// nenhum dado real é lido ou escrito, e não há custo.
//
// Perfis: anônimo (sem login), convidado (login anônimo), conta (discord_/acct_), dono da sala,
// banido e suspenso. Cada caso tenta algo que um atacante faria.

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'

const KEY = 'a'.repeat(64)
const OTHER_KEY = 'b'.repeat(64)
const OWNER = 'discord_100000000000000001'
const ANA = 'discord_100000000000000002'
const GOOGLE = 'acct_g_100000000000000003'
const GUEST = 'guestAnon123456'
const BANNED = 'discord_100000000000000004'
const SUSPENDED = 'discord_100000000000000005'
const TS = { '.sv': 'timestamp' }

let env: RulesTestEnvironment

const claims = (name: string) => ({ dn: name, un: name.toLowerCase(), av: `https://cdn/${name}.png` })
const as = (uid: string, name = 'Ana') => env.authenticatedContext(uid, claims(name)).database()
const anon = () => env.unauthenticatedContext().database()

beforeAll(async () => {
  const [host, port] = (process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000').split(':')
  env = await initializeTestEnvironment({
    projectId: 'demo-echoroom',
    database: { rules: readFileSync(new URL('../database.rules.json', import.meta.url), 'utf8'), host, port: Number(port) },
  })
})

afterAll(async () => {
  await env?.cleanup()
})

beforeEach(async () => {
  await env.clearDatabase()
  await env.withSecurityRulesDisabled(async (ctx) => {
    await ctx.database().ref().set({
      roomIndex: { ABX72: { ownerUid: OWNER, createdAt: 1 } },
      rooms: {
        [KEY]: {
          meta: { roomId: 'ABX72', name: 'Sala', ownerUid: OWNER, ownerName: 'Dono', createdAt: 1 },
          settings: { allowGuests: true, controls: 'all' },
          state: { roomId: 'ABX72', playbackState: 'paused', stateVersion: 1 },
          members: { [ANA]: { name: 'Ana' } },
          banned: { [BANNED]: true },
          chat: { msgAAAAAAAAAA: { uid: ANA, name: 'Ana', text: 'oi', at: 1 } },
        },
        [OTHER_KEY]: {
          meta: { roomId: 'PRV77', name: 'Fechada', ownerUid: OWNER, createdAt: 1 },
          settings: { allowGuests: false },
        },
      },
      profiles: { [ANA]: { name: 'Ana', u: 'ana', avatar: 'https://cdn/Ana.png' } },
      users: { [ANA]: { rooms: { ABX72: { key: KEY, name: 'Sala' } } } },
      admin: { users: { [ANA]: { name: 'Ana' } }, suspended: { [SUSPENDED]: { at: 1 } }, support: { pix: 'chave' } },
    })
  })
})

describe('sem login', () => {
  it('não lê nada', async () => {
    await assertFails(anon().ref(`rooms/${KEY}`).get())
    await assertFails(anon().ref(`profiles/${ANA}`).get())
    await assertFails(anon().ref(`users/${ANA}`).get())
    await assertFails(anon().ref('roomIndex/ABX72').get())
    await assertFails(anon().ref().get())
  })
  it('não escreve nada', async () => {
    await assertFails(anon().ref('roomIndex/ZZZ22').set({ ownerUid: 'x', createdAt: 1 }))
    await assertFails(anon().ref(`rooms/${KEY}/state`).set({ roomId: 'ABX72', playbackState: 'playing', stateVersion: 2 }))
  })
})

describe('caminhos que não existem nas regras', () => {
  it('ninguém escreve na raiz nem em caminhos inventados', async () => {
    await assertFails(as(ANA).ref('hack').set(true))
    await assertFails(as(ANA).ref().update({ x: 1 }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/inventado`).set(1))
    await assertFails(as(ANA).ref(`users/${ANA}/inventado`).set(1))
  })
})

describe('users/{uid}/terms (aceite dos Termos de Uso)', () => {
  const TS = { '.sv': 'timestamp' }
  it('a conta e o convidado gravam o próprio aceite, com a data do servidor', async () => {
    await assertSucceeds(as(ANA).ref(`users/${ANA}/terms`).set({ version: '2026-12-03', acceptedAt: TS }))
    await assertSucceeds(as('anonGuest123').ref('users/anonGuest123/terms').set({ version: '2026-12-03', acceptedAt: TS }))
    await assertSucceeds(as(ANA).ref(`users/${ANA}/terms/version`).get())
  })
  it('não aceita data inventada, campos a mais nem o aceite de outra pessoa', async () => {
    await assertFails(as(ANA).ref(`users/${ANA}/terms`).set({ version: '2026-12-03', acceptedAt: 1 }))
    await assertFails(as(ANA).ref(`users/${ANA}/terms`).set({ version: '2026-12-03' }))
    await assertFails(as(ANA).ref(`users/${ANA}/terms`).set({ version: '2026-12-03', acceptedAt: TS, x: 1 }))
    await assertFails(as(ANA).ref(`users/${ANA}/terms`).set({ version: 'x'.repeat(21), acceptedAt: TS }))
    await assertFails(as(GOOGLE, 'Gui').ref(`users/${ANA}/terms`).set({ version: '2026-12-03', acceptedAt: TS }))
  })
})

describe('admin/ (só o Worker, pela conta de serviço)', () => {
  it('nenhum cliente lê ou escreve dados de administração', async () => {
    await assertFails(as(ANA).ref('admin').get())
    await assertFails(as(ANA).ref('admin/users').get())
    await assertFails(as(ANA).ref(`admin/users/${ANA}`).get())
    await assertFails(as(ANA).ref('admin/support').get())
    await assertFails(as(ANA).ref(`admin/users/${ANA}/adm`).set(true))
    await assertFails(as(SUSPENDED).ref(`admin/suspended/${SUSPENDED}`).remove())
  })
  it('cada um lê só a própria suspensão', async () => {
    await assertSucceeds(as(SUSPENDED).ref(`admin/suspended/${SUSPENDED}`).get())
    await assertFails(as(ANA).ref(`admin/suspended/${SUSPENDED}`).get())
  })
})

describe('suspenso e banido', () => {
  it('suspenso não lê sala nem escreve', async () => {
    await assertFails(as(SUSPENDED).ref(`rooms/${KEY}`).get())
    await assertFails(as(SUSPENDED).ref(`rooms/${KEY}/clock/${SUSPENDED}`).set(1))
  })
  it('banido não lê a sala e não tira o próprio banimento', async () => {
    await assertFails(as(BANNED).ref(`rooms/${KEY}`).get())
    await assertFails(as(BANNED).ref(`rooms/${KEY}/banned/${BANNED}`).remove())
    await assertSucceeds(as(BANNED).ref(`rooms/${KEY}/banned/${BANNED}`).get())
  })
})

describe('roomIndex (reserva do código da sala)', () => {
  it('conta reserva código livre; convidado não', async () => {
    await assertSucceeds(as(ANA).ref('roomIndex/ZZZ22').set({ ownerUid: ANA, createdAt: 1 }))
    await assertSucceeds(as(GOOGLE).ref('roomIndex/ZZZ23').set({ ownerUid: GOOGLE, createdAt: 1 }))
    await assertFails(as(GUEST).ref('roomIndex/ZZZ24').set({ ownerUid: GUEST, createdAt: 1 }))
  })
  it('não reserva em nome de outro, não toma código de outro dono, não apaga o de outro', async () => {
    await assertFails(as(ANA).ref('roomIndex/ZZZ25').set({ ownerUid: OWNER, createdAt: 1 }))
    await assertFails(as(ANA).ref('roomIndex/ABX72').set({ ownerUid: ANA, createdAt: 1 }))
    await assertFails(as(ANA).ref('roomIndex/ABX72').remove())
    await assertSucceeds(as(OWNER, 'Dono').ref('roomIndex/ABX72').remove())
  })
  it('código fora do formato é recusado', async () => {
    for (const id of ['abx72', 'AB', 'ABX720', 'AB-72', 'ABX71']) // 1 não faz parte do alfabeto
      await assertFails(as(ANA).ref(`roomIndex/${id}`).set({ ownerUid: ANA, createdAt: 1 }))
  })
})

describe('salas', () => {
  it('membro lê a sala; convidado só quando a sala aceita convidados', async () => {
    await assertSucceeds(as(ANA).ref(`rooms/${KEY}`).get())
    await assertSucceeds(as(GUEST).ref(`rooms/${KEY}`).get())
    await assertFails(as(GUEST).ref(`rooms/${OTHER_KEY}`).get())
  })
  it('ninguém além do dono muda meta, settings ou toma a sala', async () => {
    await assertFails(as(ANA).ref(`rooms/${KEY}/meta/ownerUid`).set(ANA))
    await assertFails(as(ANA).ref(`rooms/${KEY}/meta`).set({ roomId: 'ABX72', ownerUid: ANA, createdAt: 1 }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/settings/allowGuests`).set(false))
    await assertFails(as(ANA).ref(`rooms/${KEY}`).remove())
    await assertSucceeds(as(OWNER, 'Dono').ref(`rooms/${KEY}/settings/allowGuests`).set(false))
  })
  it('settings com valor inválido são recusados mesmo para o dono', async () => {
    await assertFails(as(OWNER, 'Dono').ref(`rooms/${KEY}/settings/controls`).set('todos'))
    await assertFails(as(OWNER, 'Dono').ref(`rooms/${KEY}/settings/maxPerUser`).set(9999))
    await assertFails(as(OWNER, 'Dono').ref(`rooms/${KEY}/settings/inventado`).set(true))
  })
  it('chave de sala fora do formato não é criada', async () => {
    await assertFails(as(ANA).ref('rooms/admin/meta').set({ roomId: 'ZZZ22', ownerUid: ANA, createdAt: 1 }))
    await assertFails(as(ANA).ref(`rooms/${'c'.repeat(63)}/meta`).set({ roomId: 'ZZZ22', ownerUid: ANA, createdAt: 1 }))
  })
  it('só o dono tira, bane ou expulsa', async () => {
    await assertFails(as(ANA).ref(`rooms/${KEY}/banned/${GUEST}`).set(true))
    await assertFails(as(ANA).ref(`rooms/${KEY}/members`).remove())
    await assertFails(as(ANA).ref(`rooms/${KEY}/kicks/${GUEST}`).set(1))
    await assertSucceeds(as(OWNER, 'Dono').ref(`rooms/${KEY}/banned/${GUEST}`).set(true))
  })
})

describe('presença, membros, relógio e votos: cada um escreve o seu', () => {
  it('não escreve no lugar de outra pessoa', async () => {
    await assertFails(as(ANA).ref(`rooms/${KEY}/participants/${GOOGLE}`).set({ name: 'Ana' }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/members/${GOOGLE}`).set({ name: 'Ana' }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/clock/${GOOGLE}`).set(1))
    await assertFails(as(ANA).ref(`rooms/${KEY}/votes/item1/${GOOGLE}`).set(true))
  })
  it('conta não se passa por outro nome nem outro avatar', async () => {
    await assertSucceeds(as(ANA).ref(`rooms/${KEY}/participants/${ANA}`).set({ name: 'Ana' }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/participants/${ANA}`).set({ name: 'Dono' }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/participants/${ANA}`).set({ name: 'Ana', avatar: 'https://cdn/Dono.png' }))
  })
  it('convidado não coloca avatar', async () => {
    await assertFails(as(GUEST, 'Visitante').ref(`rooms/${KEY}/participants/${GUEST}`).set({ name: 'Visitante', avatar: 'x' }))
  })
})

describe('bate-papo', () => {
  const msg = (uid: string, name: string, text = 'olá') => ({ uid, name, text, at: TS })
  it('mensagem própria com o nome do login passa', async () => {
    await assertSucceeds(as(ANA).ref(`rooms/${KEY}/chat/msgBBBBBBBBBB`).set(msg(ANA, 'Ana')))
  })
  it('não manda em nome de outra pessoa nem com outro nome', async () => {
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat/msgCCCCCCCCCC`).set(msg(OWNER, 'Ana')))
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat/msgDDDDDDDDDD`).set(msg(ANA, 'Dono')))
  })
  it('texto gigante, data falsa ou campo extra são recusados', async () => {
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat/msgEEEEEEEEEE`).set(msg(ANA, 'Ana', 'x'.repeat(1001))))
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat/msgFFFFFFFFFF`).set({ uid: ANA, name: 'Ana', text: 'oi', at: 1 }))
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat/msgGGGGGGGGGG`).set({ ...msg(ANA, 'Ana'), admin: true }))
  })
  it('não apaga nem edita a mensagem de outra pessoa; o dono apaga', async () => {
    await assertFails(as(GOOGLE, 'Gui').ref(`rooms/${KEY}/chat/msgAAAAAAAAAA`).remove())
    await assertFails(as(GOOGLE, 'Gui').ref(`rooms/${KEY}/chat/msgAAAAAAAAAA/text`).set('editado'))
    await assertFails(as(ANA).ref(`rooms/${KEY}/chat`).remove())
    await assertSucceeds(as(OWNER, 'Dono').ref(`rooms/${KEY}/chat/msgAAAAAAAAAA`).remove())
  })
})

describe('perfis e dados pessoais', () => {
  it('perfil só da própria conta e com os dados do login', async () => {
    await assertSucceeds(as(ANA).ref(`profiles/${ANA}`).set({ name: 'Ana', u: 'ana', avatar: 'https://cdn/Ana.png' }))
    await assertFails(as(ANA).ref(`profiles/${ANA}`).set({ name: 'Administrador', u: 'ana', avatar: 'https://cdn/Ana.png' }))
    await assertFails(as(ANA).ref(`profiles/${GOOGLE}`).set({ name: 'Ana', u: 'ana', avatar: 'https://cdn/Ana.png' }))
    await assertFails(as(GUEST, 'Ana').ref(`profiles/${GUEST}`).set({ name: 'Ana', u: 'ana', avatar: 'https://cdn/Ana.png' }))
  })
  it('lista de perfis só por busca limitada (sem baixar todos)', async () => {
    await assertFails(as(ANA).ref('profiles').get())
    await assertSucceeds(as(ANA).ref('profiles').orderByChild('u').limitToFirst(8).get())
    await assertFails(as(ANA).ref('profiles').orderByChild('u').limitToFirst(100).get())
  })
  it('users/{uid}: ninguém lê ou escreve o de outra pessoa', async () => {
    await assertFails(as(GOOGLE, 'Gui').ref(`users/${ANA}`).get())
    await assertFails(as(GOOGLE, 'Gui').ref(`users/${ANA}/rooms/ZZZ22`).set({ key: KEY, name: 'x' }))
    await assertSucceeds(as(ANA).ref(`users/${ANA}`).get())
  })
  it('users/{uid}: chave de sala ou vídeo fora do formato é recusado', async () => {
    await assertFails(as(ANA).ref(`users/${ANA}/rooms/ZZZ22`).set({ key: '../admin', name: 'x' }))
    await assertFails(as(ANA).ref(`users/${ANA}/playlists/p1`).set({ name: 'L', tracks: { t1: { videoId: '<script>' } } }))
  })
})

describe('convites', () => {
  const invite = (over: Record<string, unknown> = {}) => ({
    fromUid: ANA, fromName: 'Ana', roomId: 'ABX72', roomKey: KEY, roomName: 'Sala', createdAt: TS, expiresAt: Date.now() + 30 * 60_000, ...over,
  })
  it('membro convida com os próprios dados', async () => {
    await env.withSecurityRulesDisabled((ctx) => ctx.database().ref(`profiles/${GOOGLE}`).set({ name: 'Gui', u: 'gui', avatar: 'x' }))
    await assertSucceeds(as(ANA).ref(`invites/${GOOGLE}/i1`).set(invite()))
  })
  it('não convida em nome de outro, com nome falso, validade longa ou para sala de que não é membro', async () => {
    await env.withSecurityRulesDisabled((ctx) => ctx.database().ref(`profiles/${GOOGLE}`).set({ name: 'Gui', u: 'gui', avatar: 'x' }))
    await assertFails(as(ANA).ref(`invites/${GOOGLE}/i2`).set(invite({ fromUid: OWNER })))
    await assertFails(as(ANA).ref(`invites/${GOOGLE}/i3`).set(invite({ fromName: 'Dono' })))
    await assertFails(as(ANA).ref(`invites/${GOOGLE}/i4`).set(invite({ expiresAt: Date.now() + 48 * 3600_000 })))
    await assertFails(as(ANA).ref(`invites/${GOOGLE}/i5`).set(invite({ roomKey: OTHER_KEY })))
  })
  it('ninguém lê os convites de outra pessoa', async () => {
    await assertFails(as(ANA).ref(`invites/${GOOGLE}`).get())
  })
})

describe('estatísticas', () => {
  it('soma exatamente +1, só nos contadores conhecidos', async () => {
    await assertSucceeds(as(ANA).ref('stats/daily/2026-12-03/adds').set(1))
    await assertFails(as(ANA).ref('stats/daily/2026-12-03/adds').set(1000))
    await assertFails(as(ANA).ref('stats/daily/2026-12-03/inventado').set(1))
    await assertFails(as(ANA).ref('stats/daily/hoje/adds').set(1))
  })
  it('activity: só o próprio dia de cada um', async () => {
    await assertSucceeds(as(ANA).ref(`activity/2026-12-03/${ANA}`).set(true))
    await assertFails(as(ANA).ref(`activity/2026-12-03/${GOOGLE}`).set(true))
  })
})
