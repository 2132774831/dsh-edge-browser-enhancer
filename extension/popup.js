const $ = (id) => document.getElementById(id)

let busy = false

function setNotice(text) {
  $('notice').textContent = text || ''
}

function render(status) {
  const connected = Boolean(status && status.connected)
  const dot = $('dot')
  dot.className = `dot ${busy ? 'busy' : connected ? 'on' : 'off'}`
  $('statusText').textContent = busy ? '正在连接…' : connected ? '已连接 DSH' : '未连接 DSH'
  if (connected) {
    $('statusDetail').textContent = `桥接正常 · v${status.version || '1.0.0'} · 扩展 ${status.extensionId || ''}`
  } else {
    $('statusDetail').textContent = status?.lastError || '请确认 DSH 的 Edge 浏览器增强插件已启用，然后点击“重新连接”。'
  }
  if (status?.endpoint) $('endpoint').value = status.endpoint
  const tab = status?.activeTab
  $('tabTitle').textContent = tab && tab.title ? tab.title : '—'
  $('tabUrl').textContent = tab && tab.url ? tab.url : '未找到可读取的标签页'
  $('meta').textContent = `DeepSeek Harness bridge protocol v${status?.version || '1.0.0'}`
  document.querySelectorAll('button').forEach((button) => { button.disabled = busy })
}

async function request(message) {
  try {
    return await chrome.runtime.sendMessage(message)
  } catch (error) {
    return { ok: false, connected: false, lastError: String((error && error.message) || error) }
  }
}

async function refresh() {
  const status = await request({ type: 'getStatus' })
  render(status)
}

async function run(action) {
  if (busy) return
  busy = true
  setNotice('')
  render({ connected: false, endpoint: $('endpoint').value })
  try {
    const response = await action()
    const status = await request({ type: 'getStatus' })
    busy = false
    render({ ...status, connected: response?.ok ? Boolean(response.connected) : Boolean(status?.connected), endpoint: response?.endpoint || status?.endpoint, lastError: response?.ok ? (response.connected ? '' : response.lastError || status?.lastError) : response?.error || status?.lastError })
    if (response && response.ok === false) setNotice(response.error || '操作失败')
    else if (!response?.connected) setNotice(response?.lastError || '仍未连接；DSH 插件未启动时会自动重试。')
  } catch (error) {
    busy = false
    setNotice(String((error && error.message) || error))
    await refresh()
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void refresh()
  const timer = setInterval(() => {
    if (!busy && !document.hidden) void refresh()
  }, 2000)
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true })
  $('reconnect').addEventListener('click', () => {
    void run(() => request({ type: 'reconnect' }))
  })
  $('save').addEventListener('click', () => {
    void run(() => request({ type: 'setEndpoint', endpoint: $('endpoint').value.trim() }))
  })
  $('endpoint').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('save').click()
  })
})
