/* #1040 (Boss TG 11209): a VS Code KULSO PROGRAMOZO beallitasa, a "plusz" gombtol a kartyaig.
 *
 * Kulon fajl (fork-barat, mint a backup.js). Egy ablak, lepesrol lepesre: van-e VS Code a gepen (ha nincs, a
 * tulajdonos kattintasara telepiti), Claude Code kiegeszito, kod-hid, vegrehajto, vegul a programozo kartyaja.
 * Minden allapot MERT: a "nem latok oda" kulon valasz, nem "nincs".
 *
 * Az app.js-bol hasznalt globalisok: t, escapeHtml, escapeAttr, showToast, openModal, closeModal, switchPage,
 * openCodeBridgeModal, loadAgents. Minden szoveg a t()-n megy at, kulcs-elotag: `vsc.`.
 */
(function () {
  'use strict'

  var S = { vs: null, health: null, error: false, intro: false, busy: false, timer: null, create: null }

  function h(s) { return escapeHtml(String(s == null ? '' : s)) }
  function a(s) { return escapeAttr(String(s == null ? '' : s)) }

  async function getJson(url) {
    var res = await fetch(url)
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }
  async function post(url, body) {
    var res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }

  /** The four steps and what is measured about each. Pure, so the tests run it. The executor program is no step of
   *  its own (#1043): every programmer gets its own, installed with it. */
  function steps(vs, health) {
    // A connected executor works with VS Code on ITS machine, which may not be this one: then nothing is missing here.
    var remote = !!(health && health.workerOnline) && (vs.host === 'linux' || vs.host === 'mac')
    var vsc = remote ? 'yes' : vs.vscode
    var ext = remote ? 'yes' : vs.extension
    var sessions = Number(health && health.sessions) || 0
    return [
      { id: 'vscode', state: vsc, done: vsc === 'yes' },
      { id: 'extension', state: ext, done: ext === 'yes' },
      { id: 'bridge', done: !!(health && health.enabled) },
      { id: 'project', done: sessions > 0, count: sessions },
    ]
  }

  function link(url, key) {
    return '<a href="' + a(url) + '" target="_blank" rel="noopener noreferrer" class="btn-secondary btn-compact">' + h(t(key)) + ' &#8599;</a>'
  }
  function btn(act, key, primary) {
    return '<button type="button" class="' + (primary ? 'btn-primary' : 'btn-secondary') + ' btn-compact" data-vsc="' + act + '"' + (S.busy ? ' disabled' : '') + '>' + h(t(key)) + '</button>'
  }
  function p(key, params) { return '<p>' + h(t(key, params)) + '</p>' }

  /** What the install run says right now (or how the last one ended). */
  /** These sentences point at the installer's own message under them. With no output there is nothing to point at. */
  var QUOTES_OUTPUT = ['vsc.fail.other', 'vsc.fail.vscode_failed', 'vsc.fail.extension_failed', 'winst.fail.other', 'winst.fail.winget', 'winst.fail.other_bridge']
  function failureNote(key, detail) {
    var shown = !detail && QUOTES_OUTPUT.indexOf(key) >= 0 ? 'vsc.fail.silent' : key
    return '<p class="vsc-err" role="alert">' + h(t(shown)) + '</p>' + (detail ? '<pre class="vsc-log">' + h(detail) + '</pre>' : '')
  }

  function installNote(vs) {
    var i = vs.install || {}
    if (i.running) return '<p class="vsc-run" role="status">' + h(t(i.step === 'extension' ? 'vsc.run.extension' : 'vsc.run.vscode')) + '</p>'
    if (i.ok === false) {
      return failureNote('vsc.fail.' + (i.failure || 'other'), i.detail)
    }
    return ''
  }

  /** What an install job (executor, PersistentWindows) is doing or how it ended. */
  function jobNote(job, what) {
    if (!job) return ''
    if (job.running) return '<p class="vsc-run" role="status">' + h(t('winst.running')) + '</p>'
    if (job.ok === true) return '<p class="vsc-run" role="status">' + h(t('winst.' + what + '.done')) + '</p>'
    if (job.ok === false) {
      return failureNote('winst.fail.' + (job.failure || 'other'), job.detail)
    }
    return ''
  }

  function stepBody(step, vs) {
    var running = !!(vs.install && vs.install.running)
    if (step.id === 'vscode') {
      if (step.state === 'unknown') return p('vsc.vscode.unknown') + link(vs.downloadUrl, 'vsc.vscode.download') + ' ' + btn('refresh', 'vsc.recheck')
      if (vs.canInstall) return p('vsc.vscode.ask') + (running ? '' : btn('install', 'vsc.vscode.install_yes', true) + ' ') + link(vs.downloadUrl, 'vsc.vscode.download') + installNote(vs)
      return p('vsc.vscode.manual') + link(vs.downloadUrl, 'vsc.vscode.download') + ' ' + btn('refresh', 'vsc.recheck')
    }
    if (step.id === 'extension') {
      if (vs.vscode !== 'yes' && step.state !== 'unknown') return p('vsc.extension.after_vscode')
      return p('vsc.extension.todo') + (vs.canInstall && !running ? btn('install', 'vsc.extension.install', true) + ' ' : '') + link(vs.extensionUrl, 'vsc.extension.page') + ' ' + btn('refresh', 'vsc.recheck') + (vs.vscode === 'yes' ? installNote(vs) : '')
    }
    if (step.id === 'bridge') return p('vsc.bridge.todo') + btn('enable', 'vsc.bridge.enable', true)
    return p('vsc.project.todo') + btn('create', 'vsc.create.title', true)
  }

  /* ---- #1042: create a new programmer: pick the folder, give a name, the card appears ---- */
  function nameFromFolder(path) {
    var parts = String(path || '').split(/[\\/]+/).filter(Boolean)
    var last = parts.length ? parts[parts.length - 1] : ''
    return /^[A-Za-z]:$/.test(last) ? '' : last.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  }

  function createHtml() {
    var c = S.create
    var rows = (c.entries || []).map(function (e) {
      return '<button type="button" class="cb-browse-item" data-vsc="into" data-path="' + a(e.path) + '"><span class="cb-browse-name">' + h(e.name) + '</span></button>'
    }).join('')
    return '<p>' + h(t('vsc.create.intro')) + '</p>'
      + '<p><strong>' + h(t('vsc.create.step_folder')) + '</strong></p>'
      + '<div class="vsc-path">' + (c.path ? btn('up', 'vsc.create.up') : '') + ' <code>' + h(c.path || t('cb.browse.drives')) + '</code></div>'
      + (c.note ? '<p class="vsc-run" role="status">' + h(c.note) + '</p>' : '')
      + (rows ? '<div class="vsc-folders">' + rows + '</div>' : '')
      + (c.path ? '<div class="vsc-row"><input type="text" class="input" id="vscNewFolder" autocomplete="off" placeholder="' + a(t('vsc.create.new_folder_ph')) + '">' + btn('mkdir', 'vsc.create.new_folder') + '</div>' : '')
      + '<p><strong>' + h(t('vsc.create.step_name')) + '</strong></p>'
      + '<input type="text" class="input" id="vscName" autocomplete="off" placeholder="' + a(t('vsc.create.name_ph')) + '" value="' + a(c.name) + '">'
      + '<div id="vscHelper">' + helperHtml(c) + '</div>'
      + (c.error ? '<p class="vsc-err" role="alert">' + h(c.error) + '</p>' : '')
      + '<div class="vsc-actions">' + btn('make', 'vsc.create.make', true) + ' ' + btn('back', 'vsc.create.back') + '</div>'
      + (c.path ? '<p>' + h(t('vsc.create.chosen', { path: c.path })) + '</p>' : '')
  }

  /* #1043: the folder chooser needs an executor to look at the Windows drives. On a new install there is none yet, so
   * the programmer being made gets its own right here: first its name, then one click. */
  function helperHtml(c) {
    if (!c.needHelper) return ''
    var vs = S.vs || {}
    var out = '<div class="vsc-pick"><p>' + h(t('vsc.create.helper_why')) + '</p>'
    if (!c.name) return out + '<p><strong>' + h(t('vsc.create.helper_name_first')) + '</strong></p></div>'
    if (vs.canInstall) {
      var job = c.job || {}
      return out + (job.running ? '' : btn('helper', 'winst.executor.btn', true)) + jobNote(job.ok === true ? null : job, 'executor')
        + (job.ok === true ? '<p class="vsc-run" role="status">' + h(t('vsc.create.helper_waiting')) + '</p>' : '') + '</div>'
    }
    var cmd = window.MarvinCbInstallCommand ? window.MarvinCbInstallCommand((S.health && S.health.installHint) || {}, programmerName(c.name)) : ''
    return out + '<p>' + h(t('vsc.create.helper_manual')) + '</p>'
      + '<div class="vsc-row"><button type="button" class="btn-secondary btn-compact" data-cb-dl="ps1">marvin-code-worker.ps1</button> '
      + '<button type="button" class="btn-secondary btn-compact" data-cb-dl="cmd">marvin-code-worker.cmd</button></div>'
      + '<code class="cb-own-cmd">' + h(cmd) + '</code>' + btn('retry', 'vsc.recheck') + '</div>'
  }

  /** The helper box depends on the name, so it follows the typing. Only that box is redrawn: redrawing the whole
   *  form would take the cursor out of the name field. */
  function nameTyped(value) {
    S.create.name = value
    S.create.nameTyped = true
    var box = document.getElementById('vscHelper')
    if (box) box.innerHTML = helperHtml(S.create)
  }

  /** The name as the server will keep it. */
  function programmerName(raw) {
    return String(raw || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  }

  /** Install this programmer's executor, then look at the drives again until it answers. */
  async function installHelper(c) {
    var name = programmerName(c.name)
    try {
      var r = await send('/api/code/executor/install', { project: name })
      c.job = r.install
      draw()
      while (S.create === c && isOpen() && c.job.running) {
        await new Promise(function (ok) { setTimeout(ok, 3000) })
        c.job = (await getJson('/api/code/executor/install?project=' + encodeURIComponent(name))).install
        draw()
      }
      for (var i = 0; i < 20 && S.create === c && isOpen() && c.needHelper && c.job.ok === true; i++) {
        await new Promise(function (ok) { setTimeout(ok, 5000) })
        if (S.create === c) await browse(c.path)
      }
    } catch (e) { c.error = e.message; draw() }
  }

  var browseRun = 0
  async function browse(path) {
    var c = S.create
    if (!c) return
    var run = ++browseRun
    c.path = path; c.entries = []; c.parent = ''; c.error = ''; c.note = t('cb.browse.waiting')
    if (!c.nameTyped) c.name = nameFromFolder(path)
    draw()
    var fail = function (note) { if (run === browseRun && S.create === c) { c.note = note; draw() } }
    try {
      var started = await post('/api/code/browse', { path: path })
      for (var i = 0; i < 40; i++) {
        var r = await getJson('/api/code/browse/' + encodeURIComponent(started.id))
        if (run !== browseRun || S.create !== c || !isOpen()) return
        if (r.status === 'pending') { await new Promise(function (ok) { setTimeout(ok, 1200) }); continue }
        if (r.status === 'no_worker') { c.needHelper = true; return fail(t('vsc.create.no_helper')) }
        if (r.status === 'expired') return fail(t('cb.browse.expired'))
        if (r.status === 'error') return fail(t('cb.browse.error', { msg: r.error || '' }))
        c.needHelper = false
        c.entries = r.entries || []; c.parent = r.parent || ''
        c.note = c.entries.length ? '' : t('vsc.create.no_subfolder')
        return draw()
      }
      fail(t('cb.browse.expired'))
    } catch (e) { fail(t('cb.browse.failed', { msg: e.message })) }
  }

  /** The server's own sentence for a refusal (errorKey -> this language), never a guessed one. */
  async function send(url, body) {
    var res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    var data = await res.json().catch(function () { return {} })
    if (!res.ok) throw new Error(data.errorKey ? t(data.errorKey, data.errorParams || {}) : (data.error || 'HTTP ' + res.status))
    return data
  }

  async function createAct(what, el) {
    var c = S.create
    if (what === 'back') { S.create = null; return draw() }
    if (what === 'helper') return installHelper(c)
    if (what === 'retry') return browse(c.path)
    if (what === 'into') return browse(el.getAttribute('data-path'))
    if (what === 'up') return browse(c.parent || '')
    c.error = ''
    try {
      if (what === 'mkdir') {
        var made = await send('/api/code/browse/new-folder', { parent: c.path, name: (document.getElementById('vscNewFolder') || {}).value || '' })
        await browse(made.path)
        return
      }
      if (!c.path) { c.error = t('vsc.create.need_folder'); return draw() }
      var row = await send('/api/code/projects', { project: c.name, workspacePath: c.path, newProgrammer: true })
      S.create = null
      close()
      switchPage('agents')
      if (typeof loadCodeBridgeCards === 'function') await loadCodeBridgeCards()
      if (typeof loadAgents === 'function') await loadAgents()
      showToast(t('vsc.create.done', { project: row.project }), 'success')
    } catch (e) { c.error = e.message; draw() }
  }

  function startCreate() {
    S.intro = false
    S.create = { path: '', parent: '', entries: [], name: '', nameTyped: false, note: '', error: '', needHelper: false, job: null }
    // Whether Marveen can install here decides what the missing-executor box offers.
    Promise.resolve(S.vs ? null : refresh()).then(function () { if (S.create) draw() })
    browse('')
  }

  function html() {
    if (S.create) return createHtml()
    if (S.intro) {
      return '<p class="vsc-lead">' + h(t('vsc.offer.question')) + '</p>' + p('vsc.what') + p('vsc.why') + p('vsc.cost')
        + '<div class="vsc-actions">' + btn('yes', 'vsc.offer.yes', true) + ' ' + btn('later', 'vsc.offer.later') + '</div>' + p('vsc.offer.later_where')
    }
    if (S.error) return '<p class="vsc-err" role="alert">' + h(t('vsc.load_failed')) + '</p>' + btn('refresh', 'vsc.recheck')
    if (!S.vs) return p('vsc.checking')
    var list = steps(S.vs, S.health)
    // One thing to do at a time: only the first unfinished step is open, the rest say they come after it.
    var open = list.filter(function (s) { return !s.done })[0]
    var rows = list.map(function (s, i) {
      var isOpen = open && s.id === open.id
      var mark = s.done ? '&#10003;' : (i + 1) + '.'
      var body = isOpen ? stepBody(s, S.vs) : ''
      if (s.id === 'extension' && s.done) body = p('vsc.extension.signin')
      if (s.id === 'project' && s.done) body = p('vsc.project.done', { n: s.count }) + btn('projects', 'vsc.project.open')
      return '<li class="vsc-step' + (s.done ? ' is-done' : '') + (isOpen ? ' is-open' : '') + '"><span class="vsc-mark" aria-hidden="true">' + mark + '</span><div><strong>' + h(t('vsc.' + s.id + '.title')) + '</strong>'
        + ' <span class="vsc-state">' + h(t(s.done ? 'vsc.state.done' : (isOpen ? 'vsc.state.now' : 'vsc.state.later'))) + '</span>' + body + '</div></li>'
    }).join('')
    // #1042: once the machine is ready (VS Code, extension, bridge, helper), creating is the main thing -- on top.
    var ready = list.slice(0, 3).every(function (s) { return s.done })
    var top = ready ? '<div class="vsc-pick"><strong>' + h(t('vsc.create.title')) + '</strong><p>' + h(t('vsc.create.lead', { n: list[3].count })) + '</p>' + btn('create', 'vsc.create.title', true) + '</div>' : ''
    return p('vsc.what') + top + '<ol class="vsc-steps">' + rows + '</ol>'
  }

  function overlay() { return document.getElementById('vscOverlay') }
  function isOpen() { var o = overlay(); return !!o && o.classList.contains('active') }
  function draw() {
    var box = document.getElementById('vscBody')
    if (!box) return
    var next = html()
    if (box._html !== next) { box._html = next; box.innerHTML = next }
  }

  async function refresh() {
    try {
      var both = await Promise.all([getJson('/api/code/vscode'), getJson('/api/code/health')])
      S.vs = both[0]; S.health = both[1]; S.error = false
    } catch (e) { S.error = true }
    if (isOpen() && !S.create) draw()
  }

  /** While the window is open it follows by itself what the owner does outside (VS Code, the executor, the install). */
  function poll() {
    clearTimeout(S.timer)
    if (!isOpen()) return
    var busy = S.vs && S.vs.install && S.vs.install.running
    // The create form is not redrawn by the poll: it would take the cursor out of the field being typed in.
    S.timer = setTimeout(function () { (S.intro || S.create ? Promise.resolve() : refresh()).then(poll) }, busy ? 3000 : 6000)
  }

  function close() {
    clearTimeout(S.timer)
    var o = overlay()
    if (o) closeModal(o)
    if (typeof loadAgents === 'function') loadAgents()
  }

  function open(opts) {
    var o = overlay()
    if (!o) return
    S.intro = !!(opts && opts.intro)
    S.create = null
    S.busy = false
    openModal(o)
    draw()
    refresh().then(poll)
  }

  /** The bridge window, scrolled to the card the step is about. */
  function showInBridge(cardId) {
    close()
    switchPage('agents')
    openCodeBridgeModal('', 'team')
    setTimeout(function () {
      var target = document.getElementById(cardId)
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 600)
  }

  async function act(what, el) {
    if (what === 'create') return startCreate()
    if (S.create) return createAct(what, el)
    if (what === 'refresh') return refresh()
    if (what === 'projects') return showInBridge('cbProjectsCard')
    if (what === 'yes' || what === 'later') {
      try { await post('/api/code/vscode/offer', { answer: what }) } catch (e) { showToast(t('vsc.save_failed'), 'error') }
      if (what === 'later') return close()
      S.intro = false
      draw()
      return refresh()
    }
    S.busy = true; draw()
    try {
      if (what === 'install') await post('/api/code/vscode/install')
      if (what === 'enable') await post('/api/code/config', { CODE_BRIDGE_ENABLED: '1' })
    } catch (e) {
      showToast(t(what === 'install' ? 'vsc.fail.did_not_start' : 'vsc.save_failed'), 'error')
    }
    S.busy = false
    await refresh()
    poll()
  }

  /* #1041 / #1043: the one-click executor install in one programmer's card. */
  var boxTimers = {}
  async function executorBox(box, project, online) {
    var r
    try { r = await getJson('/api/code/executor/install?project=' + encodeURIComponent(project)) } catch (e) { box.hidden = true; return }
    // The window may show another programmer by now.
    if (window._cbModalProject !== project) return
    box.hidden = !r.canInstall || (online && !r.install.running)
    if (box.hidden) return
    var next = (r.install.running ? '' : '<button type="button" class="btn-primary btn-compact" data-exec-install>' + h(t('winst.executor.btn')) + '</button>')
      + jobNote(r.install, 'executor')
    if (box._html !== project + next) { box._html = project + next; box.innerHTML = next }
    var go = box.querySelector('[data-exec-install]')
    if (go) go.onclick = async function () {
      try { await post('/api/code/executor/install', { project: project }) } catch (e) { showToast(t('winst.fail.did_not_start'), 'error') }
      executorBox(box, project, online)
    }
    clearTimeout(boxTimers.own)
    if (r.install.running) boxTimers.own = setTimeout(function () { executorBox(box, project, online) }, 3000)
  }

  /** A new install is asked once, after the first-run screens: "do you want the VS Code programmer too?" */
  async function offer() {
    try {
      var vs = await getJson('/api/code/vscode')
      if (vs.offer) open({ intro: true })
    } catch (e) { /* the plus button still offers it */ }
  }

  var o = typeof document !== 'undefined' ? overlay() : null
  if (o) {
    o.addEventListener('click', function (e) {
      if (e.target === o || e.target.closest('#vscClose')) return close()
      var b = e.target.closest('[data-vsc]')
      if (b) act(b.getAttribute('data-vsc'), b)
    })
    o.addEventListener('input', function (e) {
      if (S.create && e.target.id === 'vscName') nameTyped(e.target.value)
    })
    document.getElementById('cbNewProgrammerBtn')?.addEventListener('click', function () {
      var bw = document.getElementById('cbOverlay')
      if (bw) closeModal(bw)
      open()
      startCreate()
    })
    document.getElementById('wizardVsCodeBtn')?.addEventListener('click', function () {
      var w = document.getElementById('agentWizardOverlay')
      if (w) closeModal(w)
      open()
    })
  }

  window.MarvinVsCode = { open: open, offer: offer, jobNote: jobNote, _failureNote: failureNote, executorBox: executorBox, _steps: steps, _nameFromFolder: nameFromFolder }
})()
