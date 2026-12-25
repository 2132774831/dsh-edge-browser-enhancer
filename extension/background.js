/* DSH Edge Browser Enhancer — MV3 service worker.
 * Receives short JSON RPC commands from the local DSH Host plugin over
 * 127.0.0.1 and performs them with standard WebExtension APIs.
 */

const DEFAULT_ENDPOINT = 'ws://127.0.0.1:47831/ws'
const BRIDGE_VERSION = '1.1.0'
const PROTOCOL_VERSION = 1
const RECONNECT_ALARM = 'dsh-edge-bridge-reconnect'
const MAX_EVAL_CHARS = 120000

let socket = null
let connected = false
let connecting = false
let reconnectTimer = null
let heartbeatTimer = null
let lastError = ''
let currentEndpoint = DEFAULT_ENDPOINT

/* ----------------------------------------------------------------------------
 * Small helpers
 * -------------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url)
}

function errorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}

function tabSummary(tab) {
  if (!tab) return null
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    title: tab.title || '',
    url: tab.url || '',
    status: tab.status || '',
  }
}

async function activeEdgeTab() {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tabs.length) tabs = await chrome.tabs.query({ active: true })
  if (!tabs.length) throw new Error('没有找到活动的 Edge 标签页')
  return tabs[0]
}

async function resolveTab(tabId) {
  if (Number.isInteger(tabId)) {
    try {
      return await chrome.tabs.get(tabId)
    } catch {
      throw new Error(`找不到标签页 #${tabId}，可先用 edge_tabs action=list 查看`)
    }
  }
  return activeEdgeTab()
}

async function assertWebTab(tab) {
  if (!tab || !isHttpUrl(tab.url)) {
    throw new Error(`当前标签页不是 HTTP(S) 网页（${tab?.url || '未知地址'}），无法执行该操作`)
  }
  return tab
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  const started = Date.now()
  let tab = null
  while (Date.now() - started < timeoutMs) {
    tab = await chrome.tabs.get(tabId)
    if (tab.status === 'complete') {
      await sleep(120)
      return await chrome.tabs.get(tabId)
    }
    await sleep(150)
  }
  return tab || await chrome.tabs.get(tabId)
}

/* ----------------------------------------------------------------------------
 * Injected page-side function. It must be completely self-contained:
 * Chrome serializes its source and runs it in every targeted frame.
 * All operations return plain JSON objects.
 * -------------------------------------------------------------------------- */

function pageAction(op, params) {
  const p = params && typeof params === 'object' ? params : {}
  const doc = document
  const INTERACTIVE = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
    '[contenteditable=""]', '[contenteditable="true"]', '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="switch"]', '[role="tab"]', '[role="menuitem"]', '[role="option"]',
    '[role="textbox"]', '[role="combobox"]', '[role="searchbox"]',
  ].join(',')

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  }

  function clampInt(value, min, max, fallback) {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(n)))
  }

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(value))
    return String(value).replace(/["\\]/g, '\\$&')
  }

  function implicitRole(el) {
    if (!el || !el.tagName) return ''
    const tag = el.tagName.toLowerCase()
    const type = String(el.getAttribute('type') || '').toLowerCase()
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : ''
    if (tag === 'button') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return 'combobox'
    if (tag === 'summary') return 'button'
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    if (el.isContentEditable) return 'textbox'
    return ''
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false
    try {
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
      if (Number(style.opacity) === 0) return false
      const rect = el.getBoundingClientRect()
      return rect.width >= 1 && rect.height >= 1
    } catch {
      return false
    }
  }

  function containsComposed(parent, child) {
    let node = child
    while (node) {
      if (node === parent) return true
      node = node.parentNode || node.host || null
    }
    return false
  }

  function labelOf(el) {
    if (!el) return ''
    const aria = clean(el.getAttribute('aria-label'))
    const text = clean(el.innerText || el.textContent || '').slice(0, 180)
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    const type = String(el.getAttribute('type') || '').toLowerCase()
    const value = tag === 'input' && ['button', 'submit', 'reset'].includes(type) ? clean(el.value) : ''
    const placeholder = clean(el.getAttribute('placeholder'))
    const title = clean(el.getAttribute('title'))
    const alt = clean(el.getAttribute('alt'))
    const name = clean(el.getAttribute('name'))
    return (aria || text || value || placeholder || title || alt || name || '').slice(0, 180)
  }

  function describe(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    const type = String(el.getAttribute('type') || '').toLowerCase()
    const out = {
      tag,
      role: clean(el.getAttribute('role')) || implicitRole(el),
      text: labelOf(el),
    }
    if (type) out.type = type
    if (el.id) out.id = String(el.id).slice(0, 100)
    const name = el.getAttribute('name')
    if (name) out.name = String(name).slice(0, 100)
    const placeholder = el.getAttribute('placeholder')
    if (placeholder) out.placeholder = clean(placeholder).slice(0, 120)
    const title = el.getAttribute('title')
    if (title) out.title = clean(title).slice(0, 120)
    if (tag === 'a' && el.href) out.href = String(el.href).slice(0, 300)
    if (el.disabled) out.disabled = true
    if (el.required) out.required = true
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (tag === 'input' && ['checkbox', 'radio'].includes(type)) {
        out.checked = Boolean(el.checked)
      } else if (type !== 'password') {
        const value = String(el.value == null ? '' : el.value)
        if (value) out.value = value.slice(0, 120)
        if (value.length > 120) out.valueTruncated = true
      }
    }
    return out
  }

  function queryDeep(root, selector) {
    if (!root || !root.querySelector) return null
    let direct = null
    try {
      direct = root.querySelector(selector)
    } catch {
      return null
    }
    if (direct) return direct
    let all = []
    try {
      all = Array.from(root.querySelectorAll('*'))
    } catch {
      return null
    }
    for (const el of all) {
      if (el.shadowRoot) {
        const hit = queryDeep(el.shadowRoot, selector)
        if (hit) return hit
      }
    }
    return null
  }

  function collectDeep(root) {
    const out = []
    const seen = new Set()
    function scan(rt) {
      if (!rt || !rt.querySelectorAll) return
      let nodes = []
      try {
        nodes = Array.from(rt.querySelectorAll(INTERACTIVE))
      } catch {
        nodes = []
      }
      for (const el of nodes) {
        if (!seen.has(el)) {
          seen.add(el)
          out.push(el)
        }
      }
      let all = []
      try {
        all = Array.from(rt.querySelectorAll('*'))
      } catch {
        all = []
      }
      for (const el of all) {
        if (el.shadowRoot) scan(el.shadowRoot)
      }
    }
    if (root && root.nodeType === 1 && root.matches && root.matches(INTERACTIVE) && !seen.has(root)) {
      seen.add(root)
      out.push(root)
    }
    scan(root)
    return out
  }

  function invalidSelector(selector) {
    try {
      document.createDocumentFragment().querySelector(selector)
      return false
    } catch {
      return true
    }
  }

  function findByCriteria() {
    if (p.ref) {
      const el = queryDeep(doc, `[data-dsh-ref="${cssEscape(clean(p.ref))}"]`)
      return el || null
    }
    if (p.selector) {
      if (invalidSelector(p.selector)) return { __invalid: '选择器语法无效' }
      return queryDeep(doc, p.selector) || null
    }
    const needle = clean(p.text || p.label)
    if (!needle) return null
    const lower = needle.toLowerCase()
    let partial = null
    for (const el of collectDeep(doc.body || doc.documentElement)) {
      if (!isVisible(el)) continue
      const raw = labelOf(el)
      const label = raw.toLowerCase()
      const isExact = p.exact ? label === lower : (label === lower || raw === needle)
      if (isExact) return el
      if (!p.exact && !partial && label.includes(lower)) partial = el
    }
    return partial
  }

  function scrollAndMeasure(el) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } catch {
      try {
        el.scrollIntoView()
      } catch { /* ignore */ }
    }
    const rect = el.getBoundingClientRect()
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    const inViewport = center.x >= 0 && center.y >= 0 && center.x < window.innerWidth && center.y < window.innerHeight
    let hitTest = false
    if (inViewport && isVisible(el)) {
      try {
        let hit = doc.elementFromPoint(center.x, center.y)
        // document.elementFromPoint returns the outermost shadow host for a
        // composed tree. Walk into open shadow roots so real pointer clicks
        // also work for shadow-DOM buttons.
        let guard = 0
        while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function' && guard++ < 12) {
          const inner = hit.shadowRoot.elementFromPoint(center.x, center.y)
          if (!inner || inner === hit) break
          hit = inner
        }
        hitTest = Boolean(hit && containsComposed(el, hit))
      } catch { /* ignore */ }
    }
    return {
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      center: { x: Math.round(center.x * 100) / 100, y: Math.round(center.y * 100) / 100 },
      inViewport,
      hitTest,
    }
  }

  function submitFrom(el) {
    const form = el.form || (el.closest ? el.closest('form') : null)
    const down = new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true,
    })
    const notPrevented = el.dispatchEvent(down)
    el.dispatchEvent(new KeyboardEvent('keyup', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true,
    }))
    if (!notPrevented || !form) return { submitted: false }
    try {
      if (typeof form.requestSubmit === 'function') form.requestSubmit()
      else form.submit()
      return { submitted: true }
    } catch (error) {
      try {
        form.submit()
        return { submitted: true }
      } catch (error2) {
        return { submitted: false, submitError: String((error2 && error2.message) || error2) }
      }
    }
  }

  if (op === 'snapshot') {
    const maxElements = clampInt(p.maxElements, 1, 300, 100)
    const textLimit = clampInt(p.textLimit, 0, 12000, 3000)
    const rootSelector = typeof p.rootSelector === 'string' ? p.rootSelector.trim() : ''
    const includeText = p.includeText !== false
    const includeHidden = p.includeHidden === true
    const hiddenTextLimit = clampInt(p.hiddenTextLimit, 0, 20000, 4000)
    let scope = doc.body || doc.documentElement
    if (rootSelector) {
      scope = invalidSelector(rootSelector) ? null : queryDeep(doc, rootSelector)
    }
    if (!scope) {
      return {
        url: location.href, title: doc.title, top: window === window.top, readyState: doc.readyState,
        scopeFound: false, elements: [], totalMatches: 0, elementsTruncated: false,
        viewport: { width: window.innerWidth, height: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY, scrollHeight: doc.documentElement.scrollHeight },
        text: '', textTruncated: false, totalTextChars: 0,
        hiddenText: '', hiddenTextTruncated: false, totalHiddenTextChars: 0, includeHidden, hiddenTextLimit,
      }
    }
    const candidates = collectDeep(scope)
    const tag = Math.random().toString(36).slice(2, 6) || 'f'
    const elements = []
    let visibleMatches = 0
    let serial = 0
    for (const el of candidates) {
      if (!isVisible(el)) continue
      visibleMatches++
      if (elements.length >= maxElements) continue
      const ref = `${tag}e${++serial}`
      try {
        el.setAttribute('data-dsh-ref', ref)
      } catch { /* ignore */ }
      const item = describe(el)
      item.ref = ref
      elements.push(item)
    }
    let text = ''
    let totalTextChars = 0
    if (includeText && textLimit > 0) {
      const raw = doc.body ? String(doc.body.innerText || doc.body.textContent || '') : ''
      const normalized = raw.split(/\n+/).map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n')
      totalTextChars = normalized.length
      text = normalized.slice(0, textLimit)
    }
    let hiddenText = ''
    let hiddenTextTruncated = false
    let totalHiddenTextChars = 0
    if (includeHidden && hiddenTextLimit > 0) {
      // innerText only covers rendered light-DOM text. For includeHidden, walk
      // the DOM (and open shadow roots) to collect collapsed/hidden text plus
      // text that innerText skips inside shadow trees. Script/style/template
      // contents are ignored, and duplicate lines are collapsed.
      const collected = []
      const seen = new Set()
      const addText = (value) => {
        const parts = String(value == null ? '' : value).split(/\n+/)
        for (const part of parts) {
          const line = part.replace(/[ \t]+/g, ' ').trim()
          if (!line || seen.has(line)) continue
          seen.add(line)
          collected.push(line)
        }
      }
      const walkHidden = (node, inShadow, hiddenAncestor) => {
        if (!node) return
        if (node.nodeType === 3) {
          if (inShadow || hiddenAncestor) addText(node.nodeValue)
          return
        }
        if (node.nodeType !== 1 && node.nodeType !== 11) return
        if (node.nodeType === 11) {
          for (const child of Array.from(node.childNodes || [])) walkHidden(child, inShadow, hiddenAncestor)
          return
        }
        const tag = String(node.tagName || '').toUpperCase()
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(tag)) return
        if (tag === 'SUMMARY' && !hiddenAncestor && node.parentElement
          && String(node.parentElement.tagName || '').toUpperCase() === 'DETAILS'
          && isVisible(node.parentElement)) return
        let visible = isVisible(node)
        if (!visible && tag === 'OPTION' && node.parentElement) visible = isVisible(node.parentElement)
        let hiddenByClosedDetails = false
        try {
          const closed = node.closest ? node.closest('details:not([open])') : null
          if (closed) {
            const summary = Array.from(closed.children || []).find((child) => String(child.tagName || '').toUpperCase() === 'SUMMARY')
            if (!(summary && (summary === node || summary.contains(node)))) hiddenByClosedDetails = true
          }
        } catch { /* ignore */ }
        const hidden = hiddenAncestor || !visible || hiddenByClosedDetails
        if (hidden || inShadow) {
          for (const attr of ['aria-label', 'title', 'alt', 'placeholder']) {
            const attrValue = clean(node.getAttribute(attr))
            if (attrValue) addText(attrValue)
          }
        }
        if (node.shadowRoot) {
          for (const child of Array.from(node.shadowRoot.childNodes || [])) walkHidden(child, true, hidden)
        }
        const isClosedDetails = tag === 'DETAILS' && !node.open
        const summaryChild = isClosedDetails
          ? Array.from(node.children || []).find((child) => String(child.tagName || '').toUpperCase() === 'SUMMARY')
          : null
        for (const child of Array.from(node.childNodes || [])) {
          let childHidden = hidden
          if (isClosedDetails) {
            const inSummary = Boolean(summaryChild && (child === summaryChild || summaryChild.contains(child)))
            childHidden = inSummary ? hiddenAncestor : true
          }
          walkHidden(child, inShadow, childHidden)
        }
      }
      walkHidden(scope, false, false)
      const joined = collected.join('\n')
      totalHiddenTextChars = joined.length
      hiddenText = joined.slice(0, hiddenTextLimit)
      hiddenTextTruncated = totalHiddenTextChars > hiddenText.length
    }
    return {
      url: location.href,
      title: doc.title,
      top: window === window.top,
      readyState: doc.readyState,
      scopeFound: true,
      elements,
      totalMatches: visibleMatches,
      elementsTruncated: visibleMatches > elements.length,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        scrollHeight: doc.documentElement.scrollHeight,
      },
      text,
      textTruncated: totalTextChars > text.length,
      totalTextChars,
      hiddenText,
      hiddenTextTruncated,
      totalHiddenTextChars,
      includeHidden,
      hiddenTextLimit,
    }
  }

  if (op === 'find') {
    if (p.selector) {
      if (invalidSelector(p.selector)) return { found: false, invalidSelector: true }
      return { found: Boolean(queryDeep(doc, p.selector)) }
    }
    if (p.text) {
      const hay = clean(`${doc.title || ''}\n${doc.body ? (doc.body.innerText || doc.body.textContent || '') : ''}`).toLowerCase()
      return { found: hay.includes(clean(p.text).toLowerCase()) }
    }
    return { found: false }
  }

  if (op === 'hasText') {
    const needle = clean(p.text).toLowerCase()
    const hay = clean(`${doc.title || ''}\n${doc.body ? (doc.body.innerText || doc.body.textContent || '') : ''}`).toLowerCase()
    return { found: needle.length > 0 && hay.includes(needle) }
  }

  const el = findByCriteria()
  if (el && el.__invalid) return { found: false, invalidSelector: true, reason: el.__invalid }
  if (!el) return { found: false }

  if (op === 'locate') {
    const visible = isVisible(el)
    const measured = scrollAndMeasure(el)
    return {
      found: visible,
      reason: visible ? undefined : 'hidden',
      frameTop: window === window.top,
      url: location.href,
      target: describe(el),
      disabled: Boolean(el.disabled),
      ...measured,
    }
  }

  if (op === 'rect') {
    if (!isVisible(el)) return { found: false, reason: 'hidden' }
    scrollAndMeasure(el)
    const box = el.getBoundingClientRect()
    return {
      found: true,
      top: window === window.top,
      x: box.left + window.scrollX,
      y: box.top + window.scrollY,
      width: box.width,
      height: box.height,
      target: describe(el),
    }
  }

  if (op === 'clickDom') {
    const target = describe(el)
    if (el.disabled) return { found: true, clicked: false, reason: 'disabled', target }
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    const type = String(el.getAttribute('type') || '').toLowerCase()
    if (tag === 'input' && type === 'file') return { found: true, clicked: false, reason: 'file-input', target }
    scrollAndMeasure(el)
    try {
      el.focus({ preventScroll: true })
    } catch { /* ignore */ }
    try {
      if (typeof el.click === 'function') el.click()
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window }))
      return { found: true, clicked: true, target, frameTop: window === window.top }
    } catch (error) {
      return { found: true, clicked: false, reason: String((error && error.message) || error), target }
    }
  }

  if (op === 'clickEvents') {
    const target = describe(el)
    const measured = scrollAndMeasure(el)
    const b = p.button || 'left'
    const buttonNumber = b === 'right' ? 2 : b === 'middle' ? 1 : 0
    const buttons = b === 'left' ? 1 : b === 'right' ? 2 : 4
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: buttonNumber,
      buttons,
      clientX: measured.center.x,
      clientY: measured.center.y,
      detail: clampInt(p.clickCount, 1, 2, 1),
    }
    const sequence = b === 'right'
      ? ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'contextmenu']
      : ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
    try {
      for (const type of sequence) {
        const event = type.startsWith('pointer')
          ? new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true })
          : new MouseEvent(type, base)
        el.dispatchEvent(event)
      }
      return { found: true, clicked: true, target, frameTop: window === window.top }
    } catch (error) {
      return { found: true, clicked: false, reason: String((error && error.message) || error), target }
    }
  }

  if (op === 'type') {
    const target = describe(el)
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    const type = String(el.getAttribute('type') || '').toLowerCase()
    const value = String(p.value == null ? '' : p.value)
    if (el.disabled) return { found: true, typed: false, reason: 'disabled', target }
    if (el.readOnly) return { found: true, typed: false, reason: 'readonly', target }
    if (tag === 'select') {
      const options = Array.from(el.options || [])
      const exact = options.find((o) => o.value === value)
      const byText = options.find((o) => clean(o.textContent) === clean(value))
      const partial = options.find((o) => clean(o.textContent).toLowerCase().includes(clean(value).toLowerCase()))
      const option = exact || byText || partial
      if (!option) {
        return {
          found: true, typed: false, reason: 'option-not-found', target,
          options: options.slice(0, 30).map((o) => ({ value: o.value, text: clean(o.textContent).slice(0, 80) })),
        }
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      if (setter) setter.call(el, option.value)
      else el.value = option.value
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      const submitted = p.submit ? submitFrom(el) : { submitted: false }
      return { found: true, typed: true, submitted: submitted.submitted, target, valuePreview: String(el.value).slice(0, 120), length: String(el.value).length }
    }
    if (tag === 'input' || tag === 'textarea') {
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      try {
        el.focus({ preventScroll: true })
        if (setter) setter.call(el, value)
        else el.value = value
        let inputEvent
        try {
          inputEvent = new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value })
        } catch {
          inputEvent = new Event('input', { bubbles: true, composed: true })
        }
        el.dispatchEvent(inputEvent)
        el.dispatchEvent(new Event('change', { bubbles: true }))
        const submitted = p.submit ? submitFrom(el) : { submitted: false }
        const out = {
          found: true, typed: true, submitted: submitted.submitted, target,
          length: String(el.value).length,
          validationMessage: el.validationMessage || '',
        }
        if (type !== 'password') out.valuePreview = String(el.value).slice(0, 120)
        if (submitted.submitError) out.submitError = submitted.submitError
        return out
      } catch (error) {
        return { found: true, typed: false, reason: String((error && error.message) || error), target }
      }
    }
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') {
      try {
        el.focus({ preventScroll: true })
        const selection = window.getSelection()
        const range = doc.createRange()
        range.selectNodeContents(el)
        selection.removeAllRanges()
        selection.addRange(range)
        let inserted = false
        try {
          inserted = doc.execCommand('insertText', false, value)
        } catch { inserted = false }
        if (!inserted) el.textContent = value
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }))
        const submitted = p.submit ? submitFrom(el) : { submitted: false }
        return { found: true, typed: true, submitted: submitted.submitted, target, length: clean(el.innerText || el.textContent).length, valuePreview: clean(el.innerText || el.textContent).slice(0, 120) }
      } catch (error) {
        return { found: true, typed: false, reason: String((error && error.message) || error), target }
      }
    }
    return { found: true, typed: false, reason: 'not-editable', target }
  }

  return { found: false, reason: `unknown page operation: ${op}` }
}

/* ----------------------------------------------------------------------------
 * Frame injection
 * -------------------------------------------------------------------------- */

async function runInFrames(tabId, op, params, frameId) {
  const targetSpec = Number.isInteger(frameId) ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true }
  let results
  try {
    results = await chrome.scripting.executeScript({
      target: targetSpec,
      func: pageAction,
      args: [op, params || {}],
    })
  } catch (error) {
    if (!Number.isInteger(frameId)) {
      try {
        results = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageAction,
          args: [op, params || {}],
        })
      } catch (error2) {
        throw new Error(`无法访问当前页面（请确认是普通 HTTP(S) 网页且已加载完成）：${errorMessage(error2)}`)
      }
    } else {
      throw new Error(`无法访问页面框架：${errorMessage(error)}`)
    }
  }
  // Prefer the top frame when several frames contain a matching element.
  return [...results].sort((a, b) => (a.frameId === 0 ? 0 : 1) - (b.frameId === 0 ? 0 : 1))
}

async function firstFound(tabId, op, params, frameId, requireFound = true) {
  const results = await runInFrames(tabId, op, params, frameId)
  for (const entry of results) {
    const value = entry.result
    if (value && value.found) return { ...value, frameId: entry.frameId }
  }
  if (requireFound) return { found: false, frameId: null }
  return { found: false, frameId: null }
}

/* ----------------------------------------------------------------------------
 * Debugger (CDP) helpers
 * -------------------------------------------------------------------------- */

async function withDebugger(tabId, fn) {
  const target = { tabId }
  try {
    await chrome.debugger.attach(target, '1.3')
  } catch (error) {
    const message = errorMessage(error)
    if (/another debugger/i.test(message) || !/already attached/i.test(message)) {
      throw new Error(`无法启用 Edge 调试接口（真实点击/页面脚本需要它）：${message}。如果 Edge 开发者工具正打开在该标签页，请先关闭。`)
    }
  }
  try {
    return await fn((method, params) => chrome.debugger.sendCommand(target, method, params))
  } finally {
    try {
      await chrome.debugger.detach(target)
    } catch { /* tab may have closed */ }
  }
}

async function pointerClick(tabId, center, button = 'left', clickCount = 1) {
  const btn = ['left', 'right', 'middle'].includes(button) ? button : 'left'
  const count = clampInt(clickCount, 1, 2, 1)
  await withDebugger(tabId, async (send) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y, button: 'none' })
    for (let i = 1; i <= count; i++) {
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: center.x, y: center.y, button: btn, clickCount: i, buttons: btn === 'left' ? 1 : btn === 'right' ? 2 : 4,
      })
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: center.x, y: center.y, button: btn, clickCount: i, buttons: 0,
      })
    }
  })
}

const KEY_TABLE = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9, text: '\t' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

function keyDescriptor(key) {
  if (KEY_TABLE[key]) return KEY_TABLE[key]
  if (typeof key !== 'string' || [...key].length !== 1) return null
  const ch = key
  const upper = ch.toUpperCase()
  const codePoint = upper.codePointAt(0)
  let code = ''
  if (/[a-z]/i.test(ch)) code = `Key${upper}`
  else if (/[0-9]/.test(ch)) code = `Digit${ch}`
  else if (ch === ' ') return KEY_TABLE.Space
  else code = ''
  return { key: ch, code, vk: codePoint, text: ch }
}

/* ----------------------------------------------------------------------------
 * RPC operations
 * -------------------------------------------------------------------------- */

async function handleTabs(p) {
  const action = p.action || 'list'
  if (action === 'list') {
    const all = await chrome.tabs.query({})
    const web = all.filter((t) => isHttpUrl(t.url))
    web.sort((a, b) => {
      if (Boolean(b.active) !== Boolean(a.active)) return b.active ? 1 : -1
      if (a.windowId !== b.windowId) return a.windowId - b.windowId
      return (a.index || 0) - (b.index || 0)
    })
    const limit = clampInt(p.limit, 1, 100, 30)
    return { action, tabs: web.slice(0, limit).map(tabSummary), total: web.length, activeTabId: web.find((t) => t.active)?.id ?? null }
  }
  if (action === 'active') {
    const tab = await activeEdgeTab()
    return { action, tab: tabSummary(tab) }
  }
  if (action === 'open') {
    const url = String(p.url || '').trim()
    if (!isHttpUrl(url)) throw new Error('url 必须是完整的 http:// 或 https:// 地址')
    const created = await chrome.tabs.create({ url, active: p.active !== false })
    const tab = await waitForTabComplete(created.id)
    return { action, tab: tabSummary(tab), loaded: tab.status === 'complete' }
  }
  if (action === 'navigate') {
    const tab = await resolveTab(p.tabId)
    const url = String(p.url || '').trim()
    if (!isHttpUrl(url)) throw new Error('url 必须是完整的 http:// 或 https:// 地址')
    await chrome.tabs.update(tab.id, { url })
    const after = await waitForTabComplete(tab.id)
    return { action, tab: tabSummary(after), loaded: after.status === 'complete' }
  }
  if (action === 'activate') {
    const tab = await resolveTab(p.tabId)
    await chrome.tabs.update(tab.id, { active: true })
    const after = await chrome.tabs.get(tab.id)
    return { action, tab: tabSummary(after) }
  }
  if (action === 'reload') {
    const tab = await assertWebTab(await resolveTab(p.tabId))
    await chrome.tabs.reload(tab.id)
    await sleep(180)
    const after = await waitForTabComplete(tab.id)
    return { action, tab: tabSummary(after), loaded: after.status === 'complete' }
  }
  if (action === 'back' || action === 'forward') {
    const tab = await assertWebTab(await resolveTab(p.tabId))
    try {
      if (action === 'back') await chrome.tabs.goBack(tab.id)
      else await chrome.tabs.goForward(tab.id)
    } catch (error) {
      throw new Error(action === 'back' ? `无法后退：${errorMessage(error)}` : `无法前进：${errorMessage(error)}`)
    }
    await sleep(180)
    const after = await waitForTabComplete(tab.id)
    return { action, tab: tabSummary(after), loaded: after.status === 'complete' }
  }
  if (action === 'close') {
    const tab = await resolveTab(p.tabId)
    const summary = tabSummary(tab)
    await chrome.tabs.remove(tab.id)
    return { action, closed: true, tab: summary }
  }
  throw new Error(`不支持的 tabs action：${action}`)
}

async function handleSnapshot(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const params = {
    maxElements: clampInt(p.maxElements, 1, 300, 100),
    textLimit: clampInt(p.textLimit, 0, 12000, 3000),
    includeText: p.includeText !== false,
    includeHidden: p.includeHidden === true,
    hiddenTextLimit: clampInt(p.hiddenTextLimit, 0, 20000, 4000),
    rootSelector: typeof p.rootSelector === 'string' ? p.rootSelector : '',
  }
  const results = await runInFrames(tab.id, 'snapshot', params)
  const frames = []
  for (const entry of results) {
    if (!entry || !entry.result) continue
    frames.push({ frameId: entry.frameId, ...entry.result })
  }
  frames.sort((a, b) => (a.frameId === 0 ? 0 : 1) - (b.frameId === 0 ? 0 : 1))
  const after = await chrome.tabs.get(tab.id)
  return { tab: tabSummary(after), frames }
}

function criteriaOf(p) {
  const criteria = {}
  if (p.ref) criteria.ref = String(p.ref)
  if (p.selector) criteria.selector = String(p.selector)
  if (p.text) criteria.text = String(p.text)
  if (p.label) criteria.label = String(p.label)
  if (p.exact) criteria.exact = true
  return criteria
}

async function handleClick(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const criteria = criteriaOf(p)
  if (!criteria.ref && !criteria.selector && !criteria.text) {
    throw new Error('必须提供 ref、selector 或 text 之一来指定点击目标')
  }
  const mode = p.mode || 'auto'
  const button = p.button || 'left'
  const clickCount = clampInt(p.clickCount, 1, 2, 1)
  const frameId = Number.isInteger(p.frameId) ? p.frameId : undefined
  const located = await firstFound(tab.id, 'locate', criteria, frameId)
  if (!located.found) throw new Error('未找到可见的目标元素；请先调用 edge_snapshot 查看当前页面的 ref/selector/文字')

  let method = ''
  let fallbackReason = ''
  let clickedResult = null

  if (mode === 'dom') {
    const res = await firstFound(tab.id, 'clickDom', criteria, frameId ?? located.frameId)
    if (!res.found) throw new Error('目标元素已不存在或不可见，请重新 snapshot')
    if (!res.clicked) throw new Error(`DOM 点击未执行：${res.reason || '未知原因'}`)
    clickedResult = res
    method = 'dom'
  } else if (mode === 'events') {
    const res = await firstFound(tab.id, 'clickEvents', { ...criteria, button, clickCount }, frameId ?? located.frameId)
    if (!res.found) throw new Error('目标元素已不存在或不可见，请重新 snapshot')
    if (!res.clicked) throw new Error(`事件点击未执行：${res.reason || '未知原因'}`)
    clickedResult = res
    method = 'events'
  } else if (mode === 'pointer' || mode === 'auto') {
    const canUsePointer = located.frameTop && located.hitTest && located.inViewport && located.center && (frameId === undefined || located.frameId === 0)
    if (canUsePointer) {
      try {
        await pointerClick(tab.id, located.center, button, clickCount)
        clickedResult = located
        method = 'pointer'
      } catch (error) {
        if (mode === 'pointer') throw error
        fallbackReason = `真实点击不可用：${errorMessage(error)}`
      }
    } else if (mode === 'pointer') {
      throw new Error(located.frameTop ? '目标被遮挡或不在视口内，无法使用真实鼠标点击；可改用 mode=dom 或 mode=auto' : '目标位于 iframe 内，pointer 模式只支持主框架；请改用 mode=dom 或 mode=auto')
    } else {
      fallbackReason = located.frameTop ? '目标被遮挡或不在视口内' : '目标位于 iframe 内'
    }
    if (!method) {
      if (button !== 'left') {
        const res = await firstFound(tab.id, 'clickEvents', { ...criteria, button, clickCount }, frameId ?? located.frameId)
        if (!res.found) throw new Error('目标元素已不存在或不可见，请重新 snapshot')
        if (!res.clicked) throw new Error(`事件点击未执行：${res.reason || '未知原因'}`)
        clickedResult = res
        method = 'events'
      }
    }
    if (!method) {
      const res = await firstFound(tab.id, 'clickDom', criteria, frameId ?? located.frameId)
      if (!res.found) throw new Error('目标元素已不存在或不可见，请重新 snapshot')
      if (!res.clicked) {
        const ev = await firstFound(tab.id, 'clickEvents', { ...criteria, button, clickCount }, frameId ?? located.frameId)
        if (!ev.found || !ev.clicked) throw new Error(`点击失败：${res.reason || ev.reason || '未知原因'}`)
        clickedResult = ev
        method = 'events'
      } else {
        clickedResult = res
        method = 'dom'
      }
    }
  } else {
    throw new Error(`不支持的 mode：${mode}（可用 auto、pointer、dom、events）`)
  }

  await sleep(clampInt(p.waitMs, 0, 3000, 150))
  const after = await chrome.tabs.get(tab.id)
  return {
    clicked: true,
    method,
    fallbackReason: fallbackReason || undefined,
    frameId: clickedResult?.frameId ?? located.frameId,
    target: located.target,
    disabled: located.disabled || false,
    tab: tabSummary(after),
  }
}

async function handleType(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const criteria = criteriaOf(p)
  if (!criteria.ref && !criteria.selector && !criteria.label) {
    throw new Error('必须提供 ref、selector 或 label 之一来指定输入目标')
  }
  if (typeof p.value !== 'string') throw new Error('value 必须是字符串；清空时传空字符串')
  const frameId = Number.isInteger(p.frameId) ? p.frameId : undefined
  const result = await firstFound(tab.id, 'type', {
    ...criteria,
    value: p.value,
    submit: Boolean(p.submit),
  }, frameId)
  if (!result.found) throw new Error('未找到可见的输入目标；请先调用 edge_snapshot')
  if (!result.typed) {
    let detail = result.reason || '无法输入'
    if (Array.isArray(result.options)) detail += `；可用选项：${result.options.map((o) => `${o.text}=${o.value}`).join(' | ')}`
    throw new Error(`输入没有执行：${detail}`)
  }
  await sleep(clampInt(p.waitMs, 0, 3000, 120))
  const after = await chrome.tabs.get(tab.id)
  return { typed: true, submitted: Boolean(result.submitted), frameId: result.frameId, target: result.target, valuePreview: result.valuePreview, length: result.length, validationMessage: result.validationMessage, submitError: result.submitError, tab: tabSummary(after) }
}

async function handleKey(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const desc = keyDescriptor(String(p.key || ''))
  if (!desc) throw new Error('不支持的 key。可用 Enter/Tab/Escape/Backspace/Delete/方向键/PageUp/PageDown/Home/End/Space，或单个字符')
  const mods = Array.isArray(p.modifiers) ? p.modifiers : []
  let modifiersBit = 0
  if (mods.includes('alt')) modifiersBit |= 1
  if (mods.includes('ctrl')) modifiersBit |= 2
  if (mods.includes('meta')) modifiersBit |= 4
  if (mods.includes('shift')) modifiersBit |= 8
  const printable = desc.text && !(modifiersBit & 7)
  const down = {
    type: printable ? 'keyDown' : 'rawKeyDown',
    key: desc.key,
    code: desc.code,
    windowsVirtualKeyCode: desc.vk,
    nativeVirtualKeyCode: desc.vk,
    modifiers: modifiersBit,
  }
  if (printable) {
    down.text = desc.text
    down.unmodifiedText = desc.text
  }
  const up = {
    type: 'keyUp',
    key: desc.key,
    code: desc.code,
    windowsVirtualKeyCode: desc.vk,
    nativeVirtualKeyCode: desc.vk,
    modifiers: modifiersBit,
  }
  await withDebugger(tab.id, async (send) => {
    await send('Input.dispatchKeyEvent', down)
    await send('Input.dispatchKeyEvent', up)
  })
  await sleep(100)
  const after = await chrome.tabs.get(tab.id)
  return { sent: true, key: desc.key, modifiers: mods, tab: tabSummary(after) }
}

async function handleEval(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const expression = String(p.expression || '')
  if (!expression.trim()) throw new Error('expression 不能为空')
  if (expression.length > MAX_EVAL_CHARS) throw new Error(`expression 过长（上限 ${MAX_EVAL_CHARS} 字符）`)
  const result = await withDebugger(tab.id, async (send) => {
    let response
    try {
      response = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        includeCommandLineAPI: false,
      })
    } catch (error) {
      throw new Error(`页面脚本执行失败：${errorMessage(error)}`)
    }
    if (response.exceptionDetails) {
      const ex = response.exceptionDetails
      const detail = ex.exception?.description || ex.text || '页面脚本抛出异常'
      throw new Error(`页面脚本异常：${detail}`)
    }
    const remote = response.result || {}
    if (remote.type === 'undefined') return { type: 'undefined', value: null, description: 'undefined' }
    return { type: remote.type, value: Object.prototype.hasOwnProperty.call(remote, 'value') ? remote.value : null, description: remote.description || null }
  })
  const after = await chrome.tabs.get(tab.id)
  return { evaluated: true, result, tab: tabSummary(after) }
}

async function handleScreenshot(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  const format = p.format === 'jpeg' ? 'jpeg' : 'png'
  const quality = clampInt(p.quality, 1, 100, 85)
  const fullPage = p.fullPage === true
  const selector = typeof p.selector === 'string' ? p.selector.trim() : ''
  if (p.waitMs) await sleep(clampInt(p.waitMs, 0, 3000, 0))
  const result = await withDebugger(tab.id, async (send) => {
    try {
      await send('Page.enable')
    } catch { /* Page.captureScreenshot still works without explicit enable on most builds */ }
    let clip = null
    let scale = 1
    let target = null
    let usedFullPage = false
    if (selector) {
      const rect = await firstFound(tab.id, 'rect', { selector })
      if (!rect.found) throw new Error(`未找到可截图的可见元素：${selector}`)
      if (!rect.top) throw new Error('selector 截图目前只支持主框架元素；iframe 内容可先按整页截图')
      clip = {
        x: Math.max(0, rect.x),
        y: Math.max(0, rect.y),
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
        scale: 1,
      }
      target = rect.target
    } else if (fullPage) {
      let metrics = null
      try {
        metrics = await send('Page.getLayoutMetrics')
      } catch { /* ignore */ }
      const size = metrics && (metrics.cssContentSize || metrics.contentSize)
      if (size && size.width > 0 && size.height > 0) {
        clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
        usedFullPage = true
      }
    }
    let data = ''
    if (clip) {
      const maxPixels = 12000000
      scale = Math.min(1, Math.sqrt(maxPixels / Math.max(1, clip.width * clip.height)))
      for (let attempt = 0; attempt < 3; attempt++) {
        const params = {
          format,
          fromSurface: true,
          captureBeyondViewport: true,
          clip: { ...clip, scale },
        }
        if (format === 'jpeg') params.quality = quality
        const shot = await send('Page.captureScreenshot', params)
        data = String((shot && shot.data) || '')
        if (data && data.length <= 5500000) break
        data = ''
        if (attempt < 2) scale *= 0.65
      }
      if (!data) throw new Error('截图过大，无法通过本机桥接返回；请用 selector 缩小范围或改用 format=jpeg')
    } else {
      const params = { format, fromSurface: true }
      if (format === 'jpeg') params.quality = quality
      const shot = await send('Page.captureScreenshot', params)
      data = String((shot && shot.data) || '')
      if (!data) throw new Error('截图结果为空')
    }
    return {
      data,
      format,
      fullPage: usedFullPage,
      selector: selector || null,
      target,
      scaled: scale < 0.999,
      scale: Math.round(scale * 1000) / 1000,
    }
  })
  const after = await chrome.tabs.get(tab.id)
  return { ...result, tab: tabSummary(after) }
}

async function handleWait(p) {
  const tab = await assertWebTab(await resolveTab(p.tabId))
  if (!p.selector && !p.text && !p.urlContains && !p.load) {
    throw new Error('至少提供一个等待条件：selector、text、urlContains 或 load=true')
  }
  const timeoutMs = clampInt(p.timeoutMs, 100, 15000, 5000)
  const intervalMs = clampInt(p.intervalMs, 100, 1000, 200)
  const started = Date.now()
  const deadline = started + timeoutMs
  const frameId = Number.isInteger(p.frameId) ? p.frameId : undefined
  let lastMissing = []
  let lastTab = tab
  while (true) {
    try {
      lastTab = await chrome.tabs.get(tab.id)
    } catch (error) {
      throw new Error(`等待期间标签页已关闭：${errorMessage(error)}`)
    }
    const missing = []
    if (p.load && lastTab.status !== 'complete') missing.push('load')
    if (p.urlContains && !(lastTab.url || '').includes(String(p.urlContains))) missing.push('urlContains')
    if (p.selector) {
      try {
        const res = await firstFound(tab.id, 'find', { selector: String(p.selector) }, frameId)
        if (!res.found) missing.push('selector')
      } catch {
        missing.push('selector')
      }
    }
    if (p.text) {
      try {
        const res = await firstFound(tab.id, 'hasText', { text: String(p.text) }, frameId)
        if (!res.found) missing.push('text')
      } catch {
        missing.push('text')
      }
    }
    if (!missing.length) {
      return { matched: true, timedOut: false, waitedMs: Date.now() - started, tab: tabSummary(lastTab) }
    }
    lastMissing = missing
    if (Date.now() >= deadline) {
      return { matched: false, timedOut: true, waitedMs: Date.now() - started, missing: lastMissing, tab: tabSummary(lastTab) }
    }
    await sleep(intervalMs)
  }
}

function cookieUrlFor(cookie, fallbackUrl) {
  const host = String(cookie.domain || '').replace(/^\./, '')
  const path = String(cookie.path || '/')
  const secure = Boolean(cookie.secure)
  let scheme = 'https'
  if (!secure && typeof fallbackUrl === 'string' && fallbackUrl.startsWith('http://')) scheme = 'http'
  return `${scheme}://${host}${path.startsWith('/') ? path : `/${path}`}`
}

async function handleCookie(p) {
  const action = p.action || 'snapshot'
  if (action === 'snapshot') {
    const url = String(p.url || '')
    if (!isHttpUrl(url)) throw new Error('cookie.snapshot 需要 http(s) url')
    const cookies = await chrome.cookies.getAll({ url })
    return { cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      session: c.session,
      expirationDate: c.expirationDate,
      hostOnly: c.hostOnly,
      storeId: c.storeId,
      partitionKey: c.partitionKey,
    })) }
  }
  if (action === 'restore') {
    const url = String(p.url || '')
    if (!isHttpUrl(url)) throw new Error('cookie.restore 需要 http(s) url')
    const cookies = Array.isArray(p.cookies) ? p.cookies : []
    let set = 0
    const failed = []
    for (const c of cookies) {
      if (!c || !c.name) continue
      const details = {
        url: cookieUrlFor(c, url),
        name: String(c.name),
        value: String(c.value == null ? '' : c.value),
        path: String(c.path || '/'),
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
      }
      if (!c.hostOnly && c.domain) details.domain = c.domain
      if (c.sameSite) details.sameSite = c.sameSite
      if (!c.session && Number.isFinite(c.expirationDate)) details.expirationDate = c.expirationDate
      if (c.partitionKey) details.partitionKey = c.partitionKey
      try {
        const written = await chrome.cookies.set(details)
        if (written) set++
        else failed.push({ name: c.name, domain: c.domain, path: c.path, reason: 'cookies.set returned null' })
      } catch (error) {
        failed.push({ name: c.name, domain: c.domain, path: c.path, reason: errorMessage(error) })
      }
    }
    return { set, failed, total: cookies.length }
  }
  if (action === 'clear') {
    const url = String(p.url || '')
    if (!isHttpUrl(url)) throw new Error('cookie.clear 需要 http(s) url')
    const cookies = await chrome.cookies.getAll({ url })
    let removed = 0
    const failed = []
    for (const c of cookies) {
      try {
        const details = { url: cookieUrlFor(c, url), name: c.name, storeId: c.storeId }
        await chrome.cookies.remove(details)
        removed++
      } catch (error) {
        failed.push({ name: c.name, domain: c.domain, reason: errorMessage(error) })
      }
    }
    return { removed, failed, total: cookies.length }
  }
  throw new Error(`不支持的 cookie action：${action}`)
}

async function dispatchRequest(method, params) {
  switch (method) {
    case 'tabs': return handleTabs(params || {})
    case 'snapshot': return handleSnapshot(params || {})
    case 'click': return handleClick(params || {})
    case 'type': return handleType(params || {})
    case 'key': return handleKey(params || {})
    case 'eval': return handleEval(params || {})
    case 'screenshot': return handleScreenshot(params || {})
    case 'wait': return handleWait(params || {})
    case 'cookie': return handleCookie(params || {})
    default: throw new Error(`未知的桥接方法：${method}`)
  }
}

/* ----------------------------------------------------------------------------
 * WebSocket client to the local DSH plugin
 * -------------------------------------------------------------------------- */

function sendJson(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(JSON.stringify(message))
    return true
  } catch {
    return false
  }
}

async function connectNow() {
  if (connecting) return
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
  connecting = true
  try {
    const stored = await chrome.storage.local.get(['endpoint'])
    currentEndpoint = typeof stored.endpoint === 'string' && stored.endpoint.trim() ? stored.endpoint.trim() : DEFAULT_ENDPOINT
    const ws = new WebSocket(currentEndpoint)
    socket = ws
    ws.onopen = () => {
      if (socket !== ws) return
      connected = true
      lastError = ''
      try {
        ws.send(JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL_VERSION,
          name: 'dsh-edge-browser-enhancer',
          version: BRIDGE_VERSION,
          extensionId: chrome.runtime.id,
          browser: 'edge',
        }))
      } catch { /* ignore */ }
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      heartbeatTimer = setInterval(() => {
        if (socket && socket.readyState === WebSocket.OPEN) sendJson({ type: 'heartbeat', ts: Date.now() })
      }, 20000)
    }
    ws.onmessage = (event) => {
      if (socket !== ws) return
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() })) } catch { /* ignore */ }
        return
      }
      if (msg.type !== 'request' || !msg.id) return
      Promise.resolve()
        .then(() => dispatchRequest(msg.method, msg.params))
        .then((result) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }))
        })
        .catch((error) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: false, error: { code: 'BRIDGE_ERROR', message: errorMessage(error) } }))
          }
        })
    }
    ws.onerror = () => {
      if (socket === ws) lastError = `连接 ${currentEndpoint} 失败；请确认 DSH 的 Edge 浏览器增强插件已安装并启用`
    }
    ws.onclose = () => {
      if (socket === ws) {
        socket = null
        connected = false
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = null
        }
        if (!lastError) lastError = '与 DSH 的连接已断开'
        scheduleReconnect()
      }
    }
  } catch (error) {
    lastError = errorMessage(error)
    scheduleReconnect()
  } finally {
    connecting = false
  }
}

function scheduleReconnect(delay = 1200) {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connectNow()
  }, delay)
}

async function reconnectNow() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  if (socket) {
    try { socket.close() } catch { /* ignore */ }
    socket = null
  }
  connected = false
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  await connectNow()
}

async function setup() {
  try {
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 })
  } catch { /* alarms may be unavailable in rare builds */ }
  await connectNow()
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void connectNow()
})
chrome.runtime.onInstalled.addListener(() => { void setup() })
chrome.runtime.onStartup.addListener(() => { void setup() })
chrome.tabs.onActivated.addListener(() => { void connectNow() })
chrome.windows.onFocusChanged.addListener(() => { void connectNow() })

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false
  if (message.type === 'getStatus') {
    Promise.resolve()
      .then(async () => {
        let activeTab = null
        try { activeTab = tabSummary(await activeEdgeTab()) } catch { /* ignore */ }
        sendResponse({
          ok: true,
          connected,
          endpoint: currentEndpoint,
          lastError,
          version: BRIDGE_VERSION,
          extensionId: chrome.runtime.id,
          activeTab,
        })
      })
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }))
    return true
  }
  if (message.type === 'reconnect') {
    Promise.resolve()
      .then(async () => {
        await reconnectNow()
        await sleep(400)
        sendResponse({ ok: true, connected, endpoint: currentEndpoint, lastError, version: BRIDGE_VERSION, extensionId: chrome.runtime.id })
      })
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }))
    return true
  }
  if (message.type === 'setEndpoint') {
    Promise.resolve()
      .then(async () => {
        const endpoint = String(message.endpoint || '').trim()
        if (!/^ws:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/ws$/.test(endpoint)) {
          throw new Error('地址必须是 ws://127.0.0.1:端口/ws（或 localhost）')
        }
        await chrome.storage.local.set({ endpoint })
        currentEndpoint = endpoint
        await reconnectNow()
        await sleep(400)
        sendResponse({ ok: true, connected, endpoint: currentEndpoint, lastError, version: BRIDGE_VERSION, extensionId: chrome.runtime.id })
      })
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }))
    return true
  }
  return false
})

void setup()
