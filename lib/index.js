/* dsh-edge-browser-enhancer — Host half.
 *
 * Starts a loopback-only WebSocket bridge for the companion Edge extension,
 * registers model-facing edge_* tools, and keeps the encrypted cookie vault.
 */

import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PLUGIN_NAME = 'dsh-edge-browser-enhancer'
const VERSION = '1.1.0'
const PROTOCOL_VERSION = 1
const DEFAULT_PORT = 47831
const EXTENSION_ID = 'dgcicjpdpkdpjkhmkbjbgfofblkncekp'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_PAYLOAD = 8 * 1024 * 1024
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DATA_DIR = path.join(DSH_HOME, 'dsh-edge-browser-enhancer')
const VAULT_FILE = path.join(DATA_DIR, 'cookie-vault.dpapi')
const SCREENSHOT_DIR = path.join(DATA_DIR, 'screenshots')
const LOG_FILE = path.join(DATA_DIR, 'bridge.log')
const EXTENSION_DIR = fileURLToPath(new URL('../extension', import.meta.url))

/* ----------------------------------------------------------------------------
 * Logging / small utilities
 * -------------------------------------------------------------------------- */

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  } catch { /* ignore */ }
}

function logEvent(where, detail) {
  try {
    ensureDataDir()
    try {
      if (fs.statSync(LOG_FILE).size > 512 * 1024) {
        const tail = fs.readFileSync(LOG_FILE, 'utf8').slice(-160 * 1024)
        fs.writeFileSync(LOG_FILE, tail, 'utf8')
      }
    } catch { /* ignore */ }
    const text = detail instanceof Error ? (detail.stack || detail.message) : String(detail)
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${where}] ${text.replace(/\s+/g, ' ').slice(0, 1200)}\n`, 'utf8')
  } catch { /* logging must never break browser actions */ }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function truncate(text, max) {
  const s = String(text == null ? '' : text)
  if (s.length <= max) return s
  return `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）`
}

function formatClock(iso) {
  const d = iso ? new Date(iso) : null
  if (!d || Number.isNaN(d.getTime())) return '未知时间'
  return d.toLocaleString('zh-CN', { hour12: false })
}

/* ----------------------------------------------------------------------------
 * Minimal RFC 6455 WebSocket (server side, JSON text frames only)
 * -------------------------------------------------------------------------- */

function wsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, body])
}

function sendFrame(socket, opcode, payload) {
  if (!socket || socket.destroyed || !socket.writable) return false
  try {
    socket.write(wsFrame(opcode, payload))
    return true
  } catch {
    return false
  }
}

function closeSocket(socket, code = 1000, reason = '') {
  if (!socket || socket.destroyed) return
  try {
    const text = Buffer.from(String(reason).slice(0, 100), 'utf8')
    const payload = Buffer.alloc(2 + text.length)
    payload.writeUInt16BE(code, 0)
    text.copy(payload, 2)
    sendFrame(socket, 8, payload)
  } catch { /* ignore */ }
  try { socket.end() } catch { /* ignore */ }
  setTimeout(() => { try { socket.destroy() } catch { /* ignore */ } }, 400).unref?.()
}

function sendJson(state, client, message) {
  if (!client || !client.socket || client.socket.destroyed) return false
  return sendFrame(client.socket, 1, Buffer.from(JSON.stringify(message), 'utf8'))
}

function rejectUpgrade(socket, code, reason) {
  try {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    socket.end()
  } catch { /* ignore */ }
}

function parseWsFrames(state, client) {
  const socket = client.socket
  let buffer = Buffer.alloc(0)
  let fragments = []
  let fragOpcode = null

  const cleanup = (reason) => {
    if (client.closed) return
    client.closed = true
    if (state.client === client) state.client = null
    for (const [id, pending] of state.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`Edge 扩展连接已断开：${reason}`))
      state.pending.delete(id)
    }
    logEvent('ws:close', reason)
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_WS_PAYLOAD * 2) {
      closeSocket(socket, 1009, 'message too large')
      return
    }
    while (true) {
      if (buffer.length < 2) break
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = (b0 & 0x70) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (rsv) { closeSocket(socket, 1002, 'reserved bits'); return }
      if (len === 126) {
        if (buffer.length < 4) break
        len = buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buffer.length < 10) break
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(MAX_WS_PAYLOAD)) { closeSocket(socket, 1009, 'message too large'); return }
        len = Number(big)
        offset = 10
      }
      if (!masked) { closeSocket(socket, 1002, 'client frame must be masked'); return }
      if (len > MAX_WS_PAYLOAD) { closeSocket(socket, 1009, 'message too large'); return }
      if (buffer.length < offset + 4) break
      const mask = buffer.subarray(offset, offset + 4)
      offset += 4
      if (buffer.length < offset + len) break
      const payload = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) payload[i] = buffer[offset + i] ^ mask[i & 3]
      buffer = buffer.subarray(offset + len)

      if (opcode === 8) {
        sendFrame(socket, 8, payload.subarray(0, Math.min(2, payload.length)))
        try { socket.end() } catch { /* ignore */ }
        return
      }
      if (opcode === 9) {
        sendFrame(socket, 10, payload)
        continue
      }
      if (opcode === 10) {
        client.lastSeen = Date.now()
        continue
      }
      if (opcode === 1 || opcode === 2) {
        if (fragments.length) { closeSocket(socket, 1002, 'unexpected data frame'); return }
        if (fin) {
          if (opcode === 1) onWsMessage(state, client, payload.toString('utf8'))
          continue
        }
        fragOpcode = opcode
        fragments = [payload]
        continue
      }
      if (opcode === 0) {
        if (fragOpcode === null) { closeSocket(socket, 1002, 'unexpected continuation'); return }
        fragments.push(payload)
        const total = fragments.reduce((n, b) => n + b.length, 0)
        if (total > MAX_WS_PAYLOAD) { closeSocket(socket, 1009, 'message too large'); return }
        if (fin) {
          const full = Buffer.concat(fragments)
          const op = fragOpcode
          fragments = []
          fragOpcode = null
          if (op === 1) onWsMessage(state, client, full.toString('utf8'))
        }
        continue
      }
      closeSocket(socket, 1002, 'unsupported opcode')
      return
    }
  })
  socket.on('close', () => cleanup('socket closed'))
  socket.on('end', () => cleanup('socket ended'))
  socket.on('error', (error) => cleanup(String(error && error.message || error)))
}

function wakeConnectWaiters(state, client) {
  for (const waiter of [...state.waiters]) {
    clearTimeout(waiter.timer)
    state.waiters.delete(waiter)
    waiter.resolve(client)
  }
}

function onWsMessage(state, client, text) {
  if (client.closed) return
  client.lastSeen = Date.now()
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'hello') {
    if (msg.extensionId !== state.allowedExtensionId) {
      logEvent('ws:hello', `拒绝扩展 ID ${String(msg.extensionId).slice(0, 80)}`)
      closeSocket(client.socket, 1008, 'extension id mismatch')
      return
    }
    if (Number(msg.protocol) !== PROTOCOL_VERSION) {
      logEvent('ws:hello', `协议版本不匹配 ${msg.protocol}`)
      closeSocket(client.socket, 1008, 'protocol mismatch')
      return
    }
    client.hello = {
      name: String(msg.name || ''),
      version: String(msg.version || ''),
      extensionId: String(msg.extensionId),
      browser: String(msg.browser || ''),
      protocol: PROTOCOL_VERSION,
      userAgent: typeof msg.userAgent === 'string' ? msg.userAgent : '',
    }
    logEvent('ws:hello', `connected ${client.hello.name} v${client.hello.version}`)
    wakeConnectWaiters(state, client)
    return
  }

  if (msg.type === 'heartbeat' || msg.type === 'pong') return

  if (msg.type === 'response') {
    const pending = state.pending.get(String(msg.id))
    if (!pending) return
    clearTimeout(pending.timer)
    state.pending.delete(String(msg.id))
    if (msg.ok) pending.resolve(msg.result)
    else pending.reject(new Error(String(msg.error?.message || 'Edge 扩展返回了未知错误')))
  }
}

function handleUpgrade(state, req, socket) {
  socket.on('error', () => { /* handled by ws parser after upgrade */ })
  let pathname = ''
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
  } catch { /* ignore */ }
  if (pathname !== '/ws') {
    rejectUpgrade(socket, 404, 'Not Found')
    return
  }
  const origin = String(req.headers.origin || '')
  const allowedOrigin = `chrome-extension://${state.allowedExtensionId}`
  if (origin !== allowedOrigin) {
    logEvent('ws:origin', `拒绝 Origin=${origin || '(none)'}`)
    rejectUpgrade(socket, 403, 'Forbidden')
    return
  }
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !key) {
    rejectUpgrade(socket, 400, 'Bad Request')
    return
  }
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'))
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 30000)

  const old = state.client
  if (old) closeSocket(old.socket, 1000, 'replaced by a newer connection')

  const client = { socket, hello: null, lastSeen: Date.now(), closed: false }
  state.client = client
  parseWsFrames(state, client)
  const helloTimer = setTimeout(() => {
    if (state.client === client && !client.hello) closeSocket(socket, 1008, 'hello timeout')
  }, 5000)
  helloTimer.unref?.()
}

function readiness(state) {
  return Boolean(state.client && state.client.hello && !state.client.closed && !state.client.socket.destroyed)
}

function disconnectedMessage(state) {
  return [
    '未连接到 Edge 增强扩展。',
    `请确认：①插件 ${PLUGIN_NAME} 已启用；②在 Edge 地址栏打开 edge://extensions，开启“开发人员模式”，点击“加载解压缩的扩展”，选择目录：${EXTENSION_DIR}；③点击扩展图标确认显示“已连接 DSH”。`,
  ].join('\n')
}

async function findClient(state, timeoutMs = 1600) {
  if (readiness(state)) return state.client
  if (state.serverError) throw new Error(state.serverError)
  await state.readyPromise
  if (state.serverError) throw new Error(state.serverError)
  if (readiness(state)) return state.client
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        state.waiters.delete(waiter)
        reject(new Error(disconnectedMessage(state)))
      }, timeoutMs),
    }
    state.waiters.add(waiter)
  })
}

async function bridgeCall(state, method, params = {}, timeoutMs = 30000) {
  const client = await findClient(state)
  const id = String(++state.seq)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id)
      reject(new Error(`Edge 扩展响应超时（${method}，${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    state.pending.set(id, { resolve, reject, timer })
    const sent = sendJson(state, client, { type: 'request', id, method, params })
    if (!sent) {
      clearTimeout(timer)
      state.pending.delete(id)
      reject(new Error(disconnectedMessage(state)))
    }
  })
}

function startServer(state, config) {
  const server = http.createServer((req, res) => {
    let pathname = ''
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch { /* ignore */ }
    if (req.method === 'GET' && pathname === '/health') {
      const body = Buffer.from(JSON.stringify({
        ok: true,
        name: PLUGIN_NAME,
        version: VERSION,
        port: state.port,
        allowedExtensionId: state.allowedExtensionId,
        connected: readiness(state),
        client: readiness(state) ? {
          name: state.client.hello.name,
          version: state.client.hello.version,
          extensionId: state.client.hello.extensionId,
          protocol: state.client.hello.protocol,
        } : null,
        error: state.serverError || undefined,
      }), 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': String(body.length) })
      res.end(body)
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  })
  state.server = server
  state.readyPromise = new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    server.once('error', (error) => {
      state.serverError = error?.code === 'EADDRINUSE'
        ? `本地桥接端口 ${state.port} 已被占用；可关闭占用该端口的程序，或修改插件配置 port。`
        : `Edge 浏览器增强桥接启动失败：${String(error?.message || error)}`
      logEvent('server:error', state.serverError)
      done()
    })
    server.listen(state.port, '127.0.0.1', () => {
      state.listening = true
      logEvent('server:listen', `http://127.0.0.1:${state.port} extension=${state.allowedExtensionId}`)
      done()
    })
  })
  state.pingTimer = setInterval(() => {
    const client = state.client
    if (!client) return
    if (Date.now() - client.lastSeen > 70000) {
      logEvent('ws:timeout', 'extension heartbeat timed out')
      closeSocket(client.socket, 1001, 'heartbeat timeout')
      return
    }
    sendFrame(client.socket, 9, Buffer.from(String(Date.now()), 'utf8'))
  }, 20000)
  state.pingTimer.unref?.()
  server.on('upgrade', (req, socket) => handleUpgrade(state, req, socket))
  void config
  return () => {
    clearInterval(state.pingTimer)
    for (const waiter of [...state.waiters]) {
      clearTimeout(waiter.timer)
      state.waiters.delete(waiter)
    }
    for (const [id, pending] of state.pending) {
      clearTimeout(pending.timer)
      state.pending.delete(id)
      pending.reject(new Error('DSH 插件已卸载'))
    }
    if (state.client) closeSocket(state.client.socket, 1001, 'plugin unloaded')
    try { server.closeAllConnections?.() } catch { /* ignore */ }
    try { server.close() } catch { /* ignore */ }
  }
}

/* ----------------------------------------------------------------------------
 * DPAPI cookie vault
 * -------------------------------------------------------------------------- */

function invokePowerShell(script, inputText, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Cookie 保险库的 DPAPI 加密仅支持 Windows。'))
      return
    }
    const exe = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe'
    let child
    try {
      child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(reject, new Error('Windows DPAPI 操作超时'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => {
      if (code !== 0) finish(reject, new Error(`Windows DPAPI 操作失败：${err.trim().slice(0, 300) || `退出码 ${code}`}`))
      else finish(resolve, out.trim())
    })
    try {
      child.stdin.end(inputText)
    } catch (error) {
      finish(reject, error)
    }
  })
}

async function dpapiTransform(operation, base64) {
  const method = operation === 'protect' ? 'Protect' : 'Unprotect'
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd().Trim()',
    '$bytes = [Convert]::FromBase64String($raw)',
    `$out = [System.Security.Cryptography.ProtectedData]::${method}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ')
  const result = await invokePowerShell(script, base64)
  if (!result || !/^[A-Za-z0-9+/=]+$/.test(result)) throw new Error('Windows DPAPI 返回了不可识别的数据')
  return result
}

async function readVault() {
  let raw
  try {
    raw = await fsp.readFile(VAULT_FILE, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, sites: {} }
    throw error
  }
  try {
    const trimmed = raw.trim()
    const encoded = trimmed.startsWith('DPAPI1\n') ? trimmed.slice('DPAPI1\n'.length).trim() : trimmed
    const clear = await dpapiTransform('unprotect', encoded)
    const text = Buffer.from(clear, 'base64').toString('utf8')
    const vault = JSON.parse(text)
    if (!vault || typeof vault !== 'object' || !vault.sites || typeof vault.sites !== 'object') throw new Error('保险库内容格式无效')
    return { version: 1, sites: vault.sites }
  } catch (error) {
    throw new Error(`读取 Cookie 保险库失败：${String(error?.message || error)}。保险库文件位于 ${VAULT_FILE}`)
  }
}

async function writeVault(vault) {
  await fsp.mkdir(DATA_DIR, { recursive: true, mode: 0o700 })
  const json = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), sites: vault.sites || {} })
  const encrypted = await dpapiTransform('protect', Buffer.from(json, 'utf8').toString('base64'))
  const tmp = `${VAULT_FILE}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, `DPAPI1\n${encrypted}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    await fsp.rename(tmp, VAULT_FILE)
  } catch (error) {
    try { await fsp.unlink(tmp) } catch { /* ignore */ }
    throw error
  }
}

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url)
}

function hostnameOf(url) {
  try {
    const parsed = new URL(url)
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('not http')
    return parsed.hostname.toLowerCase()
  } catch {
    throw new Error('需要一个有效的 http:// 或 https:// 网址')
  }
}

function normalizeSite(input) {
  let s = String(input == null ? '' : input).trim()
  if (!s) throw new Error('site 不能为空')
  if (/^https?:\/\//i.test(s)) return hostnameOf(s)
  s = s.replace(/^\.+/, '').replace(/\/.*$/, '').toLowerCase()
  if (!s) throw new Error('site 无效')
  try {
    const host = new URL(`http://${s}`).hostname.toLowerCase()
    if (!host || !/^[a-z0-9.-]+$/.test(host)) throw new Error('bad host')
    return host
  } catch {
    throw new Error(`无法识别站点：${input}`)
  }
}

function summarizeCookieMetadata(c) {
  return {
    name: String(c.name || ''),
    domain: String(c.domain || ''),
    path: String(c.path || '/'),
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    session: Boolean(c.session),
    expiresAt: Number.isFinite(c.expirationDate) ? new Date(c.expirationDate * 1000).toISOString() : null,
  }
}

/* ----------------------------------------------------------------------------
 * Model-facing formatting
 * -------------------------------------------------------------------------- */

const TOOL_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value == null ? '' : value) }],
}

function defineTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: TOOL_OUTPUT,
    execute: async (args, exec) => {
      try {
        const value = await spec.run(args && typeof args === 'object' ? args : {}, exec || {})
        return typeof value === 'string' ? value : JSON.stringify(value)
      } catch (error) {
        logEvent(`tool:${spec.name}`, error instanceof Error ? error.message : String(error))
        return `[Edge 浏览器] 错误：${String(error?.message || error)}`
      }
    },
    isConcurrencySafe: () => false,
  }
}

function actionLabel(action) {
  return ({
    open: '已打开',
    navigate: '已导航',
    activate: '已切换',
    reload: '已刷新',
    back: '已后退',
    forward: '已前进',
    close: '已关闭',
  })[action] || '已处理'
}

function formatTabLine(tab) {
  const flag = tab.active ? ' [当前]' : ''
  return `#${tab.id}${flag} ${tab.title || '(无标题)'}\n  ${tab.url}${tab.status ? `  (${tab.status})` : ''}`
}

function formatTabs(result) {
  const tabs = result.tabs || []
  const lines = [`Edge 可自动化标签页：显示 ${tabs.length} / ${result.total ?? tabs.length} 个`]
  if (result.activeTabId != null) lines.push(`当前活动标签页：#${result.activeTabId}`)
  lines.push('')
  for (const tab of tabs) lines.push(formatTabLine(tab))
  if (!tabs.length) lines.push('(没有 HTTP(S) 标签页；可用 edge_tabs action=open url="https://..." 打开)')
  return lines.join('\n')
}

function formatTarget(target) {
  if (!target) return '(未知元素)'
  const parts = [`${target.role || target.tag || 'element'}`]
  if (target.text) parts.push(JSON.stringify(target.text))
  const attrs = []
  if (target.tag && target.role && target.tag !== target.role) attrs.push(`tag=${target.tag}`)
  if (target.type) attrs.push(`type=${target.type}`)
  if (target.id) attrs.push(`id=${target.id}`)
  if (target.name) attrs.push(`name=${target.name}`)
  if (target.placeholder) attrs.push(`placeholder=${JSON.stringify(target.placeholder)}`)
  if (target.value !== undefined) attrs.push(`value=${JSON.stringify(target.value)}${target.valueTruncated ? '…' : ''}`)
  if (target.checked !== undefined) attrs.push(target.checked ? 'checked' : 'unchecked')
  if (target.disabled) attrs.push('disabled')
  if (target.href) attrs.push(`href=${target.href}`)
  return `${parts.join(' ')}${attrs.length ? ` [${attrs.join(', ')}]` : ''}`
}

function formatElement(e) {
  const role = e.role || e.tag || 'element'
  let line = `[${e.ref}] ${role}`
  if (e.text) line += ` ${JSON.stringify(e.text)}`
  const attrs = []
  if (e.tag && e.role && e.tag !== e.role) attrs.push(e.tag)
  if (e.type) attrs.push(`type=${e.type}`)
  if (e.name) attrs.push(`name=${e.name}`)
  if (e.placeholder) attrs.push(`placeholder=${JSON.stringify(e.placeholder)}`)
  if (e.value !== undefined) attrs.push(`value=${JSON.stringify(e.value)}${e.valueTruncated ? '…' : ''}`)
  if (e.checked !== undefined) attrs.push(e.checked ? 'checked' : 'unchecked')
  if (e.required) attrs.push('required')
  if (e.disabled) attrs.push('disabled')
  if (e.href) attrs.push(`href=${e.href}`)
  if (attrs.length) line += `  {${attrs.join(', ')}}`
  return line
}

function formatSnapshot(data) {
  const tab = data.tab || {}
  const frames = Array.isArray(data.frames) ? data.frames : []
  const lines = [
    `Edge 页面快照：${tab.title || '(无标题)'}`,
    `URL：${tab.url || ''}`,
    `标签页：#${tab.id ?? '?'}  状态：${tab.status || '?'}  框架数：${frames.length}`,
    '',
    '使用说明：点击/输入优先传元素的 ref（例如 a3f9e1）；ref 只在当前页面版本有效，页面重绘或跳转后重新 snapshot。',
  ]
  for (const frame of frames) {
    const main = frame.frameId === 0 || frame.top
    lines.push('')
    lines.push(`──── ${main ? '主框架' : '子框架'} frameId=${frame.frameId}  ${frame.url}${frame.title ? `  — ${frame.title}` : ''}`)
    const viewport = frame.viewport || {}
    if (viewport.width) lines.push(`  视口 ${viewport.width}×${viewport.height}；滚动 (${viewport.scrollX ?? 0}, ${viewport.scrollY ?? 0}) / 总高 ${viewport.scrollHeight ?? 0}`)
    if (frame.scopeFound === false) {
      lines.push('  rootSelector 没有匹配到元素。')
      continue
    }
    const elements = Array.isArray(frame.elements) ? frame.elements : []
    lines.push(`  可交互元素：显示 ${elements.length} / ${frame.totalMatches ?? elements.length}${frame.elementsTruncated ? '（更多元素未显示，可提高 maxElements 或缩小 rootSelector）' : ''}`)
    for (const el of elements) lines.push(`  ${formatElement(el)}`)
    if (frame.text) {
      lines.push('  正文摘录：')
      for (const line of String(frame.text).split('\n')) lines.push(`  │ ${line}`)
      if (frame.textTruncated) lines.push(`  …正文已截断（原文 ${frame.totalTextChars ?? '?'} 字符）`)
    }
    if (frame.includeHidden) {
      if (frame.hiddenText) {
        lines.push('  隐藏/折叠/补充文字（includeHidden）：')
        for (const line of String(frame.hiddenText).split('\n')) lines.push(`  ┊ ${line}`)
        if (frame.hiddenTextTruncated) lines.push(`  …隐藏文字已截断（原文 ${frame.totalHiddenTextChars ?? '?'} 字符）`)
      } else {
        lines.push('  （没有发现额外的隐藏/折叠/补充文字）')
      }
    }
  }
  const output = lines.join('\n')
  if (output.length > 36000) {
    return `${output.slice(0, 36000)}\n…（快照输出超过 36000 字符，已截断；可减小 textLimit / hiddenTextLimit / maxElements 或传 rootSelector 缩小范围）`
  }
  return output
}

function imageDimensions(buffer, format) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  if (format === 'png' || (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer.subarray(1, 4).toString() === 'PNG')) {
    if (buffer.subarray(1, 4).toString() === 'PNG') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
    }
  }
  if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xFF) {
        offset++
        continue
      }
      const marker = buffer[offset + 1]
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD9)) {
        offset += 2
        continue
      }
      if (offset + 4 > buffer.length) break
      const segmentLength = buffer.readUInt16BE(offset + 2)
      if (segmentLength < 2) break
      if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7)
        || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
        if (offset + 9 > buffer.length) break
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
      }
      offset += 2 + segmentLength
    }
  }
  return null
}

function formatCookieMetaList(entry) {
  const cookies = Array.isArray(entry.cookies) ? entry.cookies : []
  const lines = [`- ${entry.site}：${cookies.length} 个 Cookie，保存于 ${formatClock(entry.savedAt)}`]
  const shown = cookies.slice(0, 60)
  for (const c of shown) {
    const flags = [c.httpOnly ? 'HttpOnly' : null, c.secure ? 'Secure' : null, c.session ? '会话' : (c.expiresAt ? `到期 ${formatClock(c.expiresAt)}` : null)].filter(Boolean).join(' / ')
    lines.push(`    · ${c.name}  [${c.domain}${c.path || '/'}${flags ? `; ${flags}` : ''}]`)
  }
  if (cookies.length > shown.length) lines.push(`    …还有 ${cookies.length - shown.length} 个名称未显示`)
  return lines.join('\n')
}

async function activeWebTab(state) {
  const result = await bridgeCall(state, 'tabs', { action: 'active' })
  const tab = result.tab
  if (!tab || !isHttpUrl(tab.url)) {
    throw new Error('当前活动标签页不是 HTTP(S) 网页。请先在 Edge 打开目标网站，或用 edge_tabs action=open 打开。')
  }
  return tab
}

/* ----------------------------------------------------------------------------
 * Tool implementations
 * -------------------------------------------------------------------------- */

function buildTools(state) {
  return [
    defineTool({
      name: 'edge_tabs',
      description:
        '查看或操作 Microsoft Edge 标签页。list 列出 HTTP(S) 标签页；open 打开网址；navigate 让当前/指定标签页访问网址；activate 切换标签页；reload/back/forward/close 控制标签页。未给 tabId 时默认当前活动标签页。先 list 可看清当前用户正在看哪个页面。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'active', 'open', 'navigate', 'activate', 'reload', 'back', 'forward', 'close'], description: '默认 list。', default: 'list' },
          tabId: { type: 'integer', description: '目标标签页 id；open 不需要，其余动作省略时使用当前活动标签页。' },
          url: { type: 'string', description: 'open/navigate 使用的完整 http:// 或 https:// 地址。' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 最多返回多少个标签页，默认 30。' },
        },
      },
      run: async (args) => {
        const action = args.action || 'list'
        const result = await bridgeCall(state, 'tabs', args, 30000)
        if (action === 'list') return formatTabs(result)
        if (action === 'close') return `已关闭标签页 #${result.tab.id}：${result.tab.title || '(无标题)'}\n${result.tab.url}`
        const lines = [`${actionLabel(action)} 标签页 #${result.tab.id}：${result.tab.title || '(无标题)'}`, result.tab.url || '', `状态：${result.tab.status || '?'}${typeof result.loaded === 'boolean' ? (result.loaded ? '（已加载）' : '（仍在加载，可稍后 snapshot 或 wait）') : ''}`]
        return lines.join('\n')
      },
    }),

    defineTool({
      name: 'edge_snapshot',
      description:
        '读取当前 Edge 网页的可操作快照：标题、URL、各 frame 的按钮/链接/输入框等可见元素及其稳定 ref（如 a3f9e1）、正文摘录。执行点击或输入前先调用它并优先使用 ref；可以传 textLimit、maxElements、rootSelector 控制输出大小。默认只读渲染后的可见文字；传 includeHidden=true 会额外收集折叠/隐藏节点（display:none、hidden、未展开的 details 等）和开放 Shadow DOM 中的文字及 aria-label/title/alt/placeholder，输出到“隐藏/折叠/补充文字”段落；hiddenTextLimit 控制该段落上限。扫描开放 Shadow DOM 和所有允许访问的 iframe；Canvas 像素文字、封闭 Shadow DOM、未生成的虚拟列表仍读不到。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          maxElements: { type: 'integer', minimum: 1, maximum: 300, description: '每个 frame 最多返回多少个可交互元素，默认 100。' },
          textLimit: { type: 'integer', minimum: 0, maximum: 12000, description: '每个 frame 正文摘录上限（字符），默认 3000；0 表示不返回正文。' },
          includeText: { type: 'boolean', description: '是否返回正文摘录，默认 true。' },
          includeHidden: { type: 'boolean', description: '是否额外收集折叠/隐藏节点和开放 Shadow DOM 的文字，默认 false。' },
          hiddenTextLimit: { type: 'integer', minimum: 0, maximum: 20000, description: 'includeHidden=true 时每个 frame 隐藏/折叠文字上限（字符），默认 4000。' },
          rootSelector: { type: 'string', description: '可选：只扫描这个 CSS 选择器匹配的子树（例如 main 或 #app）。' },
        },
      },
      run: async (args) => {
        const data = await bridgeCall(state, 'snapshot', args, 30000)
        return formatSnapshot(data)
      },
    }),

    defineTool({
      name: 'edge_screenshot',
      description:
        '截取 Edge 页面并保存为图片文件。默认截当前可见视口；fullPage=true 尽量截整页长图；传 selector（主框架 CSS 选择器）截取指定元素。图片保存到 DSH 数据目录并返回绝对路径，可再用 read_image 查看或用 present 给用户。支持 png（默认）和 jpeg（quality 1-100）；超大页面会自动缩放以适配本机桥接。真实截图依赖 Edge 调试接口，若目标标签页正打开开发者工具需先关闭。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          fullPage: { type: 'boolean', description: '是否尽量截取整页长图，默认 false（可见视口）。' },
          selector: { type: 'string', description: '可选：只截取该主框架 CSS 选择器对应的元素。' },
          format: { type: 'string', enum: ['png', 'jpeg'], default: 'png', description: '输出格式，默认 png。' },
          quality: { type: 'integer', minimum: 1, maximum: 100, description: 'JPEG 质量 1-100，默认 85。' },
          waitMs: { type: 'integer', minimum: 0, maximum: 3000, description: '截图前等待毫秒数，默认 0。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'screenshot', args, 60000)
        const format = result.format === 'jpeg' ? 'jpeg' : 'png'
        const ext = format === 'jpeg' ? 'jpg' : 'png'
        const buffer = Buffer.from(String(result.data || ''), 'base64')
        if (!buffer.length) throw new Error('Edge 返回了空截图')
        const dims = imageDimensions(buffer, format)
        const tab = result.tab || {}
        await fsp.mkdir(SCREENSHOT_DIR, { recursive: true, mode: 0o700 })
        const file = path.join(SCREENSHOT_DIR, `edge-${tab.id ?? 'tab'}-${Date.now()}.${ext}`)
        await fsp.writeFile(file, buffer, { mode: 0o600 })
        const scope = result.selector ? `元素 ${result.selector}` : result.fullPage ? '整页长图' : '可见视口'
        const sizeText = dims ? `${dims.width}×${dims.height}` : '未知'
        const lines = [
          `截图已保存：${file}`,
          `尺寸：${sizeText}；格式：${format.toUpperCase()}；范围：${scope}${result.scaled ? `（内容较大，已缩放至 ${Math.round((result.scale || 1) * 100)}%）` : ''}`,
          `页面：${tab.title || '(无标题)'}`,
          tab.url || '',
          '可使用 read_image 查看图片，或用 present 把它给用户。',
        ]
        return lines.filter((line, i) => line !== '' || i === 3).join('\n')
      },
    }),

    defineTool({
      name: 'edge_click',
      description:
        '点击 Edge 页面中的元素。用 ref（来自 edge_snapshot）、selector 或 text（可见文字/aria-label/placeholder）定位；至少给一个。mode=auto（默认）先尝试真实鼠标事件（isTrusted=true，最接近用户点击），元素被遮挡、位于 iframe 或调试接口不可用时回退 DOM click()；mode=pointer 强制真实点击，mode=dom 强制 el.click()，mode=events 强制派发 pointer/mouse 事件。按钮点不动时可换 mode 排查。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          ref: { type: 'string', description: 'edge_snapshot 返回的元素 ref，例如 a3f9e1。' },
          selector: { type: 'string', description: 'CSS 选择器；找不到 ref 时可用。' },
          text: { type: 'string', description: '目标元素的可见文字/aria-label/placeholder（先精确匹配，再包含匹配）。' },
          exact: { type: 'boolean', description: 'text 是否必须精确匹配（默认 false）。' },
          mode: { type: 'string', enum: ['auto', 'pointer', 'dom', 'events'], default: 'auto', description: '点击方式，默认 auto。' },
          button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left', description: '鼠标键，默认 left。' },
          clickCount: { type: 'integer', minimum: 1, maximum: 2, description: '点击次数，1=单击，2=双击，默认 1。' },
          frameId: { type: 'integer', description: '可选：把范围限制在指定 frameId。' },
          waitMs: { type: 'integer', minimum: 0, maximum: 3000, description: '点击后等待多少毫秒再返回页面状态，默认 150。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'click', args, 30000)
        const methodName = ({ pointer: '真实鼠标输入（isTrusted）', dom: 'DOM click()', events: '派发 pointer/mouse 事件' })[result.method] || result.method
        const lines = [
          `点击成功：${methodName}${result.fallbackReason ? `；原因：${result.fallbackReason}` : ''}`,
          `目标：${formatTarget(result.target)}${result.disabled ? '（元素处于 disabled）' : ''}  frameId=${result.frameId}`,
          `之后页面：${result.tab.title || '(无标题)'}`,
          result.tab.url,
        ]
        if (result.manualOnly) lines.push(result.manualOnly)
        return lines.join('\n')
      },
    }),

    defineTool({
      name: 'edge_type',
      description:
        '给 Edge 页面中的输入框、textarea、下拉框或 contenteditable 填写内容。用 ref（来自 edge_snapshot）、selector 或 label（可见标签/placeholder/name）定位。通过原生 value setter 并派发 input/change 事件，兼容 React/Vue 受控输入。value 传空字符串会清空。submit=true 会派发 Enter，并在表单存在时 requestSubmit()。文件上传不支持。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['value'],
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          ref: { type: 'string', description: 'edge_snapshot 返回的元素 ref。' },
          selector: { type: 'string', description: '输入元素的 CSS 选择器。' },
          label: { type: 'string', description: '目标输入框的标签/placeholder/aria-label/name 文字。' },
          value: { type: 'string', description: '要填入的文本；空字符串表示清空。' },
          submit: { type: 'boolean', description: '填完后是否按 Enter/提交表单，默认 false。' },
          frameId: { type: 'integer', description: '可选：限制在指定 frameId。' },
          waitMs: { type: 'integer', minimum: 0, maximum: 3000, description: '填写后等待多少毫秒再返回，默认 120。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'type', args, 30000)
        const lines = [
          `输入成功：${formatTarget(result.target)}  frameId=${result.frameId}`,
          `当前长度 ${result.length}${result.valuePreview !== undefined ? `；值预览：${JSON.stringify(result.valuePreview)}` : ''}`,
        ]
        if (args.submit) lines.push(result.submitted ? '已触发 Enter/表单提交。' : `未检测到表单提交${result.submitError ? `：${result.submitError}` : ''}。`)
        if (result.validationMessage) lines.push(`表单校验提示：${result.validationMessage}`)
        lines.push(`之后页面：${result.tab.title || '(无标题)'}\n${result.tab.url}`)
        return lines.join('\n')
      },
    }),

    defineTool({
      name: 'edge_key',
      description:
        '向 Edge 当前页面发送真实键盘按键（CDP），常用于 Enter、Escape、Tab、方向键，或 Ctrl+A、Ctrl+C、Ctrl+Enter 等快捷键。先用 edge_click/edge_type 聚焦目标元素。key 可用 Enter、Tab、Escape、Backspace、Delete、ArrowUp/Down/Left/Right、Home、End、PageUp、PageDown、Space，或单个字符（如 a、1）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['key'],
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          key: { type: 'string', description: '按键名或单个字符，例如 Enter、Escape、a。' },
          modifiers: { type: 'array', items: { type: 'string', enum: ['alt', 'ctrl', 'meta', 'shift'] }, description: '修饰键列表，例如 ["ctrl"]。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'key', args, 20000)
        return `已发送按键：${[...(result.modifiers || []), result.key].join('+')}\n之后页面：${result.tab.title || '(无标题)'}\n${result.tab.url}`
      },
    }),

    defineTool({
      name: 'edge_eval',
      description:
        '在 Edge 当前网页的主框架页面环境执行 JavaScript 表达式。可读取或修改 DOM、文本、样式、属性、输入值和注入代码；能等待 Promise（await 请包在 (async()=>{ ... })() 中），返回 JSON 可序列化的结果（过长会截断）。该执行借调试接口进行，不受页面 CSP 阻止，但无法访问扩展 API 或 Node。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['expression'],
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          expression: { type: 'string', description: 'JavaScript 表达式；支持 Promise。修改 DOM 时建议返回摘要值。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'eval', args, 45000)
        const r = result.result || {}
        let printed
        if (r.type === 'undefined') printed = 'undefined'
        else if (r.type === 'object' && r.value === null && r.description === 'null') printed = 'null'
        else if (r.value !== null && r.value !== undefined && typeof r.value === 'object') {
          try { printed = JSON.stringify(r.value, null, 2) } catch { printed = r.description || String(r.value) }
        } else if (r.value !== null && r.value !== undefined) printed = String(r.value)
        else printed = r.description ?? 'null'
        return `页面脚本执行成功：\n${truncate(printed, 14000)}\n\n之后页面：${result.tab.title || '(无标题)'}\n${result.tab.url}`
      },
    }),

    defineTool({
      name: 'edge_wait',
      description:
        '等待 Edge 页面满足条件，适合点击/输入/导航后的异步验证。可等待 selector 出现、text 出现（不区分大小写，正文或标题）、当前 URL 包含 urlContains、或 load=true 页面加载完成；多个条件同时给表示全部满足。超时不会抛错，而是说明哪些条件未满足，便于接着 edge_snapshot 看实际状态。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', description: '目标标签页 id；省略为当前活动标签页。' },
          selector: { type: 'string', description: '等待匹配的 CSS 选择器（含开放 Shadow DOM）。' },
          text: { type: 'string', description: '等待出现的文字（不区分大小写）。' },
          urlContains: { type: 'string', description: '等待当前标签页 URL 包含的片段。' },
          load: { type: 'boolean', description: '是否等待标签页 status=complete。' },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 15000, description: '最长等待毫秒数，默认 5000。' },
          intervalMs: { type: 'integer', minimum: 100, maximum: 1000, description: '轮询间隔毫秒数，默认 200。' },
          frameId: { type: 'integer', description: '可选：只检查指定 frame。' },
        },
      },
      run: async (args) => {
        const result = await bridgeCall(state, 'wait', args, 25000)
        const pageLine = `${result.tab.title || '(无标题)'}\n${result.tab.url}`
        if (result.matched) return `等待成功（${result.waitedMs} ms）。\n页面：${pageLine}`
        return `等待超时（${result.waitedMs} ms）；未满足：${(result.missing || []).join('、') || '未知条件'}。\n页面：${pageLine}\n可调用 edge_snapshot 查看当前实际页面。`
      },
    }),

    defineTool({
      name: 'edge_cookie',
      description:
        '管理 Edge 登录态 Cookie 的本机加密保险库。save：保存当前页面适用的全部 Cookie（含 HttpOnly）并用 Windows DPAPI 加密；list：只列出站点、名称、域名、过期时间，不输出 Cookie 值；restore：把已保存的站点 Cookie 写回（先在 Edge 打开该站点，或传 url；也可传 site）；delete：删除保险库里的站点快照（需 confirm:true）；clear：清除当前站点在 Edge 中的 Cookie（需 confirm:true，不会删除保险库）。Cookie 值永远不会进入模型回复。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'save', 'restore', 'delete', 'clear'], default: 'list', description: '默认 list。' },
          site: { type: 'string', description: '可选：站点域名（如 example.com），用于 restore/delete；省略时用当前标签页域名。' },
          url: { type: 'string', description: '可选：http(s) 页面地址，用于 save/restore/clear；省略时用当前活动标签页。' },
          confirm: { type: 'boolean', description: 'delete 和 clear 必须显式传 true。' },
        },
      },
      run: async (args) => {
        const action = args.action || 'list'
        if (action === 'list') {
          const vault = await readVault()
          const entries = Object.values(vault.sites).sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))
          if (!entries.length) return 'Cookie 保险库为空。先在 Edge 登录站点，再调用 edge_cookie action=save。'
          const lines = [`Cookie 保险库（DPAPI 加密，仅显示元信息）：${entries.length} 个站点`, '']
          for (const entry of entries) lines.push(formatCookieMetaList(entry), '')
          return lines.join('\n').trimEnd()
        }
        if (action === 'save') {
          let url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : ''
          if (!url) {
            const tab = await activeWebTab(state)
            url = tab.url
          }
          if (!isHttpUrl(url)) throw new Error('save 需要当前标签页或 url 是 HTTP(S) 网址')
          const site = hostnameOf(url)
          const snap = await bridgeCall(state, 'cookie', { action: 'snapshot', url }, 30000)
          const cookies = Array.isArray(snap.cookies) ? snap.cookies : []
          if (!cookies.length) return `站点 ${site} 当前没有可保存的 Cookie（可能需要先登录，或等待登录完成）。`
          const vault = await readVault()
          const savedAt = new Date().toISOString()
          vault.sites[site] = {
            site,
            url,
            savedAt,
            cookies,
          }
          await writeVault(vault)
          const httpOnly = cookies.filter((c) => c.httpOnly).length
          const session = cookies.filter((c) => c.session).length
          return `已加密保存站点 ${site} 的登录态：${cookies.length} 个 Cookie（HttpOnly ${httpOnly} 个，会话 Cookie ${session} 个）。\n保存时间：${formatClock(savedAt)}\n保险库位置：${VAULT_FILE}\n可用 edge_cookie action=list 查看元信息（不会显示 Cookie 值）。`
        }
        if (action === 'restore') {
          const vault = await readVault()
          let tab = null
          try { tab = await activeWebTab(state) } catch { /* site/url may be given explicitly */ }
          const site = args.site ? normalizeSite(args.site) : (tab ? hostnameOf(tab.url) : (args.url ? hostnameOf(args.url) : null))
          if (!site) throw new Error('restore 需要 site 或 url，或者先在 Edge 打开目标站点')
          const entry = vault.sites[site]
          if (!entry) throw new Error(`保险库中没有站点 ${site} 的快照。已有：${Object.keys(vault.sites).join('、') || '(空)'}`)
          let url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : ''
          if (!url) {
            if (tab && isHttpUrl(tab.url)) {
              const host = hostnameOf(tab.url)
              if (host === site || host.endsWith(`.${site}`)) url = tab.url
            }
          }
          if (!url) throw new Error(`请先在 Edge 打开站点 ${site}（或传 url）后再执行 restore，避免写错站点。`)
          const host = hostnameOf(url)
          if (!(host === site || host.endsWith(`.${site}`))) throw new Error(`当前网址 ${host} 与保险库站点 ${site} 不匹配；请先打开 ${site} 或传匹配的 url。`)
          const cookies = Array.isArray(entry.cookies) ? entry.cookies : []
          const result = await bridgeCall(state, 'cookie', { action: 'restore', url, cookies }, 40000)
          const lines = [`已向 ${site} 写回 Cookie：成功 ${result.set}/${result.total}`]
          if (result.failed?.length) {
            lines.push(`失败 ${result.failed.length} 个：${result.failed.slice(0, 8).map((f) => `${f.name}（${f.reason}）`).join('；')}`)
          }
          lines.push('如果当前页面没有立刻变成登录状态，请调用 edge_tabs action=reload 刷新，或重新打开页面。Cookie 值不会输出。')
          return lines.join('\n')
        }
        if (action === 'delete') {
          if (args.confirm !== true) throw new Error('delete 会删除保险库里的站点快照，必须传 confirm:true')
          const vault = await readVault()
          let site = args.site ? normalizeSite(args.site) : null
          if (!site) {
            const tab = await activeWebTab(state)
            site = hostnameOf(tab.url)
          }
          if (!vault.sites[site]) throw new Error(`保险库中没有站点 ${site} 的快照`)
          delete vault.sites[site]
          await writeVault(vault)
          return `已从保险库删除站点 ${site} 的 Cookie 快照。`
        }
        if (action === 'clear') {
          if (args.confirm !== true) throw new Error('clear 会清除当前站点在 Edge 里的 Cookie，必须传 confirm:true')
          let url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : ''
          if (!url) url = (await activeWebTab(state)).url
          if (!isHttpUrl(url)) throw new Error('clear 需要一个 HTTP(S) 网址')
          const site = hostnameOf(url)
          const result = await bridgeCall(state, 'cookie', { action: 'clear', url }, 30000)
          return `已从 Edge 清除站点 ${site} 的 Cookie：${result.removed}/${result.total} 个。保险库中的快照没有改动。${result.failed?.length ? `\n失败 ${result.failed.length} 个：${result.failed.slice(0, 8).map((f) => `${f.name}（${f.reason}）`).join('；')}` : ''}`
        }
        throw new Error(`不支持的 action：${action}`)
      },
    }),
  ]
}

/* ----------------------------------------------------------------------------
 * Cordis plugin entry
 * -------------------------------------------------------------------------- */

export const name = PLUGIN_NAME
export const inject = ['tools']

export function apply(ctx, config = {}) {
  ensureDataDir()
  const state = {
    port: clampInt(config.port, 1024, 65535, DEFAULT_PORT),
    allowedExtensionId: typeof config.extensionId === 'string' && config.extensionId ? config.extensionId : EXTENSION_ID,
    server: null,
    serverError: '',
    serverStarted: false,
    readyPromise: Promise.resolve(),
    pingTimer: null,
    client: null,
    seq: 0,
    pending: new Map(),
    waiters: new Set(),
  }
  const disposers = []
  const stopServer = startServer(state, config)
  disposers.push(stopServer)

  for (const definition of buildTools(state)) {
    try {
      disposers.push(ctx.tools.register(definition))
    } catch (error) {
      logEvent(`tool:${definition.name}`, error instanceof Error ? error.message : String(error))
    }
  }

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch { /* ignore */ }
    }
    disposers.length = 0
  })
}
