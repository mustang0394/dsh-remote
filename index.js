/**
 * dsh-lan-bridge — publish the loopback-only DSH Web GUI on the LAN.
 *
 * The shipped webserver row rejects wildcard binds, the Desktop build wraps
 * every web route in its own browser gate, and the browser fence only admits a
 * loopback Host, the listener's own bind IP, or a declared `trustedHosts`
 * authority. A plain TCP forward therefore answers 401 on the index and 403 on
 * `/api` once a LAN device connects. This plugin owns its own HTTP listener and
 * acts as an authenticated reverse proxy instead: it rewrites `Host` back to
 * the loopback authority, aligns `Origin`, and injects the browser session
 * cookie the Host itself minted from the process token
 * (`connection.authenticatedUrl`). A LAN browser consequently never carries —
 * or sees — the token.
 *
 * The rewrite is gated: only requests whose own `Host` (and, when present,
 * `Origin`) names this bridge's published LAN authority are admitted, so a
 * page on another origin cannot use the bridge as a confused deputy, and a
 * rebound DNS name cannot reach it at all. Once admitted, a LAN device holds
 * owner rights by design — the settings page states that explicitly.
 */
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'

export const name = 'lan-bridge'
export const inject = ['webServer', 'connection']

/** Path prefix of the settings page's own control API. */
const CONTROL_PATH = '/lan-bridge'
/** Control-API request body ceiling. */
const MAX_BODY_BYTES = 64 * 1024
/** Ceiling for the upstream handshake reply of one upgrade. */
const MAX_HANDSHAKE_BYTES = 64 * 1024
/** Idle ceiling for one upstream request/response. */
const UPSTREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000
/** Headers the proxy must not forward verbatim. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/** Defaults applied when the Loader row carries no value for a field. */
const DEFAULTS = { enabled: false, listenHost: '0.0.0.0', listenPort: 33208, upstreamPort: 0 }

/** Render an unknown thrown value as a message. */
function message(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Coerce one raw config value into a usable port or the fallback. */
function portOf(value, fallback) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

/** Coerce the Loader row config into the shape this plugin runs with. */
function normalize(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  const host = typeof value.listenHost === 'string' ? value.listenHost.trim() : ''
  const upstreamPort = Number(value.upstreamPort)
  return {
    enabled: value.enabled === true,
    listenHost: host === '' ? DEFAULTS.listenHost : host,
    listenPort: portOf(value.listenPort, DEFAULTS.listenPort),
    upstreamPort: Number.isInteger(upstreamPort) && upstreamPort >= 0 && upstreamPort < 65536 ? upstreamPort : 0,
  }
}

/** Write one JSON response unless the response is already committed. */
function respond(response, status, payload) {
  if (response.headersSent || response.writableEnded || response.destroyed) return
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** Read a bounded JSON request body; an oversized body reports `BODY_TOO_LARGE`. */
function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let stopped = false
    request.on('data', (chunk) => {
      if (stopped) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        stopped = true
        const error = new RangeError('请求体过大')
        error.code = 'BODY_TOO_LARGE'
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (stopped) return
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new TypeError('请求体不是合法 JSON'))
      }
    })
    request.on('aborted', () => {
      if (stopped) return
      stopped = true
      reject(new Error('请求已中断'))
    })
    request.on('error', (cause) => {
      if (stopped) return
      stopped = true
      reject(cause)
    })
  })
}

/** Validate one settings-page submission and return the config to persist. */
function validate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('请求体必须是对象')
  const host = typeof body.listenHost === 'string' ? body.listenHost.trim() : ''
  if (host !== '0.0.0.0' && host !== '::' && net.isIP(host) === 0) {
    throw new TypeError('监听地址必须是 0.0.0.0 或一个具体的 IP 地址')
  }
  const listenPort = Number(body.listenPort)
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    throw new TypeError('监听端口必须是 1-65535 的整数')
  }
  const upstreamPort = Number(body.upstreamPort ?? 0)
  if (!Number.isInteger(upstreamPort) || upstreamPort < 0 || upstreamPort > 65535) {
    throw new TypeError('上游端口必须是 0-65535 的整数')
  }
  return { enabled: body.enabled === true, listenHost: host, listenPort, upstreamPort }
}

/**
 * Loader entry point.
 * @param ctx - the plugin Context.
 * @param config - the row config supplied by the Loader.
 */
export function apply(ctx, config) {
  let settings = normalize(config)
  let server = null
  let target = null
  let cookie = null
  let exchanging = null
  let admittedHosts = null
  let admittedOrigins = null
  let listening = false
  let failure = null
  let disposed = false
  let doorOpened = false
  let generation = 0
  let retryTimer = null

  /** Build the loopback authority the proxy forwards to. */
  function resolveTarget() {
    const origin = ctx.webServer.getOrigin()
    const url = new URL(origin)
    if (url.protocol !== 'http:') throw new Error('上游 Web 服务使用 HTTPS，本插件暂不支持')
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const port = settings.upstreamPort > 0 ? settings.upstreamPort : Number(url.port || 80)
    const authority = url.hostname.includes(':') && !url.hostname.startsWith('[')
      ? `[${url.hostname}]:${String(port)}`
      : `${url.hostname}:${String(port)}`
    return { hostname, port, authority, origin }
  }

  /** Authorities this bridge publishes: what a LAN browser may legitimately name. */
  function publishedAuthorities() {
    const port = settings.listenPort
    const hosts = new Set(['127.0.0.1', 'localhost'])
    const configured = settings.listenHost
    if (configured === '0.0.0.0' || configured === '::') {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const info of list ?? []) {
          if (info.internal) continue
          if (info.family === 'IPv4') hosts.add(info.address)
          else if (info.family === 'IPv6' && !/^fe80:/i.test(info.address)) hosts.add(`[${info.address}]`)
        }
      }
    } else if (net.isIPv6(configured)) {
      hosts.add(`[${configured}]`)
    } else {
      hosts.add(configured)
    }
    const self = os.hostname().toLowerCase()
    if (self !== '') {
      hosts.add(self)
      hosts.add(`${self}.local`)
    }
    const authorities = new Set([...hosts].map((host) => `${host}:${String(port)}`.toLowerCase()))
    return { authorities, origins: new Set([...authorities].map((value) => `http://${value}`)) }
  }

  /**
   * Whether a request names this bridge rather than some other origin. Both
   * fences matter: `Host` stops DNS rebinding and `Origin` stops a foreign page
   * from driving the bridge, including through a WebSocket that CORS never
   * inspects.
   * @param request - the inbound HTTP or upgrade request.
   * @returns true when the request may be forwarded.
   */
  function admitted(request) {
    if (admittedHosts === null || admittedOrigins === null) return false
    const host = request.headers.host
    if (typeof host !== 'string' || !admittedHosts.has(host.toLowerCase())) return false
    const origin = request.headers.origin
    if (typeof origin !== 'string' || origin === '') return true
    return admittedOrigins.has(origin.toLowerCase())
  }

  /** Trade the process token for the browser session cookie, once per failure. */
  function ensureCookie() {
    if (cookie !== null) return Promise.resolve(cookie)
    if (exchanging !== null) return exchanging
    const mine = generation
    exchanging = exchange().then((value) => {
      exchanging = null
      if (generation === mine) cookie = value
      return value
    }, (cause) => {
      exchanging = null
      throw cause
    })
    return exchanging
  }

  /** Perform one token-to-cookie exchange against the loopback origin. */
  async function exchange() {
    const origin = ctx.webServer.getOrigin()
    const authenticated = new URL(ctx.connection.authenticatedUrl(origin))
    const token = authenticated.searchParams.get('token')
    if (typeof token !== 'string' || token === '') throw new Error('未能从 connection 服务取得访问令牌')
    const answer = await new Promise((resolve, reject) => {
      const request = http.request({
        hostname: target.hostname, port: target.port, method: 'GET',
        path: `/?token=${encodeURIComponent(token)}`,
        headers: { host: target.authority, accept: '*/*' },
      }, (response) => {
        response.resume()
        resolve(response)
      })
      request.on('error', reject)
      request.setTimeout(10_000, () => request.destroy(new Error('令牌交换超时')))
      request.end()
    })
    const status = answer.statusCode ?? 0
    if (status < 200 || status >= 400) throw new Error(`令牌交换被拒绝（HTTP ${String(status)}）`)
    const header = answer.headers['set-cookie']
    const values = Array.isArray(header) ? header : typeof header === 'string' ? [header] : []
    const session = values.find((value) => value.startsWith('dsh-auth-'))
    if (session === undefined) throw new Error('令牌交换未返回会话 Cookie')
    return session.split(';')[0]
  }

  /** Rewrite one inbound header bag for the loopback upstream. */
  function requestHeaders(headers) {
    const next = {}
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP.has(lower) || lower === 'host' || lower === 'origin' || lower === 'cookie') continue
      if (value !== undefined) next[lower] = value
    }
    next.host = target.authority
    const origin = headers.origin
    if (typeof origin === 'string' && origin !== '') next.origin = `http://${target.authority}`
    if (cookie !== null) next.cookie = cookie
    return next
  }

  /** Drop hop-by-hop headers and the loopback-bound auth cookie from a response. */
  function responseHeaders(headers) {
    const next = {}
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (lower === 'set-cookie') {
        const kept = (Array.isArray(value) ? value : [value])
          .filter((entry) => typeof entry === 'string' && !entry.startsWith('dsh-auth-'))
        if (kept.length > 0) next['set-cookie'] = kept
        continue
      }
      if (HOP_BY_HOP.has(lower)) continue
      if (value !== undefined) next[lower] = value
    }
    return next
  }

  /** Proxy one HTTP request, retrying a bodyless read once after re-authenticating. */
  function forward(request, response, retried) {
    let settled = false
    const fail = (cause) => {
      if (settled) return
      settled = true
      failure = message(cause)
      if (response.headersSent || response.destroyed) response.destroy()
      else respond(response, 502, { error: '无法连接上游 Web 服务' })
    }
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      method: request.method,
      path: request.url,
      headers: requestHeaders(request.headers),
    }, (answer) => {
      if (settled) {
        answer.resume()
        return
      }
      const status = answer.statusCode ?? 502
      const bodyless = request.method === 'GET' || request.method === 'HEAD'
      if (!retried && bodyless && status === 401) {
        settled = true
        answer.resume()
        cookie = null
        void ensureCookie()
          .then(() => {
            if (response.headersSent || response.destroyed) return
            forward(request, response, true)
          })
          .catch((cause) => {
            failure = message(cause)
            respond(response, 502, { error: '上游认证失败' })
          })
        return
      }
      settled = true
      if (response.headersSent || response.destroyed) {
        answer.resume()
        return
      }
      response.writeHead(status, responseHeaders(answer.headers))
      answer.on('aborted', () => response.destroy())
      answer.pipe(response)
    })
    upstream.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => upstream.destroy(new Error('上游响应超时')))
    upstream.on('error', fail)
    response.on('close', () => {
      if (!response.writableFinished) upstream.destroy()
    })
    request.on('error', () => upstream.destroy())
    request.pipe(upstream)
  }

  /** Proxy one WebSocket handshake with the same rewrites, then pipe raw bytes. */
  function forwardUpgrade(request, socket, head) {
    if (target === null || admittedHosts === null) {
      socket.destroy()
      return
    }
    if (!admitted(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/1.1`]
    const raw = request.rawHeaders
    let injected = false
    for (let index = 0; index < raw.length; index += 2) {
      const key = raw[index]
      const value = raw[index + 1]
      const lower = key.toLowerCase()
      if (lower === 'host') continue
      if (lower === 'origin') {
        lines.push(`origin: http://${target.authority}`)
        continue
      }
      if (lower === 'cookie') {
        if (cookie !== null) lines.push(`cookie: ${cookie}`)
        injected = true
        continue
      }
      lines.push(`${key}: ${value}`)
    }
    lines.push(`host: ${target.authority}`)
    if (!injected && cookie !== null) lines.push(`cookie: ${cookie}`)
    lines.push('', '')
    const handshake = Buffer.from(lines.join('\r\n'), 'latin1')

    const upstream = net.connect(target.port, target.hostname, () => {
      upstream.write(handshake)
      if (head !== undefined && head.length > 0) upstream.write(head)
    })
    let reply = Buffer.alloc(0)
    let upgraded = false
    upstream.on('data', (chunk) => {
      if (upgraded) {
        socket.write(chunk)
        return
      }
      reply = Buffer.concat([reply, chunk])
      const end = reply.indexOf('\r\n\r\n')
      if (end < 0) {
        if (reply.length > MAX_HANDSHAKE_BYTES) {
          failure = '上游握手响应过大'
          upstream.destroy()
          socket.destroy()
        }
        return
      }
      const text = reply.subarray(0, end + 4).toString('latin1')
      const status = text.split('\r\n')[0] ?? ''
      if (/^HTTP\/1\.[01] 101\b/.test(status)) {
        upgraded = true
        socket.write(reply)
        return
      }
      upstream.destroy()
      if (/^HTTP\/1\.[01] 401\b/.test(status)) {
        cookie = null
        failure = '上游拒绝了 WebSocket 认证'
      }
      const filtered = text.split('\r\n')
        .filter((line) => !/^set-cookie:\s*dsh-auth-/i.test(line))
        .join('\r\n')
      socket.end(`${filtered}\r\n`)
    })
    upstream.on('error', (cause) => {
      failure = message(cause)
      socket.destroy()
    })
    upstream.on('end', () => {
      if (!socket.destroyed) socket.end()
    })
    socket.on('data', (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk)
    })
    socket.on('error', () => upstream.destroy())
    socket.on('close', () => upstream.destroy())
  }

  /**
   * The Desktop build wraps every web route in its own browser gate, which is
   * closed unless the user enabled "browser access" in Desktop settings. The
   * proxy reaches the upstream as an ordinary browser, so the bridge owns that
   * gate while it is enabled: open it once the listener is up, close it on stop.
   * @param open - whether ordinary browsers may reach the Web server.
   * @returns whether the live web server accepted the change.
   */
  function assertBrowserAccess(open) {
    const web = ctx.webServer
    if (typeof web.setBrowserAccess !== 'function') return false
    try {
      web.setBrowserAccess(open)
      return true
    } catch (cause) {
      ctx.logger?.warn('lan-bridge: 无法切换桌面版浏览器访问开关 %s', message(cause))
      return false
    }
  }

  /** Re-assert the gate so a later Desktop preference save cannot silently break the bridge. */
  function keepDoorOpen() {
    if (settings.enabled) assertBrowserAccess(true)
  }

  /** Start the LAN listener with the current settings. */
  function start() {
    if (disposed || server !== null) return
    try {
      target = resolveTarget()
    } catch (cause) {
      failure = `无法定位上游 Web 服务：${message(cause)}`
      target = null
      return
    }
    const published = publishedAuthorities()
    admittedHosts = published.authorities
    admittedOrigins = published.origins
    failure = null
    const mine = generation
    let attempts = 0
    const bind = () => {
      if (disposed || generation !== mine) return
      const created = http.createServer((request, response) => {
        if (target === null) {
          respond(response, 503, { error: '端口转发尚未就绪' })
          return
        }
        if (!admitted(request)) {
          respond(response, 403, { error: '请求的 Host 或 Origin 不属于本机的局域网地址' })
          return
        }
        keepDoorOpen()
        void ensureCookie()
          .then(() => forward(request, response, false))
          .catch((cause) => {
            failure = message(cause)
            respond(response, 502, { error: '上游认证失败' })
          })
      })
      created.on('upgrade', (request, socket, head) => {
        keepDoorOpen()
        void ensureCookie()
          .then(() => forwardUpgrade(request, socket, head))
          .catch((cause) => {
            failure = message(cause)
            socket.destroy()
          })
      })
      created.on('clientError', (_cause, socket) => socket.destroy())
      created.on('error', (cause) => {
        failure = message(cause)
        listening = false
        // A rebind can race the previous listener's release; retry briefly.
        if (cause?.code === 'EADDRINUSE' && attempts < 5 && generation === mine && !disposed) {
          attempts += 1
          if (server === created) server = null
          try {
            created.close()
          } catch {
            // The failed listener owns nothing else.
          }
          retryTimer = setTimeout(() => {
            retryTimer = null
            bind()
          }, 250)
        }
      })
      created.listen(settings.listenPort, settings.listenHost, () => {
        listening = true
        failure = null
        if (assertBrowserAccess(true)) doorOpened = true
      })
      server = created
    }
    bind()
  }

  /** Stop the LAN listener and drop the cached credential. */
  function stop() {
    generation += 1
    listening = false
    cookie = null
    exchanging = null
    target = null
    admittedHosts = null
    admittedOrigins = null
    failure = null
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (doorOpened) {
      assertBrowserAccess(false)
      doorOpened = false
    }
    const current = server
    server = null
    if (current === null) return
    try {
      current.close()
    } catch {
      // The listener was already gone; nothing else to release.
    }
  }

  /** Project the current runtime state for the settings page. */
  function snapshot() {
    let upstream = null
    try {
      upstream = ctx.webServer.getOrigin()
    } catch {
      upstream = null
    }
    const addresses = []
    if (listening) {
      if (settings.listenHost === '0.0.0.0' || settings.listenHost === '::') {
        for (const list of Object.values(os.networkInterfaces())) {
          for (const info of list ?? []) {
            if (info.internal) continue
            if (info.family === 'IPv4') pushAddress(addresses, info.address, settings.listenPort)
          }
        }
      } else {
        const host = settings.listenHost.includes(':') ? `[${settings.listenHost}]` : settings.listenHost
        pushAddress(addresses, host, settings.listenPort)
      }
    }
    return {
      enabled: settings.enabled,
      listenHost: settings.listenHost,
      listenPort: settings.listenPort,
      upstreamPort: settings.upstreamPort,
      upstream,
      listening,
      error: failure,
      addresses,
      browserAccessManaged: typeof ctx.webServer.setBrowserAccess === 'function',
      browserAccessOpened: doorOpened,
      defaults: DEFAULTS,
    }
  }

  /** Append one LAN entry URL when the host is usable as a URL authority. */
  function pushAddress(into, host, port) {
    into.push(`http://${host}:${String(port)}/`)
  }

  /** Serve the settings page's control API. */
  async function control(request, response) {
    const rejection = ctx.connection.requestRejection({ headers: request.headers })
    if (rejection !== undefined) {
      respond(response, rejection, { error: '未通过鉴权' })
      return
    }
    const pathname = (request.url ?? '/').split('?')[0]
    const segment = pathname.length > CONTROL_PATH.length ? pathname.slice(CONTROL_PATH.length) : '/'
    if (segment === '/state' && (request.method === 'GET' || request.method === 'HEAD')) {
      respond(response, 200, snapshot())
      return
    }
    if (segment === '/config' && request.method === 'POST') {
      let next
      try {
        next = validate(await readJson(request))
      } catch (cause) {
        if (cause?.code === 'BODY_TOO_LARGE') {
          respond(response, 413, { error: '请求体过大' })
          request.resume()
          return
        }
        respond(response, 400, { error: message(cause) })
        return
      }
      const editor = ctx.get('configEditor')
      const entry = ctx.fiber?.entry
      if (editor === undefined || entry === undefined) {
        respond(response, 500, { error: '当前 profile 无法保存配置' })
        return
      }
      try {
        await editor.edit(entry, (current) => ({ ...current, ...next }))
      } catch (cause) {
        respond(response, 409, { error: `保存失败：${message(cause)}` })
        return
      }
      settings = next
      stop()
      if (settings.enabled) start()
      respond(response, 200, { ok: true })
      return
    }
    respond(response, 404, { error: '未知的接口' })
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: CONTROL_PATH, handler: control }), 'lan-bridge: control route')
  ctx.effect(() => () => {
    disposed = true
    stop()
  }, 'lan-bridge: LAN listener')

  if (settings.enabled) start()
}
