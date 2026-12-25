import http from 'node:http'

const port = Number(process.env.DSH_EDGE_TEST_PORT || 47839)

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Edge Enhancer Test Page</title>
  <style>
    body { font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; margin: 24px; line-height: 1.6; }
    section { margin: 14px 0; padding: 12px; border: 1px solid #ccd7dd; border-radius: 8px; max-width: 720px; }
    button, input, select { font: inherit; padding: 5px 10px; }
    .wrap { position: relative; display: inline-block; }
    .overlay { position: absolute; inset: 0; background: rgba(40, 70, 90, .25); }
    .result { font-weight: 600; color: #1d5d70; }
  </style>
</head>
<body>
  <h1>Edge Enhancer Test Page</h1>
  <p id="session-state" class="result">登录态检查中…</p>

  <section>
    <h2>点击测试</h2>
    <button id="trusted-btn">真实点击按钮</button>
    <span id="trusted-result" class="result">等待点击</span>
    <script>
      window.clickLog = []
      document.getElementById('trusted-btn').addEventListener('click', (event) => {
        window.clickLog.push({ id: 'trusted-btn', trusted: event.isTrusted })
        document.getElementById('trusted-result').textContent = '点击成功 / trusted=' + event.isTrusted
      })
    </script>
  </section>

  <section>
    <h2>遮挡测试</h2>
    <div class="wrap">
      <button id="covered-btn" onclick="document.getElementById('covered-result').textContent='遮挡按钮已触发'">被遮挡按钮</button>
      <div class="overlay"></div>
    </div>
    <span id="covered-result" class="result">等待点击</span>
  </section>

  <section>
    <h2>输入与提交测试</h2>
    <input id="name-input" placeholder="请输入你的名字" aria-label="姓名">
    <span id="name-output" class="result">尚未输入</span>
    <form id="search-form" style="margin-top:10px">
      <input id="search-input" name="q" placeholder="搜索关键词">
      <button type="submit" id="submit-btn">提交表单</button>
    </form>
    <span id="form-result" class="result">表单未提交</span>
    <select id="color-select" aria-label="颜色">
      <option value="red">红色</option>
      <option value="green">绿色</option>
      <option value="blue">蓝色</option>
    </select>
    <span id="color-output" class="result">没有颜色</span>
  </section>

  <section>
    <h2>脚本修改测试</h2>
    <p id="eval-target">等待脚本修改</p>
    <button id="async-btn">异步按钮</button>
    <span id="async-result" class="result">等待异步结果</span>
  </section>

  <section>
    <h2>Shadow DOM 测试</h2>
    <div id="shadow-host"></div>
    <span id="shadow-result" class="result">等待影子按钮</span>
  </section>

  <section id="hidden-section">
    <h2>隐藏与折叠文字测试</h2>
    <details id="hidden-details">
      <summary>展开查看更多</summary>
      <p>折叠段落：老板的暗号是蓝鲸。</p>
      <div>折叠里的第二行文字。</div>
    </details>
    <div style="display:none">隐藏DIV：只有DOM里才有这段字。</div>
    <p hidden>hidden属性：不可见但存在。</p>
    <div aria-hidden="true" style="display:none">aria隐藏：这是额外暗号。</div>
    <button type="button" aria-label="隐藏按钮的无障碍说明" style="display:none">隐藏按钮</button>
  </section>

  <section>
    <h2>iframe 测试</h2>
    <iframe id="frame" srcdoc="<button id='frame-btn' onclick='this.textContent=&quot;框架按钮已点击&quot;'>框架按钮</button>"></iframe>
  </section>

  <script>
    const nameInput = document.getElementById('name-input')
    nameInput.addEventListener('input', () => {
      document.getElementById('name-output').textContent = '输入值=' + nameInput.value
    })
    document.getElementById('color-select').addEventListener('change', (event) => {
      document.getElementById('color-output').textContent = '颜色=' + event.target.value
    })
    document.getElementById('search-form').addEventListener('submit', (event) => {
      event.preventDefault()
      document.getElementById('form-result').textContent = '已提交：' + document.getElementById('search-input').value
    })
    document.getElementById('async-btn').addEventListener('click', () => {
      document.getElementById('async-result').textContent = '处理中…'
      setTimeout(() => { document.getElementById('async-result').textContent = '异步完成' }, 450)
    })
    const host = document.getElementById('shadow-host')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button id="shadow-btn">影子按钮</button><p>影子里的补充文字</p>'
    shadow.getElementById('shadow-btn').addEventListener('click', () => {
      document.getElementById('shadow-result').textContent = '影子按钮已触发'
    })
  </script>
  <script>
    fetch('/api/session').then((r) => r.json()).then((data) => {
      document.getElementById('session-state').textContent = data.authenticated ? '已登录（HttpOnly Cookie 存在）' : '未登录（HttpOnly Cookie 缺失）'
    })
  </script>
</body>
</html>`

function parseCookies(req) {
  const out = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
  if (url.pathname === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': [
        'dsh_edge_test_session=secret-http-only-123; HttpOnly; Path=/; Max-Age=3600; SameSite=Lax',
        'dsh_edge_test_theme=amber; Path=/; Max-Age=3600; SameSite=Lax',
      ],
    })
    res.end(html)
    return
  }
  if (url.pathname === '/api/session') {
    const cookies = parseCookies(req)
    const body = JSON.stringify({ authenticated: cookies.dsh_edge_test_session === 'secret-http-only-123', names: Object.keys(cookies).sort() })
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('Not Found')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`fixture listening http://127.0.0.1:${port}/`)
})
