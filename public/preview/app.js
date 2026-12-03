/* AEP0.2 training: preview. Plain script, no build step. All URLs are relative. */
(function () {
  'use strict';

  var PLAYER_KINDS = { anim: 1, still: 1 };
  var HELD_BACK = 'One line of the script is held back from this preview.';
  var LOAD_SLOW_MS = 25000;
  var main = document.getElementById('main');
  var TOUCH = matchMedia('(pointer: coarse)').matches;
  var LITE = matchMedia('(max-width: 899px)').matches || matchMedia('(pointer: coarse)').matches;

  var DATA = null, MAN = { clips: {} };
  var CLIPS = [], BYID = Object.create(null);
  var cur = null;      // { clip, chapter, info, view, step, note }
  var shell = null;    // the clip view's persistent elements (kept while moving between clips)
  var player = null;   // { iframe, hash, clipId, loaded, waiting, pending, ready, timer }
  var vid = null;      // { video, hls, failed, clipId }
  var failed3d = Object.create(null), noWebGL = null, hlsPromise = null;

  // ---------- helpers ----------
  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (attrs[k] == null || attrs[k] === false) continue;
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'cls') e.className = attrs[k];
      else e.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c != null) e.append(c); });
    return e;
  }
  function num(v, d) { var n = Number(v); return v != null && v !== '' && isFinite(n) ? n : d; }
  function hasOwn(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }

  // his script html: keep it, but no scripts or handlers, and links open in a new tab
  function cleanHTML(html, keepCues) {
    var t = document.createElement('template');
    t.innerHTML = String(html || '');
    if (!keepCues) dropCues(t.content);
    t.content.querySelectorAll('script,style,iframe,object,embed,link,meta,form,base,frame,frameset').forEach(function (n) { n.remove(); });
    t.content.querySelectorAll('*').forEach(function (e) {
      Array.prototype.slice.call(e.attributes).forEach(function (a) {
        var n = a.name.toLowerCase();
        if (n.indexOf('on') === 0 || n === 'id' || n === 'style') e.removeAttribute(a.name);
        else if ((n === 'href' || n === 'src' || n === 'xlink:href' || n === 'action' || n === 'formaction') && /^\s*(javascript|vbscript|data:text)/i.test(a.value)) e.removeAttribute(a.name);
      });
      if (e.tagName === 'A') { e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener noreferrer'); }
    });
    return t.content;
  }
  // cues ([show tray]) are for him, not the viewer: removed, with any wrapper or paragraph they leave empty and the space they leave
  function dropCues(root) {
    root.querySelectorAll('.cue').forEach(function (c) {
      var prev = c.previousSibling, next = c.nextSibling, par = c.parentNode;
      c.remove();
      if (next && next.nodeType === 3 && (!prev || prev.nodeType !== 3 || /\s$/.test(prev.nodeValue))) next.nodeValue = next.nodeValue.replace(/^\s+/, '');
      else if (prev && prev.nodeType === 3 && (!next || next.nodeType !== 3)) prev.nodeValue = prev.nodeValue.replace(/\s+$/, '');
      while (par && par !== root && par.nodeType === 1 && !par.textContent.trim() && !par.querySelector('img,a,br ~ *')) { var up = par.parentNode; par.remove(); par = up; }
    });
    root.querySelectorAll('p,em,i,b,strong,span').forEach(function (e) { if (!e.textContent.trim() && !e.querySelector('img,a')) e.remove(); });
    var f = root.querySelector('p'); if (f && f.firstChild && f.firstChild.nodeType === 3) f.firstChild.nodeValue = f.firstChild.nodeValue.replace(/^\s+/, '');
  }
  function plainText(p) {
    var s = p && (p.text != null ? p.text : '');
    return String(s || '');
  }

  function webglOK() {
    if (noWebGL !== null) return !noWebGL;
    try {
      var c = document.createElement('canvas');
      var g = window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl'));
      noWebGL = !g;
      if (g) { var ext = g.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
    } catch (e) { noWebGL = true; }
    return !noWebGL;
  }

  // ---------- data ----------
  function playerHash(clip, p) {
    var l = p && p.left;
    if (!l || !PLAYER_KINDS[l.kind] || p.private === true) return null;
    var h = typeof l.hash === 'string' ? l.hash.replace(/^#/, '').trim() : '';
    return h || null;
  }
  function imageSrc(p) {
    var l = p && p.left;
    return l && l.kind === 'image' && typeof l.src === 'string' && l.src ? l.src : null;
  }
  function webURL(p) {
    var l = p && p.left;
    return l && l.kind === 'web' && typeof l.url === 'string' && /^https?:\/\//i.test(l.url) ? l.url : null;
  }

  function infoFor(clip) {
    var pages = (clip.pages || []).filter(function (p) { return p && typeof p === 'object'; });
    var n3d = pages.filter(function (p) { return !!playerHash(clip, p); }).length, has3d = n3d > 0;
    var m = hasOwn(MAN.clips, clip.id) ? MAN.clips[clip.id] : null;
    var video = m && m.video && typeof m.video.src === 'string' && m.video.src ? m.video : null;
    var rev = num(m && m.partsRevision, 1);
    var filmed = num(video && video.filmedAtPartsRevision, 1);
    var videoCurrent = !!video && filmed >= rev;
    return {
      pages: pages, has3d: has3d, stepwise: has3d && n3d * 2 < pages.length, video: video, videoCurrent: videoCurrent,
      stale: !!video && !videoCurrent, demo: !!(m && m.demonstration === true)
    };
  }
  function can3d(info, clip) { return info.has3d && !failed3d[clip.id] && noWebGL !== true; }
  function viewsFor(info, clip) {
    var v = [];
    if (info.video) v.push('video');
    if (can3d(info, clip)) v.push('3d');
    else if (info.stale) v.push('text');
    return v;
  }
  function defaultView(info, clip) {
    if (info.videoCurrent) return 'video';
    if (can3d(info, clip)) return '3d';
    return 'text';
  }
  // clips whose pages are mostly words (fewer than half have a 3D picture) are called "Step by step", not "Interactive 3D"
  function kind3d(info) { return info.stepwise ? 'Step by step' : 'Interactive 3D'; }
  function statusText(info) {
    if (info.videoCurrent) return 'Video';
    if (info.has3d) return kind3d(info) + (info.stale ? ': updated since the video was filmed' : ': video coming');
    return info.stale ? 'Updated since the video was filmed' : 'Video coming';
  }

  function indexData() {
    CLIPS = []; BYID = Object.create(null);
    (DATA.chapters || []).forEach(function (ch) {
      (ch.clips || []).forEach(function (c) {
        if (!c || c.id == null) return;
        c.id = String(c.id);
        var info = infoFor(c);
        if (!info.pages.length) return; // nothing that may be shown yet
        var rec = { clip: c, chapter: ch, info: info, i: CLIPS.length };
        CLIPS.push(rec); BYID[c.id] = rec;
      });
    });
  }

  function getJSON(url, optional) {
    return fetch(url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) { if (optional) return null; throw new Error(url + ' ' + r.status); }
      return r.json();
    }).catch(function (e) { if (optional) return null; throw e; });
  }

  // ---------- routing ----------
  function parseRoute() {
    var h = location.hash.replace(/^#\/?/, '');
    var q = '', qi = h.indexOf('?');
    if (qi >= 0) { q = h.slice(qi + 1); h = h.slice(0, qi); }
    var sp = new URLSearchParams(q), ss = new URLSearchParams(location.search);
    var id = decodeURIComponent(h || '');
    return { id: id, view: sp.get('view') || ss.get('view') || '', step: parseInt(sp.get('step') || '', 10) || 0 };
  }
  function writeRoute() {
    if (!cur) return;
    var q = [];
    if (cur.view !== defaultView(cur.info, cur.clip)) q.push('view=' + (cur.view === '3d' ? '3d' : cur.view));
    if (cur.view === '3d' && cur.step > 0) q.push('step=' + (cur.step + 1));
    var h = '#/' + cur.clip.id + (q.length ? '?' + q.join('&') : '');
    if (location.hash !== h) history.replaceState(history.state, '', h);
  }

  function route() {
    var r = parseRoute();
    if (r.id && BYID[r.id]) return showClip(BYID[r.id], r);
    showHome();
  }

  // ---------- start screen ----------
  function showHome() {
    teardownMedia();
    cur = null; shell = null;
    allLink(false);
    document.title = 'AEP0.2 training: preview';
    main.textContent = '';
    var intro = el('div', { cls: 'intro' }, [
      el('h1', { text: 'AEP0.2 training: preview' }),
      el('p', { text: 'This is a preview of the revised training, shared while it is being reviewed.' })
    ]);
    main.append(intro);
    (DATA.chapters || []).forEach(function (ch) {
      var recs = CLIPS.filter(function (r) { return r.chapter === ch; });
      if (!recs.length) return;
      var hid = 'ch-' + String(ch.n).replace(/[^\w-]/g, '_');
      var ul = el('ul', { cls: 'clips' });
      recs.forEach(function (r) {
        ul.append(el('li', null, [el('a', { href: '#/' + r.clip.id }, [
          el('span', { cls: 'num', text: r.clip.id }),
          el('span', { cls: 'ttl', text: r.clip.title || '' }),
          el('span', { cls: 'st', text: statusText(r.info) })
        ])]));
      });
      main.append(el('section', { cls: 'chapter', 'aria-labelledby': hid }, [
        el('h2', { id: hid, text: (ch.n != null ? ch.n + ' ' : '') + (ch.title || '') }), ul
      ]));
    });
    var back = sessionStorageGet('aep-last');
    if (back) { var a = main.querySelector('a[href="#/' + CSS.escape(back) + '"]'); if (a) { a.scrollIntoView({ block: 'center' }); } }
  }
  function allLink(on) { var l = document.getElementById('all-clips'); if (l) l.hidden = !on; }
  function sessionStorageGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function sessionStorageSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} }

  // ---------- clip view ----------
  function buildShell() {
    main.textContent = '';
    var s = {};

    s.h1 = el('h1', { tabindex: '-1' });
    s.chap = el('p', { cls: 'chap' });
    s.toggle = el('div', { cls: 'toggle', role: 'group', 'aria-label': 'Choose the view' });
    s.label = el('p', { cls: 'label' });
    s.notes = el('div', { cls: 'notes', 'aria-live': 'polite' });
    s.stage = el('div', { cls: 'stage' });
    s.cover = el('div', { cls: 'cover', hidden: true, 'aria-live': 'polite' });
    s.stage.append(s.cover);
    s.hint = el('p', { cls: 'hint', text: TOUCH ? 'Drag to turn, pinch to zoom' : 'Drag to turn, scroll to zoom' });
    s.back = el('button', { type: 'button', cls: 'btn', text: 'Back' });
    s.next = el('button', { type: 'button', cls: 'btn primary', text: 'Next' });
    s.count = el('span', { cls: 'stepcount', 'aria-live': 'polite' });
    s.replay = el('button', { type: 'button', cls: 'btn replay', text: 'Replay' });
    s.stepbar = el('div', { cls: 'stepbar' }, [s.back, s.count, s.next, s.replay]);
    s.mediaCol = el('section', { cls: 'media-col', 'aria-label': 'Video or interactive 3D' }, [s.toggle, s.label, s.notes, s.stage, s.hint]);
    s.scriptH = el('h2', { cls: 'vh', id: 'script-h', text: 'Script' });
    s.script = el('div', { cls: 'script-body' });
    s.scriptCol = el('section', { cls: 'script', 'aria-labelledby': 'script-h' }, [s.scriptH, s.stepbar, s.script]);
    s.layout = el('div', { cls: 'layout' }, [s.mediaCol, s.scriptCol]);
    s.pager = el('nav', { cls: 'pager', 'aria-label': 'Previous and next clip' });
    main.append(el('div', { cls: 'clip-head' }, [s.h1, s.chap]), s.layout, s.pager);
    s.back.addEventListener('click', function () { goStep(-1); });
    s.next.addEventListener('click', function () { goStep(1); });
    s.replay.addEventListener('click', function () { if (player) post({ aep: 'replay' }); });
    s.toggle.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-view]'); if (!b || !cur) return;
      if (b.dataset.view === cur.view) return;
      cur.note = ''; setView(b.dataset.view); writeRoute();
    });
    return s;
  }

  function showClip(rec, r) {
    var same = cur && cur.clip === rec.clip;
    if (!shell || !main.contains(shell.layout)) shell = buildShell();
    var info = rec.info;
    var views = viewsFor(info, rec.clip);
    var view = views.indexOf(r.view === '3D' ? '3d' : r.view) >= 0 ? (r.view === '3D' ? '3d' : r.view) : defaultView(info, rec.clip);
    var step = Math.max(0, Math.min(info.pages.length - 1, (r.step || 1) - 1));
    if (same) {
      if (view !== cur.view) { cur.note = ''; setView(view, step); }
      else if (view === '3d' && step !== cur.step) showStep(step, true);
      writeRoute();
      return;
    }
    if (cur && cur.clip !== rec.clip && vid) teardownVideo();
    cur = { clip: rec.clip, chapter: rec.chapter, info: info, view: null, step: step, note: '', rec: rec };
    sessionStorageSet('aep-last', rec.clip.id);
    allLink(true);
    document.title = rec.clip.id + ' ' + (rec.clip.title || '') + ' | AEP0.2 training: preview';
    shell.h1.textContent = rec.clip.id + ' ' + (rec.clip.title || '');
    shell.chap.textContent = 'Chapter ' + (rec.chapter.n != null ? rec.chapter.n : '') + (rec.chapter.title ? ': ' + rec.chapter.title : '');
    renderPager(rec);
    setView(view, step);
    writeRoute();
    window.scrollTo(0, 0);
    try { shell.h1.focus({ preventScroll: true }); } catch (e) { shell.h1.focus(); }
  }

  function renderPager(rec) {
    var s = shell; s.pager.textContent = '';
    var prev = CLIPS[rec.i - 1], next = CLIPS[rec.i + 1];
    if (prev) s.pager.append(el('a', { cls: 'prev', href: '#/' + prev.clip.id }, [el('span', { cls: 'k', text: 'Previous clip' }), el('span', { cls: 'v', text: prev.clip.id + ' ' + (prev.clip.title || '') })]));
    if (next) s.pager.append(el('a', { cls: 'next', href: '#/' + next.clip.id }, [el('span', { cls: 'k', text: 'Next clip' }), el('span', { cls: 'v', text: next.clip.id + ' ' + (next.clip.title || '') })]));
  }

  function renderToggle() {
    var s = shell, info = cur.info, views = viewsFor(info, cur.clip);
    s.toggle.textContent = '';
    s.toggle.hidden = views.length < 2;
    if (views.length < 2) return;
    views.forEach(function (v) {
      var label = v === 'video' ? (info.videoCurrent ? 'Video' : 'Video (filmed before the update)') : v === '3d' ? kind3d(info) : 'Script';
      s.toggle.append(el('button', { type: 'button', 'data-view': v, 'aria-pressed': String(v === cur.view), text: label }));
    });
  }

  function renderNotes() {
    var s = shell, info = cur.info, v = cur.view, lines = [];
    var label;
    if (v === 'video') label = info.videoCurrent ? 'Video' : 'Video (filmed before the update)';
    else if (v === '3d') label = info.videoCurrent ? kind3d(info) : kind3d(info) + (info.stale ? ': updated since the video was filmed' : ': video coming');
    else label = info.stale ? 'Updated since the video was filmed' : 'Video coming';
    s.label.textContent = label;
    var pressed = s.toggle.hidden ? null : s.toggle.querySelector('[aria-pressed="true"]');
    s.label.hidden = !!pressed && pressed.textContent === label; // the toggle already says it
    if (cur.note) lines.push(cur.note);
    if (info.demo) lines.push('Demonstration only: no real part has changed. This shows what happens when a part is updated before its video is re-filmed.');
    s.notes.textContent = '';
    s.mediaCol.classList.toggle('has-notes', lines.length > 0);
    lines.forEach(function (t, i) { s.notes.append(el('p', { cls: i === 0 && cur.note ? 'note' : null, text: t })); });
  }

  function setView(view, step) {
    var s = shell;
    cur.view = view;
    if (step != null) cur.step = step;
    renderToggle();
    renderNotes();
    s.layout.classList.toggle('text-only', view === 'text');
    s.stage.classList.toggle('s3d', view === '3d');
    s.stage.classList.toggle('svid', view === 'video');
    s.stage.hidden = view === 'text';
    s.mediaCol.classList.toggle('no-media', view === 'text');
    s.hint.hidden = view !== '3d';
    s.stepbar.hidden = view !== '3d';
    if (view !== '3d') destroyPlayer();
    if (view !== 'video') teardownVideo();
    clearStageExtras();
    if (view === 'video') { renderAllPages(); mountVideo(); }
    else if (view === '3d') {
      if (!webglOK()) { return fallbackFrom3d('This browser cannot show the interactive 3D, so the script is shown as text.'); }
      showStep(cur.step, false);
    } else renderAllPages();
  }

  // ---------- script text ----------
  function pageNode(p, withLink) {
    if (p.private === true) return el('div', { cls: 'page held' }, [el('p', { text: HELD_BACK })]);
    var d = el('div', { cls: 'page' + (p.cueOnly === true ? ' cue-only' : '') });
    var img = imageSrc(p);
    if (img && cur.view !== '3d') d.append(el('img', { src: img, alt: '', loading: 'lazy' }));
    if (p.html) d.append(cleanHTML(p.html, p.cueOnly === true)); else d.append(el('p', { text: plainText(p) }));
    var u = withLink && webURL(p);
    if (u) d.append(el('p', { cls: 'weblink' }, ['Open the guide page: ', el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: u })]));
    return d;
  }
  function renderAllPages() {
    var s = shell; s.script.textContent = '';
    var lastURL = null; // the same guide link on page after page is shown once
    cur.info.pages.forEach(function (p) { var u = webURL(p); s.script.append(pageNode(p, !!u && u !== lastURL)); if (u) lastURL = u; });
  }

  // ---------- 3D steps ----------
  function effectiveLeft(i) {
    var pages = cur.info.pages, clip = cur.clip, whole = null;
    for (var j = i; j >= 0; j--) {
      var h = playerHash(clip, pages[j]);
      // a later page that only names the whole clip (no part of its own) keeps the current view instead of restarting it
      if (h && j > 0 && !/(^|&)(seg=|t=|check)/.test(h)) { whole = whole || h; continue; }
      if (h) return { type: 'player', hash: h, own: j === i };
      var im = imageSrc(pages[j]); if (im) return { type: 'image', src: im, own: j === i };
    }
    if (whole) return { type: 'player', hash: whole, own: false };
    return { type: 'none' };
  }

  function showStep(i, user) {
    var s = shell, pages = cur.info.pages, n = pages.length;
    cur.step = Math.max(0, Math.min(n - 1, i));
    s.script.textContent = '';
    s.script.append(pageNode(pages[cur.step], true));
    s.count.textContent = 'Step ' + (cur.step + 1) + ' of ' + n;
    s.back.disabled = cur.step === 0;
    s.next.disabled = cur.step === n - 1;
    var eff = effectiveLeft(cur.step);
    clearStageExtras();
    s.stage.hidden = eff.type === 'none'; // before the clip's first picture: just the words, no empty box
    s.hint.hidden = eff.type !== 'player';
    s.mediaCol.classList.toggle('no-media', eff.type === 'none');
    if (eff.type === 'player') { ensurePlayer(eff.hash, eff.own); s.replay.hidden = isStill(eff.hash); }
    else if (eff.type === 'image') {
      s.stage.append(el('img', { cls: 'left-img', src: eff.src, alt: '' }));
      if (player) player.iframe.style.visibility = 'hidden';
      s.replay.hidden = true;
    } else { s.replay.hidden = true; }
    if (user) writeRoute();
  }
  function goStep(d) {
    if (!cur || cur.view !== '3d') return;
    var i = cur.step + d;
    if (i < 0 || i >= cur.info.pages.length) return;
    showStep(i, true);
  }
  function clearStageExtras() {
    if (!shell) return;
    shell.stage.querySelectorAll('img.left-img').forEach(function (n) { n.remove(); });
    if (player) player.iframe.style.visibility = '';
  }

  function fullHash(h) { return h + '&once&embed' + (LITE ? '&lite' : ''); }
  function idOf(h) { return decodeURIComponent(h.split('&')[0]); }
  function isStill(h) { return /(^|&)(t=|check)/.test(h); }
  function setCover(text) { shell.cover.textContent = text || ''; shell.cover.hidden = !text; }

  function ensurePlayer(hash, own) {
    var full = fullHash(hash);
    if (!player) {
      var f = el('iframe', { title: 'Interactive 3D: ' + cur.clip.id + ' ' + (cur.clip.title || ''), src: 'player.html#' + full, referrerpolicy: 'same-origin' });
      player = { iframe: f, hash: full, clipId: idOf(hash), loaded: false, waiting: true, ready: false, pending: null, timer: 0 };
      f.addEventListener('load', function () {
        if (!player || player.iframe !== f) return;
        player.ready = true;
        if (player.pending) { var p = player.pending; player.pending = null; navPlayer(p); }
      });
      shell.stage.insertBefore(f, shell.cover);
      waitFor();
      return;
    }
    player.iframe.title = 'Interactive 3D: ' + cur.clip.id + ' ' + (cur.clip.title || '');
    if (player.hash === full) { if (own && !isStill(hash)) post({ aep: 'replay' }); return; } // a still stays still
    var reload = idOf(hash) !== player.clipId || isStill(hash) || isStill(player.hash);
    player.hash = full; player.clipId = idOf(hash);
    if (reload) waitFor();
    if (!player.ready) { player.pending = full; return; }
    navPlayer(full);
  }
  function navPlayer(full) {
    // only the fragment changes, on the player's own current address: the host redirects player.html to player, and a changed
    // path would reload the whole player (a bare '#...' would resolve against this page, not the player)
    try { var loc = player.iframe.contentWindow.location; loc.replace(loc.href.split('#')[0] + '#' + full); }
    catch (e) { player.iframe.src = 'player.html#' + full; }
  }
  function waitFor() {
    player.waiting = true;
    setCover('Loading the 3D model');
    clearTimeout(player.timer);
    player.timer = setTimeout(function () { if (player && player.waiting) setCover('Loading the 3D model. This can take a while on a slow connection.'); }, LOAD_SLOW_MS);
  }
  function post(m) { try { if (player && player.iframe.contentWindow) player.iframe.contentWindow.postMessage(m, location.origin === 'null' ? '*' : location.origin); } catch (e) {} }
  function destroyPlayer() {
    if (!player) return;
    post({ aep: 'pause' });
    clearTimeout(player.timer);
    player.iframe.remove();
    player = null;
    if (shell) setCover('');
  }
  function fallbackFrom3d(msg) {
    destroyPlayer();
    if (cur) failed3d[cur.clip.id] = true;
    cur.note = msg;
    var v = cur.info.video ? 'video' : 'text';
    if (v === 'video' && vid && vid.failed) v = 'text';
    setView(v);
  }

  addEventListener('message', function (e) {
    if (!player || e.source !== player.iframe.contentWindow) return;
    var d = e.data; if (!d || typeof d !== 'object') return;
    if (d.aep === 'loaded') { player.loaded = true; player.waiting = false; clearTimeout(player.timer); setCover(''); }
    else if (d.aep === 'error') {
      if (player.waiting) fallbackFrom3d('The interactive 3D could not start on this device, so the script is shown as text.');
      else if (window.console) console.warn('player:', d.msg);
    } else if (d.aep === 'key' && d.type === 'keydown') onKey({ key: d.key, altKey: d.altKey, ctrlKey: d.ctrlKey, metaKey: d.metaKey, shiftKey: d.shiftKey, preventDefault: function () {} });
  });

  function onKey(e) {
    if (!cur || cur.view !== '3d' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    var a = document.activeElement, t = a && a.tagName;
    if (t === 'VIDEO' || t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || (a && a.isContentEditable)) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); goStep(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); goStep(-1); }
  }
  addEventListener('keydown', onKey);

  // ---------- video ----------
  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (!hlsPromise) hlsPromise = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = 'vendor/hls.light.min.js';
      s.onload = function () { res(window.Hls); };
      s.onerror = function () { hlsPromise = null; rej(new Error('hls.js')); };
      document.head.append(s);
    });
    return hlsPromise;
  }
  function mountVideo() {
    var info = cur.info, clipId = cur.clip.id, src = info.video.src;
    var v = el('video', { controls: true, playsinline: true, 'webkit-playsinline': true, preload: 'metadata', poster: info.video.poster || null });
    v.setAttribute('aria-label', 'Video: ' + clipId + ' ' + (cur.clip.title || ''));
    shell.stage.insertBefore(v, shell.cover);
    var me = vid = { video: v, hls: null, failed: false, clipId: clipId };
    // fail() can be reached from inside an hls.js event: tearing hls down there leaves hls.js working on a destroyed
    // instance (TypeError ... 'trigger'), so the switch away from the video always happens on a later task
    function fail() {
      if (me.failed || vid !== me) return;
      me.failed = true;
      setTimeout(failNow, 0);
    }
    function failNow() {
      if (vid !== me) return;
      if (!cur || cur.clip.id !== clipId || cur.view !== 'video') return;
      var to3d = can3d(cur.info, cur.clip) && webglOK();
      cur.note = to3d ? 'The video could not be played here, so the interactive 3D is shown instead.' : 'The video could not be played here, so the script is shown as text.';
      setView(to3d ? '3d' : 'text'); // the address keeps the clip's own default view, so a shared link still tries the video
    }
    v.addEventListener('error', fail);
    // hls.js whenever the browser supports it (iPhone too, through ManagedMediaSource): the host ignores Range requests,
    // which native HLS players lean on. Native HLS only where hls.js cannot run.
    var native = !!v.canPlayType('application/vnd.apple.mpegurl');
    loadHls().then(function (Hls) {
      if (vid !== me) return;
      if (Hls && Hls.isSupported()) {
        var h = new Hls({ maxBufferLength: 30, enableWorker: true });
        me.hls = h;
        h.on(Hls.Events.ERROR, function (ev, data) { if (me.hls === h && vid === me && data && data.fatal) fail(); });
        h.loadSource(src);
        h.attachMedia(v);
      } else if (native) v.src = src;
      else fail();
    }).catch(function () { if (native) v.src = src; else fail(); });
  }
  function teardownVideo() {
    if (!vid) return;
    var me = vid, v = me.video, h = me.hls;
    vid = null; me.hls = null; // every handler checks these, so nothing of this video acts after this point
    try { v.pause(); } catch (e) {}
    if (h) { try { h.off(window.Hls.Events.ERROR); h.destroy(); } catch (e) {} } // destroy detaches the media itself
    v.removeAttribute('src'); try { v.load(); } catch (e) {}
    v.remove();
  }
  function teardownMedia() { destroyPlayer(); teardownVideo(); }

  // ---------- boot ----------
  Promise.all([getJSON('data/training.json'), getJSON('data/manifest.json', true)]).then(function (res) {
    DATA = res[0] || { chapters: [] };
    MAN = res[1] && typeof res[1] === 'object' ? res[1] : { clips: {} };
    if (!MAN.clips || typeof MAN.clips !== 'object') MAN.clips = {};
    indexData();
    addEventListener('hashchange', route);
    route();
  }).catch(function () {
    main.textContent = '';
    main.append(el('p', { cls: 'status', text: 'The training could not be loaded. Please reload the page.' }));
  });
})();
