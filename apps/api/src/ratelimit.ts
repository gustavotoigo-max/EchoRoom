import { HttpError } from './http'

/**
 * Limite de pedidos por IP, sem custo: um contador na memória do próprio Worker (cada cópia do
 * Worker conta à parte, então é um freio contra quem martela, não uma conta exata).
 *
 * O IP vem do cabeçalho CF-Connecting-IP, que o Cloudflare preenche e o cliente não consegue
 * trocar. Sem ele (testes locais) não limita.
 */
type Janela = { inicio: number; n: number }

const JANELA_MS = 60_000
const MAX_ENTRADAS = 5_000
const contadores = new Map<string, Janela>()

/** Pedidos por minuto e por IP em cada grupo de rotas. */
export const LIMITES = {
  login: 30, // /discord, /google, /email, /link/email, /unlink, /handoff
  ref: 60, // /ref/*, /support/public, /feedback
  admin: 240, // painel do admin (algumas telas se atualizam sozinhas)
  leitura: 240, // GET /account, /support, /yt/*
} as const

export type Grupo = keyof typeof LIMITES

export function grupoDe(method: string, path: string): Grupo | null {
  if (path === '/') return null
  if (path.startsWith('/admin/')) return 'admin'
  if (method === 'POST' && ['/discord', '/auth/discord', '/google', '/email', '/link/email', '/unlink', '/handoff'].includes(path)) return 'login'
  if (method === 'POST' && (path.startsWith('/ref/') || path === '/support/public' || path === '/feedback')) return 'ref'
  if (method === 'GET') return 'leitura'
  return 'ref'
}

/** Lança 429 se o IP passou do limite do grupo neste minuto. */
export function limitar(request: Request, path: string, agora = Date.now()): void {
  const ip = request.headers.get('CF-Connecting-IP')
  if (!ip) return
  const grupo = grupoDe(request.method, path)
  if (!grupo) return
  const chave = `${grupo}|${ip}`
  const j = contadores.get(chave)
  if (!j || agora - j.inicio >= JANELA_MS) {
    if (contadores.size >= MAX_ENTRADAS) {
      for (const [k, v] of contadores) if (agora - v.inicio >= JANELA_MS) contadores.delete(k)
      if (contadores.size >= MAX_ENTRADAS) contadores.clear()
    }
    contadores.set(chave, { inicio: agora, n: 1 })
    return
  }
  j.n++
  if (j.n > LIMITES[grupo]) throw new HttpError(429, 'rate_limited')
}

/** Só para os testes. */
export function zerarLimites(): void {
  contadores.clear()
}
