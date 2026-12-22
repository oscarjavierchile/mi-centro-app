/* Mi Centro: app propia que lee y escribe tus notas Markdown en Google Drive,
   directo desde el navegador con tu cuenta de Google. Sin servidores intermedios. */
{
const CFG = window.MI_CENTRO_CONFIG || {};
const CLIENT_ID = String(CFG.clientId || '').trim();
const SCOPE = 'https://www.googleapis.com/auth/drive';
const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';
const FIELDS = 'id,name,mimeType,parents,modifiedTime,webViewLink,size,trashed,capabilities(canEdit,canTrash)';
const KEY = 'micentro.v2';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

let busy = false;
let ROOT = '';
try { ROOT = localStorage.getItem(KEY + '.root') || ''; } catch (e) {}
let S = {files: [], folders: {}, text: {}, sync: 0, root: ''};
try { const c = JSON.parse(localStorage.getItem(KEY) || 'null'); if (c && c.files && c.root === ROOT) S = c; } catch (e) {}
const save = () => { try { S.root = ROOT; localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };

/* ---------- Sesión con Google (Google Identity Services, modelo de token) ---------- */
let TOK = null;
try { TOK = JSON.parse(localStorage.getItem(KEY + '.tok') || 'null'); } catch (e) {}
const tokenOk = () => !!(TOK && TOK.t && TOK.exp > Date.now());
const setTok = t => { TOK = t; try { if (t) localStorage.setItem(KEY + '.tok', JSON.stringify(t)); else localStorage.removeItem(KEY + '.tok'); } catch (e) {} };
const waitGis = async () => { for (let i = 0; i < 100; i++) { if (window.google && google.accounts && google.accounts.oauth2) return; await sleep(100); } throw {code: 'gis'}; };
let tokenClient = null, pending = null;
async function signIn() {
  if (!CLIENT_ID) throw {code: 'no_client'};
  await waitGis();
  if (!tokenClient) tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID, scope: SCOPE, prompt: '',
    callback: r => {
      const p = pending; pending = null; if (!p) return;
      if (r.error) return p.rej({code: r.error === 'access_denied' ? 'denied' : 'auth_fail', message: r.error_description || r.error});
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return p.rej({code: 'scope_denied'});
      setTok({t: r.access_token, exp: Date.now() + (Number(r.expires_in || 3600) - 120) * 1000});
      p.res();
    },
    error_callback: e => { const p = pending; pending = null; if (p) p.rej({code: e && e.type === 'popup_failed_to_open' ? 'popup' : 'popup_closed'}); }
  });
  return new Promise((res, rej) => { pending = {res, rej}; tokenClient.requestAccessToken(); });
}
function signOut() {
  const t = TOK && TOK.t; setTok(null);
  try { if (t && window.google && google.accounts) google.accounts.oauth2.revoke(t, () => {}); } catch (e) {}
}
async function login(after) {
  try { await signIn(); notice(''); authUi(); if (after) await after(); }
  catch (e) { notice(explain(e)); authUi(); }
}
function authUi() {
  const b = $('reload');
  if (!CLIENT_ID) { b.hidden = true; return; }
  b.hidden = false;
  if (tokenOk()) { b.textContent = 'Recargar'; b.classList.remove('login'); }
  else { b.textContent = 'Entrar'; b.classList.add('login'); }
}

/* ---------- Drive REST ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const qs = o => Object.entries(o).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
async function api(url, opt = {}, tries = 0) {
  if (!tokenOk()) throw {code: 'auth'};
  if (!navigator.onLine) throw {code: 'offline'};
  const headers = Object.assign({Authorization: 'Bearer ' + TOK.t}, opt.headers || {});
  let res;
  try { res = await fetch(url, {method: opt.method || 'GET', headers, body: opt.body}); }
  catch (e) { if (tries < 2) { await sleep(800 * (tries + 1)); return api(url, opt, tries + 1); } throw {code: 'offline'}; }
  if (res.status === 401) { setTok(null); authUi(); throw {code: 'auth'}; }
  if (!res.ok) {
    let j = null; try { j = await res.json(); } catch (e) {}
    const reason = j && j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason || '';
    if ((res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason)) && tries < 3) { await sleep(1000 * 2 ** tries + Math.random() * 500); return api(url, opt, tries + 1); }
    if (res.status === 403 && /insufficient|scope/i.test(reason + ' ' + (j && j.error && j.error.message))) throw {code: 'scope_denied'};
    if (res.status === 404) throw {code: 'not_found', message: 'Drive no encontró ese archivo o carpeta.'};
    throw {message: (j && j.error && j.error.message) || ('Drive respondió ' + res.status)};
  }
  if (opt.raw) return res.text();
  if (res.status === 204) return {};
  return res.json();
}
const getMeta = id => api(API + '/files/' + encodeURIComponent(id) + '?' + qs({fields: FIELDS}));
const readText = id => api(API + '/files/' + encodeURIComponent(id) + '?alt=media', {raw: true});
function multipart(meta, text) {
  const b = 'micentro' + Math.random().toString(36).slice(2);
  return {headers: {'Content-Type': 'multipart/related; boundary=' + b},
    body: '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + b + '\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n' + text + '\r\n--' + b + '--'};
}
const slim = f => ({id: f.id, title: f.name, mimeType: f.mimeType, parentId: (f.parents || [])[0] || '', modifiedTime: f.modifiedTime, viewUrl: f.webViewLink, size: f.size,
  canEdit: !f.capabilities || f.capabilities.canEdit !== false, canTrash: !f.capabilities || f.capabilities.canTrash !== false});

/* ---------- Fechas ---------- */
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const fmtDay = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('es-CL', {weekday: 'short', day: 'numeric', month: 'short'}); };
const ago = t => { if (!t) return ''; const m = Math.round((Date.now() - t) / 60000); if (m < 1) return 'recién'; if (m < 60) return 'hace ' + m + ' min'; const h = Math.round(m / 60); if (h < 24) return 'hace ' + h + ' h'; return 'hace ' + Math.round(h / 24) + ' d'; };

/* ---------- Archivos ---------- */
function pathOf(f) {
  const parts = []; let p = f.parentId, guard = 0;
  while (p && p !== ROOT && S.folders[p] && guard++ < 20) { parts.unshift(S.folders[p].title); p = S.folders[p].parentId; }
  return parts.join('/');
}
const mdFiles = () => S.files.filter(f => /\.md$/i.test(f.title) || /markdown|text\//.test(f.mimeType || ''));
const inDir = (dir) => mdFiles().filter(f => pathOf(f).split('/')[0] === dir);
const isTpl = f => /^_/.test(f.title);
const byName = (dir, name) => mdFiles().find(f => pathOf(f) === dir && f.title.toLowerCase() === name);
const txt = f => (f && S.text[f.id] && S.text[f.id].t) || '';

function front(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
  if (!m) return {meta: {}, body: md};
  const meta = {};
  m[1].split('\n').forEach(l => { const i = l.indexOf(':'); if (i > 0) meta[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
  return {meta, body: md.slice(m[0].length)};
}
function sections(md) {
  const out = {}; let cur = null;
  md.split('\n').forEach(l => {
    const h = /^##\s+(.+)/.exec(l);
    if (h) { cur = norm(h[1]).trim(); out[cur] = ''; } else if (cur) out[cur] += l + '\n';
  });
  for (const k in out) out[k] = out[k].trim();
  return out;
}
const firstTitle = md => { const m = /^#\s+(.+)$/m.exec(md); return m ? m[1].trim() : ''; };
const clean = s => String(s || '').replace(/^\s*[-*]\s*/gm, '').replace(/\*\*/g, '').replace(/^\s*\|\s*|\s*\|\s*$/g, '').replace(/\s*\|\s*/g, ' · ').trim();
const isBlank = s => !s || /^\(?\s*(por (definir|completar|buscar)|aun no hay|aún no hay)\s*\)?\.?$/i.test(s.trim()) || s.trim() === '-';

/* ---------- Markdown (texto escapado primero, luego etiquetas fijas) ---------- */
function inline(s) {
  const codes = [];
  s = esc(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
       .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
       .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + codes[+i] + '</code>');
}
function render(md) {
  const {meta, body} = front(md.replace(/\r\n/g, '\n'));
  let h = '';
  const mk = Object.keys(meta).filter(k => meta[k]);
  if (mk.length) h += '<div class="front">' + mk.map(k => esc(k) + ': <strong>' + esc(meta[k]) + '</strong>').join(' · ') + '</div>';
  const L = body.split('\n'); let i = 0;
  const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < L.length) {
    const l = L[i];
    if (/^```/.test(l)) { let b = ''; i++; while (i < L.length && !/^```/.test(L[i])) b += L[i++] + '\n'; i++; h += '<pre><code>' + esc(b) + '</code></pre>'; continue; }
    let m = /^(#{1,6})\s+(.*)$/.exec(l);
    if (m) { const n = Math.min(m[1].length, 4); h += '<h' + n + '>' + inline(m[2]) + '</h' + n + '>'; i++; continue; }
    if (/^\s*\|/.test(l) && L[i + 1] && /^\s*\|?\s*:?-{2,}/.test(L[i + 1])) {
      const head = cells(l); i += 2; const rows = [];
      while (i < L.length && /^\s*\|/.test(L[i])) rows.push(cells(L[i++]));
      h += '<div class="scroll"><table><thead><tr>' + head.map(c => '<th>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map(r => '<tr>' + head.map((_, j) => '<td>' + inline(r[j] || '') + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ol = /^\s*\d+\./.test(l); let items = '';
      while (i < L.length && /^\s*([-*]|\d+\.)\s+/.test(L[i])) {
        let t = L[i++].replace(/^\s*([-*]|\d+\.)\s+/, '');
        const c = /^\[( |x|X)\]\s*/.exec(t);
        if (c) { t = t.slice(c[0].length); items += '<li class="chk">' + (c[1] === ' ' ? '☐ ' : '☑ ') + inline(t) + '</li>'; }
        else items += '<li>' + inline(t) + '</li>';
      }
      h += ol ? '<ol>' + items + '</ol>' : '<ul>' + items + '</ul>'; continue;
    }
    if (/^>\s?/.test(l)) { let b = []; while (i < L.length && /^>\s?/.test(L[i])) b.push(L[i++].replace(/^>\s?/, '')); h += '<blockquote>' + inline(b.join(' ')) + '</blockquote>'; continue; }
    if (!l.trim()) { i++; continue; }
    const p = []; while (i < L.length && L[i].trim() && !/^(#{1,6}\s|```|\s*[-*]\s|\s*\d+\.\s|>|\s*\|)/.test(L[i])) p.push(L[i++]);
    if (!p.length) p.push(L[i++]);
    h += '<p>' + p.map(inline).join('<br>') + '</p>';
  }
  return h;
}

/* ---------- Datos derivados ---------- */
function projects() {
  return inDir('02-proyectos').filter(f => !isTpl(f)).map(f => {
    const md = txt(f), {meta, body} = front(md), s = sections(body);
    return {f, name: meta.proyecto || firstTitle(body) || f.title.replace(/\.md$/i, ''), estado: (meta.estado || '').toLowerCase(), cat: meta.categoria || '',
      upd: meta.actualizado || '', que: clean(s['que es']), next: clean(s['siguiente accion']), ...puenteOf(s['puente'])};
  }).sort((a, b) => a.name.localeCompare(b.name, 'es'));
}
function puenteOf(sec) {
  const get = re => { const m = re.exec(sec || ''); return m ? m[1].trim() : ''; };
  return {quede: get(/d[oó]nde qued[eé]\**:?\**\s*(.+)/i), sigue: get(/qu[eé] sigue\**:?\**\s*(.+)/i), pfecha: get(/fecha\**:?\**\s*(\d{4}-\d{2}-\d{2})/i)};
}
const daysSince = iso => { if (!iso) return 999; const [y, m, d] = iso.split('-').map(Number); return Math.floor((new Date() - new Date(y, m - 1, d)) / 864e5); };
const activeProjects = () => projects().filter(p => !/archiv|termin|pausa/.test(p.estado));
const bandeja = () => mdFiles().filter(f => pathOf(f) === '11-bandeja' && !isTpl(f)).sort((a, b) => String(a.title).localeCompare(b.title));
function guardian() {
  const G = mdFiles().filter(f => pathOf(f) === '09-registro/guardian' && /^\d{4}-\d{2}-\d{2}/.test(f.title)).sort((a, b) => b.title.localeCompare(a.title));
  const f = G[0]; if (!f) return null;
  const sec = sections(front(txt(f)).body)['para manana'] || '';
  const lines = sec.split('\n').map(l => l.replace(/^\s*(\d+\.|[-*])\s*/, '').trim()).filter(Boolean).slice(0, 3);
  return {f, date: f.title.slice(0, 10), lines};
}
function tasks() {
  const out = [];
  inDir('03-tareas').filter(f => !isTpl(f)).forEach(f => {
    txt(f).split('\n').forEach(l => {
      const m = /^\s*[-*]\s+\[( |x|X)\]\s*(.+)$/.exec(l); if (!m) return;
      const parts = m[2].split(/\s+·\s+/).map(x => x.trim());
      let date = '', prio = '', task = '', proj = '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(parts[0]) || /^sin fecha$/i.test(parts[0])) { date = /^\d/.test(parts[0]) ? parts[0] : ''; parts.shift(); }
      if (/^(alta|media|baja)$/i.test(parts[0] || '')) prio = parts.shift().toLowerCase();
      task = parts.shift() || m[2]; proj = parts.join(' · ');
      out.push({done: m[1] !== ' ', date, prio, task, proj, f, line: l});
    });
  });
  return out;
}
const rankP = p => ({alta: 0, media: 1, baja: 2}[p] ?? 3);
function groupTasks(T) {
  const t = today(), open = T.filter(x => !x.done);
  const srt = (a, b) => (a.date || '9999').localeCompare(b.date || '9999') || rankP(a.prio) - rankP(b.prio);
  return {
    late: open.filter(x => x.date && x.date < t).sort(srt), today: open.filter(x => x.date === t).sort(srt),
    next: open.filter(x => x.date && x.date > t).sort(srt), nodate: open.filter(x => !x.date).sort(srt), done: T.filter(x => x.done)
  };
}
function bitacora() {
  const f = inDir('09-registro').find(x => /bitacora/i.test(norm(x.title)));
  return txt(f).split('\n').filter(l => /^\s*-\s+\d{4}-\d{2}-\d{2}/.test(l)).map(l => l.replace(/^\s*-\s+/, ''));
}
function userName() {
  const m = /\*\*Nombre:\*\*\s*(.+)/i.exec(txt(byName('00-alma', 'perfil.md'))) || /Nombre:\s*(.+)/i.exec(txt(byName('00-alma', 'perfil.md')));
  return m ? m[1].trim().split(/\s+/)[0] : '';
}

const linkFile = () => mdFiles().find(f => pathOf(f) === '10-enlaces' && f.title.toLowerCase() === 'enlaces.md');
const linkFiles = () => inDir('10-enlaces').filter(f => !isTpl(f) && pathOf(f) === '10-enlaces')
  .sort((a, b) => (/herramientas/i.test(b.title) - /herramientas/i.test(a.title)) || a.title.localeCompare(b.title));
function linkGroups() { return linkFiles().map(f => ({f, title: firstTitle(txt(f)) || f.title.replace(/\.md$/i, ''), items: links(f)})).filter(g => g.items.length); }
function links(file) {
  if (!file) return linkFiles().flatMap(f => links(f));
  return txt(file).split('\n').map(l => {
    let m = /^\s*-\s+\[([^\]]+)\]\((\S+)\)(?:\s+·\s+(.*))?$/.exec(l);
    if (m) return {name: m[1], url: m[2], desc: m[3] || '', line: l, f: file};
    m = /^\s*-\s+(.+?)\s+·\s+PC:\s+`?([^`]+?)`?(?:\s+·\s+(.*))?$/.exec(l);
    if (m) return {name: m[1], path: m[2], desc: m[3] || '', line: l, f: file};
    return null;
  }).filter(Boolean);
}
let linkKeys = [];
function cardHtml(x) {
  const k = linkKeys.push(x) - 1, rm = '<button type="button" data-unlink="' + k + '">Quitar</button>';
  if (x.url && /^https:\/\//i.test(x.url)) {
    let host = ''; try { host = new URL(x.url).hostname.replace(/^www\./, ''); } catch (e) {}
    return '<div class="card"><a href="' + esc(x.url) + '" target="_blank" rel="noopener" style="text-decoration:none"><b>' + esc(x.name) + ' ↗</b>' + (x.desc ? '<span>' + esc(x.desc) + '</span>' : '') + '<span class="where">' + esc(host) + '</span></a><div class="cardacts">' + rm + '</div></div>';
  }
  if (x.url) return '<div class="card"><b>' + esc(x.name) + '</b>' + (x.desc ? '<span>' + esc(x.desc) + '</span>' : '') + '<span class="where">' + esc(x.url) + ' (enlace sin https: cópialo y ábrelo en el navegador)</span><div class="cardacts"><button type="button" data-copy="' + esc(x.url) + '">Copiar</button>' + rm + '</div></div>';
  return '<div class="card pc"><b>' + esc(x.name) + '</b>' + (x.desc ? '<span>' + esc(x.desc) + '</span>' : '') + '<span class="where">Solo en tu PC: ' + esc(x.path) + '</span><span class="where">Ábrelo en el PC. Desde esta página no se puede lanzar un programa.</span><div class="cardacts"><button type="button" data-copy="' + esc(x.path) + '">Copiar ruta</button>' + rm + '</div></div>';
}
function vEnlaces() {
  const G = linkGroups();
  return '<h2>Enlaces</h2><p class="sub">Páginas, juegos y programas a un toque. Agrega uno con el botón +.</p>' +
    (G.length ? G.map(g => '<h3>' + esc(g.title) + '</h3><div class="cards">' + g.items.map(cardHtml).join('') + '</div>').join('') : '<div class="list"><div class="empty">Aún no hay enlaces. Toca + y luego Enlace, y pega la dirección.</div></div>');
}
/* ---------- Revisión semanal ---------- */
const REV = {step: 1, skip: new Set(), drop: new Set(), dropped: 0, moved: 0};
function vRevision() {
  const names = ['Bandeja', 'Pendientes', 'Puentes', 'Cierre'];
  let h = '<h2>Revisión semanal</h2><p class="sub">Unos 15 minutos. Quédate con lo que vale y suelta el resto.</p><div class="steps">' +
    names.map((n, i) => '<span class="' + (REV.step === i + 1 ? 'on' : '') + '">' + (i + 1) + '. ' + n + '</span>').join('') + '</div>';
  if (REV.step === 1) {
    const B = bandeja().filter(f => !REV.skip.has(f.id));
    h += '<p>Decide qué hacer con cada cosa que atrapaste. Soltar la manda a la papelera de Drive.</p>' + (B.length ? B.map(f => {
      fileIndex.set(f.id, f);
      const body = front(txt(f)).body.replace(/^#\s+.*\n/, '').replace(/\(atrapad[oa][^)]*\)/i, '').trim() || firstTitle(txt(f));
      return '<div class="item"><div class="txt">' + esc(body) + '</div><small style="color:var(--mute)">' + esc(/^\d{4}-\d{2}-\d{2}-\d{4}/.test(f.title) ? fmtDay(f.title.slice(0, 10)) + ', ' + f.title.slice(11, 13) + ':' + f.title.slice(13, 15) : '') + '</small><div>' +
        '<button class="mini" type="button" data-bj="tarea" data-id="' + esc(f.id) + '">A tareas</button><button class="mini" type="button" data-bj="nota" data-id="' + esc(f.id) + '">A notas</button>' +
        '<button class="mini" type="button" data-bj="soltar" data-id="' + esc(f.id) + '">Soltar</button><button class="mini" type="button" data-bj="despues" data-id="' + esc(f.id) + '">Después</button></div></div>';
    }).join('') : '<div class="list"><div class="empty">La bandeja está vacía.</div></div>');
    h += '<div class="acts"><button type="button" class="main" data-rev="2">Seguir a pendientes</button></div>';
  } else if (REV.step === 2) {
    const open = tasks().filter(x => !x.done);
    h += '<p>Mira cada pendiente. Si ya no vale la pena reescribirlo, suéltalo. Los soltados quedan en pendientes.md, bajo Soltadas, no se borran.</p>' +
      (open.length ? open.map((x, i) => '<div class="item"><div class="txt">' + esc(x.task) + '</div><small style="color:var(--mute)">' + esc([x.date ? fmtDay(x.date) : 'sin fecha', x.prio, x.proj].filter(Boolean).join(' · ')) + '</small><div><span class="seg"><button type="button" data-keep="' + i + '" aria-pressed="' + !REV.drop.has(x.line) + '">Sigue</button><button type="button" data-drop="' + i + '" aria-pressed="' + REV.drop.has(x.line) + '">Soltar</button></span></div></div>').join('') : '<div class="list"><div class="empty">No hay pendientes abiertos.</div></div>');
    REV.open = open;
    h += '<div class="acts"><button type="button" data-rev="1">Volver</button><button type="button" class="main" data-rev="3" id="rev-save2">' + (REV.drop.size ? 'Soltar ' + REV.drop.size + ' y seguir' : 'Seguir a puentes') + '</button></div><p class="msg" id="rev-msg" aria-live="polite"></p>';
  } else if (REV.step === 3) {
    h += '<p>Cada proyecto activo debería decir dónde quedaste y qué sigue. Los de borde punteado llevan más de una semana sin puente.</p>' + activeProjects().map(bridgeHtml).join('') +
      '<div class="acts"><button type="button" data-rev="2">Volver</button><button type="button" class="main" data-rev="4">Seguir al cierre</button></div>';
  } else {
    h += '<p>Listo. Al terminar, la app anota la revisión en tu bitácora para que el guardián y las otras IA sepan que la hiciste.</p><p><strong>Esta semana:</strong> ' + REV.moved + ' cosa' + (REV.moved === 1 ? '' : 's') + ' de la bandeja ordenada' + (REV.moved === 1 ? '' : 's') + ', ' + REV.dropped + ' soltada' + (REV.dropped === 1 ? '' : 's') + '.</p>' +
      '<div class="acts"><button type="button" data-rev="3">Volver</button><button type="button" class="main" id="rev-done">Terminar revisión</button></div><p class="msg" id="rev-msg" aria-live="polite"></p>';
  }
  return h;
}
const freshText = f => readText(f.id);
async function setPuente(f, quede, sigue) {
  let md = await freshText(f); const d = today();
  const block = '## Puente\n- Dónde quedé: ' + quede + '\n- Qué sigue: ' + sigue + '\n- Fecha: ' + d + '\n';
  md = md.replace(/\n## Puente\n[\s\S]*?(?=\n## |\s*$)/, '\n');
  md = /^#\s.*$/m.test(md) ? md.replace(/^(#\s.*)$/m, (all, h1) => h1 + '\n\n' + block.trimEnd()) : block + '\n' + md;
  if (/\n## Siguiente acci[oó]n\n/.test(md)) md = md.replace(/(\n## Siguiente acci[oó]n\n)[\s\S]*?(?=\n## |\s*$)/, (all, h) => h + sigue + '\n');
  md = md.replace(/^(actualizado:).*$/m, (all, k) => k + ' ' + d).replace(/\n{3,}/g, '\n\n');
  return replaceFile(f, md);
}
async function bandejaFolder() { let id = folderId('11-bandeja'); if (!id) id = (await createFolder(ROOT, '11-bandeja')).id; return id; }

/* ---------- Vistas ---------- */
const fileIndex = new Map(); let taskKeys = [];
const rowFile = (f, label, sub) => { fileIndex.set(f.id, f); return '<button class="row" type="button" data-open="' + esc(f.id) + '"><b>' + esc(label) + '</b>' + (sub ? '<span>' + esc(sub) + '</span>' : '') + '</button>'; };
function taskHtml(x) {
  const t = today(), late = !x.done && x.date && x.date < t;
  const bits = [x.date ? (x.date === t ? 'Hoy' : fmtDay(x.date)) : 'Sin fecha', x.prio ? 'prioridad ' + x.prio : '', x.proj].filter(Boolean);
  const k = taskKeys.push(x) - 1;
  return '<div class="task' + (x.done ? ' done' : '') + (late ? ' late' : '') + '"><div class="box" aria-hidden="true"></div><div><div class="t">' + esc(x.task) + '</div><small>' + (late ? 'Vencida · ' : '') + esc(bits.join(' · ')) + '</small></div>' +
    (x.done ? '' : '<button class="done-btn" type="button" data-done="' + k + '">Marcar hecha</button>') + '</div>';
}
const block = (title, inner, emptyText) => '<h3>' + esc(title) + '</h3><div class="list">' + (inner || '<div class="empty">' + esc(emptyText) + '</div>') + '</div>';

const ICONS = {
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  pc: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  radar: '<path d="M4 17a8 8 0 0 1 16 0M7.5 17a4.5 4.5 0 0 1 9 0"/><circle cx="12" cy="17" r="1"/>',
  log: '<path d="M6 3h9l4 4v14H6zM9 11h7M9 15h7"/>'
};
const ic = n => '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[n] || '') + '</svg>';
function vInicio() {
  const n = userName(), g = groupTasks(tasks());
  const d = new Date().toLocaleDateString('es-CL', {weekday: 'long', day: 'numeric', month: 'long'});
  const urgent = [...g.late, ...g.today];
  const gd = guardian(), BJ = bandeja(), AP = activeProjects(), sunday = new Date().getDay() === 0;
  const lastRev = bitacora().find(l => /revisi[oó]n semanal/i.test(l)), lastRevDate = lastRev ? lastRev.slice(0, 10) : '';
  const B = bitacora().slice(0, 4), R = recentNotes(), QL = links().slice(0, 8);
  if (gd) fileIndex.set(gd.f.id, gd.f);
  const when = p => p.pfecha || p.upd || '';
  const byWhen = (a, b) => when(b).localeCompare(when(a));
  const cur = AP.filter(p => p.quede).sort(byWhen)[0] || AP.slice().sort(byWhen)[0];

  /* Continuar: el proyecto con el puente más reciente */
  let cont;
  if (cur) {
    fileIndex.set(cur.f.id, cur.f);
    const sigue = cur.sigue || (isBlank(cur.next) ? '' : cur.next.split('\n')[0]);
    cont = '<p class="big">Continuar</p><p class="lead">Retoma tu trabajo en <b>' + esc(cur.name) + '</b></p><dl>' +
      (cur.quede ? '<div><dt>Dónde quedaste</dt><dd>' + esc(cur.quede) + '</dd></div>' : '') +
      '<div><dt>Qué sigue</dt><dd>' + esc(sigue || 'por definir') + '</dd></div></dl>' +
      '<div class="row2"><button class="ghost" type="button" data-bridge="' + esc(cur.f.id) + '">' + (cur.quede ? 'Actualizar puente' : 'Escribir puente') + '</button>' +
      (cur.pfecha ? '<small class="mutd">Puente del ' + esc(fmtDay(cur.pfecha)) + '</small>' : '') +
      '<button class="arrow" type="button" data-open="' + esc(cur.f.id) + '" aria-label="Abrir la ficha de ' + esc(cur.name) + '">' + ic('arrow') + '</button></div>';
  } else if (R[0]) {
    fileIndex.set(R[0].id, R[0]);
    const t = firstTitle(txt(R[0])) || R[0].title.replace(/\.md$/i, '');
    cont = '<p class="big">Continuar</p><p class="lead">Retoma tu nota <b>' + esc(t) + '</b></p>' +
      '<div class="row2"><small class="mutd">' + esc(pathOf(R[0]) || 'Mi Centro') + '</small><button class="arrow" type="button" data-open="' + esc(R[0].id) + '" aria-label="Abrir ' + esc(t) + '">' + ic('arrow') + '</button></div>';
  } else cont = '<p class="big">Continuar</p><p class="lead">Aún no hay proyectos activos. Toca + para crear el primero.</p>';

  /* Para hoy: lo vencido y lo de hoy, lo que viene y el guardián */
  let hoy = '';
  if (urgent.length) hoy += '<div class="hl">' + urgent.slice(0, 5).map(taskHtml).join('') + '</div>' + (urgent.length > 5 ? '<a class="more" href="#tareas">' + (urgent.length - 5) + ' más en Tareas</a>' : '');
  else hoy += '<p class="calm">Nada vence hoy.</p>';
  if (g.next.length) hoy += '<p class="sm">Lo que viene</p><div class="hl">' + g.next.slice(0, 3).map(taskHtml).join('') + '</div>';
  if (gd && gd.lines.length) hoy += '<div class="gd"><p class="sm">Del guardián, ' + esc(fmtDay(gd.date)) + '</p><ol>' + gd.lines.map(l => '<li>' + inline(l) + '</li>').join('') + '</ol><button class="ghost" type="button" data-open="' + esc(gd.f.id) + '">Ver informe completo</button></div>';

  const proj = AP.slice(0, 6).map(p => {
    fileIndex.set(p.f.id, p.f);
    return '<button class="tile" type="button" data-open="' + esc(p.f.id) + '">' + ic('folder') + '<span><b>' + esc(p.name) + '</b><span>' + esc([p.cat, p.estado].filter(Boolean).join(' · ') || 'Proyecto') + '</span></span></button>';
  }).join('');

  const nx = AP.map(p => {
    const stale = !p.quede || daysSince(p.pfecha || p.upd) > 7, s = p.sigue || (isBlank(p.next) ? '' : p.next.split('\n')[0]);
    const note = !p.quede ? 'sin puente todavía' : stale ? 'puente de hace más de una semana' : p.pfecha ? 'puente del ' + fmtDay(p.pfecha) : '';
    return '<div class="nx' + (stale ? ' stale' : '') + '"><i aria-hidden="true"></i><div><div>' + esc(s || 'Definir el siguiente paso') + '</div><small>' + esc(p.name + (note ? ' · ' + note : '')) + '</small></div><button type="button" data-bridge="' + esc(p.f.id) + '">Puente</button></div>';
  }).join('');

  const qk = x => {
    if (x.url && /^https:\/\//i.test(x.url)) return '<a class="qk" href="' + esc(x.url) + '" target="_blank" rel="noopener">' + ic('link') + '<b>' + esc(x.name) + '</b></a>';
    const v = x.url || x.path;
    return '<button class="qk" type="button" data-copy="' + esc(v) + '" title="' + esc(v) + '">' + ic(x.path ? 'pc' : 'link') + '<b>' + esc(x.name) + '</b><span>Copiar ' + (x.path ? 'ruta' : 'enlace') + '</span></button>';
  };

  const rad = R.map(f => {
    fileIndex.set(f.id, f);
    const t = f.modifiedTime ? Date.parse(f.modifiedTime) : 0;
    return '<button class="rad" type="button" data-open="' + esc(f.id) + '"><i aria-hidden="true"></i><span><b>' + esc(firstTitle(txt(f)) || f.title.replace(/\.md$/i, '')) + '</b><span>' + esc(pathOf(f) || 'Mi Centro') + '</span></span><small>' + esc(ago(t)) + '</small></button>';
  }).join('');

  const box = (cls, title, right, inner) => '<section class="box ' + cls + '"><div class="bh"><h3>' + title + '</h3>' + (right || '') + '</div>' + inner + '</section>';
  const all = h => '<a href="' + h + '">Ver todo ' + ic('chev') + '</a>';
  return '<h2 class="hi">Hola' + (n ? ', ' + esc(n) : '') + '</h2><p class="sub">' + esc(d.charAt(0).toUpperCase() + d.slice(1)) + '</p><div class="dash">' +
    '<section class="box cont s7">' + cont + '</section>' +
    box('hoy s5', 'Para hoy', '<span class="chip">' + ic('cal') + 'Hoy</span>', hoy) +
    box('s7', 'Proyectos', all('#proyectos'), proj ? '<div class="tiles">' + proj + '</div>' : '<p class="mutd">No hay proyectos activos. Toca + para crear uno.</p>') +
    box('s5', 'Siguiente paso', '', nx || '<p class="mutd">Cuando tengas proyectos activos, aquí ves qué sigue en cada uno.</p>') +
    box('s7', 'Accesos rápidos', all('#enlaces'), QL.length ? '<div class="quick">' + QL.map(qk).join('') + '</div>' : '<p class="mutd">Aún no hay enlaces. Toca + y luego Enlace.</p>') +
    box('rev s5', 'Revisión semanal', sunday ? '<span class="chip acc">Hoy es domingo</span>' : '',
      '<p class="num">' + BJ.length + '</p><p class="mutd">' + (BJ.length === 1 ? 'cosa en la bandeja' : 'cosas en la bandeja') + ' · ' + (lastRevDate ? 'última revisión ' + esc(fmtDay(lastRevDate)) : 'aún no has hecho una') + '</p>' +
      '<p>Unos 15 minutos: vaciar la bandeja, soltar pendientes y revisar puentes.</p><button class="ghost go" type="button" data-go="revision">Empezar revisión ' + ic('chev') + '</button>') +
    box('s7', ic('radar') + 'Radar', '', rad || '<p class="mutd">Aún no hay notas. Toca + y luego Nota.</p>') +
    box('s5', ic('log') + 'Bitácora', '', B.length ? B.map(l => '<div class="bl">' + esc(l) + '</div>').join('') : '<p class="mutd">La bitácora está vacía.</p>') +
    '</div>';
}
function bridgeHtml(p) {
  fileIndex.set(p.f.id, p.f);
  const stale = !p.quede || daysSince(p.pfecha || p.upd) > 7;
  const sigue = p.sigue || (isBlank(p.next) ? '' : p.next.split('\n')[0]);
  return '<div class="bridge' + (stale ? ' stale' : '') + '"><b>' + esc(p.name) + '</b>' +
    (p.quede ? '<span class="k">Dónde quedé</span><p>' + esc(p.quede) + '</p>' : '<p class="k">Sin puente todavía.</p>') +
    '<span class="k">Qué sigue</span><p>' + esc(sigue || 'por definir') + '</p>' +
    (p.pfecha ? '<small>Puente del ' + esc(fmtDay(p.pfecha)) + (stale ? ', hace más de una semana' : '') + '</small>' : '') +
    '<div><button type="button" data-bridge="' + esc(p.f.id) + '">' + (p.quede ? 'Actualizar puente' : 'Escribir puente') + '</button><button type="button" data-open="' + esc(p.f.id) + '">Abrir ficha</button></div></div>';
}
function recentNotes() {
  return mdFiles().filter(f => !isTpl(f) && pathOf(f) && !/^(03-tareas|09-registro|10-enlaces|11-bandeja)/.test(pathOf(f)))
    .sort((a, b) => String(b.modifiedTime || '').localeCompare(String(a.modifiedTime || ''))).slice(0, 5);
}
function projRow(p) {
  fileIndex.set(p.f.id, p.f);
  return '<button class="row" type="button" data-open="' + esc(p.f.id) + '"><b>' + esc(p.name) + (p.estado ? '<span class="tag' + (p.estado === 'activo' ? ' solid' : '') + '">' + esc(p.estado) + '</span>' : '') + '</b>' +
    (p.que && !isBlank(p.que) ? '<span>' + esc(p.que.split('\n')[0]) + '</span>' : '') +
    '<span class="next">Siguiente: ' + esc(isBlank(p.next) ? 'por definir' : p.next.split('\n')[0]) + '</span></button>';
}
function vProyectos() {
  const P = projects(), groups = {};
  P.forEach(p => { const k = p.estado || 'sin estado'; (groups[k] = groups[k] || []).push(p); });
  const order = Object.keys(groups).sort((a, b) => (a === 'activo' ? -1 : b === 'activo' ? 1 : a.localeCompare(b)));
  return '<h2>Proyectos</h2><p class="sub">' + P.length + ' en la carpeta 02-proyectos</p>' +
    (P.length ? order.map(k => block(k.charAt(0).toUpperCase() + k.slice(1), groups[k].map(projRow).join(''), '')).join('') : block('Proyectos', '', 'Aún no hay fichas de proyecto.'));
}
function vMemoria() {
  const perfil = byName('00-alma', 'perfil.md'), reglas = byName('00-alma', 'reglas-ia.md');
  const firstLine = f => { const b = front(txt(f)).body.split('\n').map(x => x.trim()).filter(x => x && !/^(#|\||-$|Formato:)/.test(x)); return b[0] ? clean(b[0]).slice(0, 110) : ''; };
  const rows = (dir) => inDir(dir).filter(f => !isTpl(f) && pathOf(f) === dir).map(f => rowFile(f, firstTitle(txt(f)) || f.title.replace(/\.md$/i, ''), firstLine(f))).join('');
  const guias = mdFiles().filter(f => !pathOf(f)).map(f => rowFile(f, f.title, firstLine(f))).join('');
  return '<h2>Memoria</h2><p class="sub">Lo que todas las IA leen antes de trabajar contigo.</p>' +
    '<div class="cols"><div>' +
    (perfil ? '<h3>Perfil</h3><div class="list"><div class="md" style="padding-top:12px">' + render(txt(perfil).replace(/^#\s+.*\n/, '')) + '</div></div>' : block('Perfil', '', 'No encontré 00-alma/perfil.md.')) +
    '</div><div>' +
    (reglas ? '<h3>Reglas para las IA</h3><div class="list"><div class="md" style="padding-top:12px">' + render(txt(reglas).replace(/^#\s+.*\n/, '')) + '</div></div>' : block('Reglas para las IA', '', 'No encontré 00-alma/reglas-ia.md.')) +
    '</div></div>' +
    block('Notas', rows('01-memoria'), 'Aún no hay notas. Toca + y luego Nota.') +
    block('Decisiones', rows('04-decisiones'), 'Aún no hay decisiones.') +
    block('Lecciones', rows('05-lecciones'), 'Aún no hay lecciones.') +
    block('Skills', rows('06-skills'), 'Aún no hay skills.') +
    block('Agentes', rows('07-agentes'), 'Aún no hay agentes.') +
    block('Bandeja', rows('11-bandeja'), 'La bandeja está vacía.') +
    block('Bitácora', rows('09-registro'), 'Sin bitácora.') +
    block('Informes del guardián', rows('09-registro/guardian'), 'Aún no hay informes del guardián nocturno.') +
    block('Guías de la carpeta', guias, '') + otras();
  function otras() {
    const known = /^(00-alma|01-memoria|02-proyectos|03-tareas|04-decisiones|05-lecciones|06-skills|07-agentes|08-documentos|09-registro|10-enlaces|11-bandeja)$/;
    const groups = {};
    mdFiles().filter(f => !isTpl(f)).forEach(f => { const top = pathOf(f).split('/')[0]; const d = pathOf(f); if (top && !/^09-registro/.test(d) && (!known.test(top) || top === '08-documentos' || d.includes('/'))) (groups[d] = groups[d] || []).push(f); });
    return Object.keys(groups).sort().map(d => block(d, groups[d].map(f => rowFile(f, firstTitle(txt(f)) || f.title.replace(/\.md$/i, ''), firstLine(f))).join(''), '')).join('');
  }
}
function vTareas() {
  const g = groupTasks(tasks()), f = inDir('03-tareas').filter(x => !isTpl(x))[0];
  const total = g.late.length + g.today.length + g.next.length + g.nodate.length;
  return '<h2>Tareas</h2><p class="sub">' + (total ? total + ' pendientes' : 'No hay pendientes anotados') + (f ? ' · de ' + esc(pathOf(f) + '/' + f.title) : '') + '</p>' +
    (g.late.length ? block('Vencidas', g.late.map(taskHtml).join(''), '') : '') +
    block('Hoy', g.today.map(taskHtml).join(''), 'Nada para hoy.') +
    block('Próximas', g.next.map(taskHtml).join(''), 'Nada con fecha más adelante.') +
    block('Sin fecha', g.nodate.map(taskHtml).join(''), 'Nada sin fecha.') +
    block('Hechas', g.done.map(taskHtml).join(''), 'Aún no hay tareas hechas.') +
    (f ? '<h3>Archivo</h3><div class="list">' + rowFile(f, 'Ver pendientes.md completo', 'Formato: - [ ] AAAA-MM-DD · alta/media/baja · tarea · proyecto') + '</div>' : '');
}
function vBuscar(q) {
  const terms = norm(q).split(/\s+/).filter(Boolean);
  const hits = mdFiles().map(f => {
    const p = pathOf(f), t = txt(f), hay = norm(p + ' ' + f.title + ' ' + t);
    if (!terms.every(w => hay.includes(w))) return null;
    const lines = t.split('\n'), idx = lines.findIndex(l => terms.some(w => norm(l).includes(w)));
    let snip = idx >= 0 ? clean(lines[idx].replace(/^#+\s*/, '')) : '';
    return {f, p, snip, score: terms.filter(w => norm(f.title).includes(w)).length};
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  const mark = s => { let h = esc(s); terms.forEach(w => { if (w.length < 2) return; h = h.replace(new RegExp('(' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'), '<mark>$1</mark>'); }); return h; };
  return '<h2>Buscar</h2><p class="sub">' + hits.length + ' resultado' + (hits.length === 1 ? '' : 's') + ' para “' + esc(q) + '”</p><div class="list">' +
    (hits.map(x => { fileIndex.set(x.f.id, x.f); return '<button class="row" type="button" data-open="' + esc(x.f.id) + '"><b>' + esc(x.f.title) + (isTpl(x.f) ? '<span class="tag">plantilla</span>' : '') + '</b><span>' + esc(x.p || 'Mi Centro') + '</span>' + (x.snip ? '<span class="next">' + mark(x.snip.slice(0, 160)) + '</span>' : '') + '</button>'; }).join('') ||
      '<div class="empty">Nada coincide. Busca por otra palabra o revisa la ortografía.</div>') + '</div>';
}

const VIEWS = {inicio: vInicio, proyectos: vProyectos, memoria: vMemoria, tareas: vTareas, enlaces: vEnlaces, revision: vRevision, enfoque: vEnfoque};
function route() {
  const q = $('q').value.trim();
  let v = location.hash.slice(1);
  if (!VIEWS[v] && v !== 'buscar') v = 'inicio';
  if (v === 'buscar' && !q) v = 'inicio';
  document.querySelectorAll('nav a').forEach(a => { if (a.dataset.v === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  if (v === 'enfoque') { if (!$('pomo')) $('view').innerHTML = vEnfoque(); pDraw(); pChip(); return; }
  if (!S.files.length) {
    const why = !CLIENT_ID ? 'Falta conectar la app con tu cuenta de Google.' : busy ? 'Leyendo tu carpeta de Drive…' : !tokenOk() ? 'Entra con tu cuenta de Google para ver tu carpeta.' : !ROOT ? 'Elige tu carpeta Mi Centro.' : 'Todavía no hay nada leído de tu carpeta.';
    $('view').innerHTML = '<h2>Mi Centro</h2><p class="sub">' + why + '</p>'; return;
  }
  fileIndex.clear(); taskKeys = []; linkKeys = [];
  $('view').innerHTML = v === 'buscar' ? vBuscar(q) : VIEWS[v]();
}

/* ---------- Visor de archivo ---------- */
let lastFocus = null, current = null;
function openFile(id) {
  const f = fileIndex.get(id) || S.files.find(x => x.id === id); if (!f) return;
  lastFocus = document.activeElement;
  const p = pathOf(f);
  $('vmeta').textContent = (p ? p + '/' : '') + f.title + (f.modifiedTime ? ' · modificado ' + new Date(f.modifiedTime).toLocaleString('es-CL', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}) : '');
  $('vbody').innerHTML = txt(f) ? render(txt(f)) : '<p>Este archivo aún no se ha leído. Toca Recargar.</p>';
  const a = $('vdrive');
  if (/^https:\/\/(drive|docs)\.google\.com\//.test(f.viewUrl || '')) { a.href = f.viewUrl; a.hidden = false; } else a.hidden = true;
  current = f; showEditor(false);
  $('vedit').disabled = !f.canEdit; $('vdel').disabled = !f.canTrash;
  if (!f.canEdit) $('vmeta').textContent += ' · Drive no te deja cambiar este archivo.';
  $('viewer').classList.add('on'); $('viewer').scrollTop = 0; document.body.style.overflow = 'hidden'; $('vback').focus();
}
function closeFile() { $('viewer').classList.remove('on'); document.body.style.overflow = ''; if (lastFocus) lastFocus.focus(); }

/* ---------- Estado y errores ---------- */
function setSync(s) { $('sync').textContent = s; }
function showSyncAge() { if (!busy) setSync(S.sync ? 'Al día ' + ago(S.sync) : 'Sin leer'); authUi(); }
function notice(html) {
  $('notice').innerHTML = html ? '<div class="note">' + html + '</div>' : '';
  const r = $('notice').querySelector('[data-retry]'); if (r) r.onclick = () => sync();
  const l = $('notice').querySelector('[data-login]'); if (l) l.onclick = () => login(afterLogin);
  const c = $('notice').querySelector('[data-folder]'); if (c) c.onclick = () => chooseFolder();
}
const afterLogin = () => ROOT ? sync() : chooseFolder();
function explain(e) {
  const code = e && e.code;
  const btn = '<p><button type="button" data-retry>Intentar de nuevo</button></p>';
  const lg = t => '<p><button type="button" data-login>' + t + '</button></p>';
  if (code === 'no_client') return '<p><strong>Falta un paso para que la app entre a tu Drive.</strong></p><p>Abre el archivo config.js y pega tu ID de cliente de Google entre las comillas. La guía Mi Centro sin Claude te muestra cómo conseguirlo.</p>';
  if (code === 'login') return '<p><strong>Entra con tu cuenta de Google.</strong></p><p>Usa la cuenta donde está tu carpeta Mi Centro. La app solo habla con Google: tus notas no pasan por ningún otro lado.</p>' + lg('Entrar con Google');
  if (code === 'auth' || code === 'expired') return '<p><strong>Tu sesión de Google venció.</strong></p><p>Google la da por una hora. Lo que ves es la última copia guardada en este equipo.</p>' + lg('Entrar de nuevo');
  if (code === 'denied' || code === 'scope_denied') return '<p><strong>Google no le dio permiso a la app para usar tu Drive.</strong></p><p>Al entrar, marca la casilla que permite ver y editar tus archivos de Google Drive. Sin ella la app no puede leer tu carpeta.</p>' + lg('Entrar otra vez');
  if (code === 'popup' || code === 'popup_closed') return '<p><strong>La ventana de Google se cerró o no se pudo abrir.</strong></p><p>Si tu navegador bloquea ventanas emergentes, permítelas para esta página.</p>' + lg('Entrar con Google');
  if (code === 'gis') return '<p><strong>No pude cargar el inicio de sesión de Google.</strong></p><p>Revisa tu conexión a internet y vuelve a abrir la app.</p>' + btn;
  if (code === 'offline') return '<p><strong>Sin conexión.</strong></p><p>Lo que ves es la última copia guardada en este equipo. Cuando vuelva internet, toca Recargar.</p>' + btn;
  if (code === 'origin_mismatch' || /origin/i.test((e && e.message) || '')) return '<p><strong>Google no reconoce esta dirección.</strong></p><p>En tu cliente OAuth, agrega esta dirección exacta en Orígenes autorizados de JavaScript: ' + esc(location.origin) + '</p>';
  if (code === 'not_found') return '<p><strong>No encontré tu carpeta Mi Centro.</strong></p><p>Puede que la hayas movido o borrado, o que hayas entrado con otra cuenta de Google.</p><p><button type="button" data-folder>Elegir la carpeta</button></p>';
  return '<p><strong>No pude leer tu Drive esta vez.</strong></p><p>' + esc((e && e.message) || 'Error desconocido') + '</p>' + btn;
}

/* ---------- Registro local de cambios recientes (por si la lista de Drive tarda en verlos) ---------- */
const DAY2 = 2 * 864e5;
function loadRecent() {
  const r = S.recent || {created: [], trashed: []}, now = Date.now();
  r.created = (r.created || []).filter(x => now - x.at < DAY2); r.trashed = (r.trashed || []).filter(x => now - x.at < DAY2);
  return r;
}
function remember(kind, item) { const r = loadRecent(); r[kind].push(Object.assign({at: Date.now()}, item)); S.recent = r; save(); }

/* ---------- Lectura de Drive ---------- */
async function listTree() {
  const folders = {}, files = [], seen = new Set([ROOT]);
  const queue = [ROOT]; let rounds = 0;
  while (queue.length && rounds++ < 400) {
    const chunk = queue.splice(0, 12);
    const q = '(' + chunk.map(id => "'" + id.replace(/[^\w-]/g, '') + "' in parents").join(' or ') + ') and trashed = false';
    let pageToken = '';
    do {
      const p = await api(API + '/files?' + qs({q, pageSize: 1000, fields: 'nextPageToken,files(' + FIELDS + ')', pageToken}));
      (p.files || []).forEach(f => {
        if (seen.has(f.id)) return; seen.add(f.id);
        const parent = (f.parents || []).find(x => chunk.includes(x)) || (f.parents || [])[0];
        if (f.mimeType === 'application/vnd.google-apps.folder') { folders[f.id] = {title: f.name, parentId: parent}; queue.push(f.id); }
        else { const s = slim(f); s.parentId = parent; files.push(s); }
      });
      pageToken = p.nextPageToken || '';
      setSync('Listando… ' + files.length);
    } while (pageToken);
  }
  return {folders, files, seen};
}
async function sync() {
  if (busy) return;
  if (!CLIENT_ID) { notice(explain({code: 'no_client'})); return; }
  if (!tokenOk()) { notice(explain({code: S.files.length ? 'expired' : 'login'})); authUi(); route(); return; }
  if (!ROOT) { chooseFolder(); return; }
  busy = true; notice(''); setSync('Leyendo Drive…'); $('reload').disabled = true; route();
  try {
    await getMeta(ROOT);
    const {folders, files, seen} = await listTree();
    // Lo recién creado puede tardar en salir en la lista de Drive: se confirma uno por uno.
    const recent = loadRecent(), trashedIds = new Set(recent.trashed.map(x => x.id));
    const check = [...new Set(recent.created.map(x => x.id))].filter(id => !seen.has(id) && !trashedIds.has(id)).slice(0, 25);
    for (const id of check) {
      try {
        const m = await getMeta(id);
        if (!m || m.trashed) continue;
        const parent = (m.parents || [])[0];
        if (!(parent === ROOT || folders[parent])) continue;
        seen.add(m.id);
        if (m.mimeType === 'application/vnd.google-apps.folder') folders[m.id] = {title: m.name, parentId: parent}; else files.push(slim(m));
      } catch (e) { if (e && (e.code === 'auth' || e.code === 'offline')) throw e; }
    }
    for (const id of trashedIds) delete folders[id];
    S.files = files.filter(f => !trashedIds.has(f.id)); S.folders = folders;
    const need = mdFiles().filter(f => !S.text[f.id] || S.text[f.id].m !== f.modifiedTime);
    let done = 0, fails = 0;
    const work = async () => {
      while (need.length) {
        const f = need.shift();
        try { S.text[f.id] = {m: f.modifiedTime, t: await readText(f.id)}; }
        catch (e) { fails++; if (e && (e.code === 'auth' || e.code === 'offline')) throw e; }
        done++; setSync('Leyendo ' + done + ' de ' + (done + need.length));
      }
    };
    await Promise.all([work(), work(), work(), work()]);
    const ids = new Set(S.files.map(f => f.id)); for (const k in S.text) if (!ids.has(k)) delete S.text[k];
    S.sync = Date.now(); save();
    if (!S.files.length && !Object.keys(S.folders).length) notice('<p><strong>Tu carpeta Mi Centro está vacía.</strong></p><p>Si esperabas ver archivos, revisa que hayas entrado con la cuenta de Google correcta.</p><p><button type="button" data-folder>Elegir otra carpeta</button></p>');
    else if (fails) notice('<p>' + fails + ' archivo' + (fails > 1 ? 's' : '') + ' no se pudieron leer esta vez. El resto está al día.</p><p><button type="button" data-retry>Reintentar</button></p>');
  } catch (e) {
    notice(explain(e));
  } finally {
    busy = false; $('reload').disabled = false; showSyncAge(); route();
  }
}

/* ---------- Elegir la carpeta ---------- */
async function chooseFolder() {
  if (!tokenOk()) { notice(explain({code: 'login'})); return; }
  openSheet('folder'); $('fold-msg').textContent = '';
  const box = $('fold-list'); box.innerHTML = '<div class="empty">Buscando…</div>';
  try {
    const p = await api(API + '/files?' + qs({q: "name = 'Mi Centro' and mimeType = 'application/vnd.google-apps.folder' and trashed = false", pageSize: 20, fields: 'files(id,name,parents,modifiedTime)', orderBy: 'modifiedTime desc'}));
    const F = p.files || [];
    const names = {};
    await Promise.all([...new Set(F.map(f => (f.parents || [])[0]).filter(Boolean))].map(async id => {
      try { names[id] = (await api(API + '/files/' + encodeURIComponent(id) + '?' + qs({fields: 'name'}))).name; } catch (e) {}
    }));
    box.innerHTML = F.length ? F.map(f => '<button class="row" type="button" data-root="' + esc(f.id) + '"><b>' + esc(f.name) + (f.id === ROOT ? '<span class="tag solid">en uso</span>' : '') + '</b><small>Dentro de: ' + esc(names[(f.parents || [])[0]] || 'Computadoras u otra ubicación') + ' · modificada ' + esc(new Date(f.modifiedTime).toLocaleDateString('es-CL', {day: 'numeric', month: 'short', year: 'numeric'})) + '</small></button>').join('')
      : '<div class="empty">No encontré carpetas llamadas Mi Centro. Pega el enlace abajo.</div>';
  } catch (e) { box.innerHTML = '<div class="empty">' + esc(errText(e)) + '</div>'; }
}
async function useRoot(id) {
  $('fold-msg').textContent = 'Revisando la carpeta…';
  try {
    const m = await getMeta(id);
    if (m.mimeType !== 'application/vnd.google-apps.folder') throw {message: 'Ese enlace no es de una carpeta.'};
    if (id !== ROOT) { ROOT = id; S = {files: [], folders: {}, text: {}, sync: 0, root: id}; try { localStorage.setItem(KEY + '.root', id); } catch (e) {} save(); }
    closeSheets(); await sync();
  } catch (e) { $('fold-msg').textContent = errText(e); }
}
$('fold-list').addEventListener('click', e => { const b = e.target.closest('[data-root]'); if (b) useRoot(b.dataset.root); });
$('f-fold').onsubmit = e => {
  e.preventDefault(); const v = $('fold-link').value.trim();
  const m = /\/folders\/([\w-]{10,})/.exec(v) || /[?&]id=([\w-]{10,})/.exec(v) || /^([\w-]{10,})$/.exec(v);
  if (!m) { $('fold-msg').textContent = 'No reconozco ese enlace. Cópialo desde Drive, en Compartir, Copiar enlace.'; return; }
  useRoot(m[1]);
};

/* ---------- Escritura (Drive guarda la versión anterior en el historial del archivo) ---------- */
const slug = t => norm(t).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'nota';
const folderId = dir => { if (!dir) return ROOT; for (const id in S.folders) if (folderPath(id) === dir) return id; return null; };
function folderPath(id) { const parts = []; let p = id, g = 0; while (p && p !== ROOT && S.folders[p] && g++ < 20) { parts.unshift(S.folders[p].title); p = S.folders[p].parentId; } return parts.join('/'); }
function freeName(parentId, base) {
  const taken = new Set(S.files.filter(f => f.parentId === parentId).map(f => f.title.toLowerCase()));
  let n = base + '.md', i = 2; while (taken.has(n.toLowerCase())) n = base + '-' + i++ + '.md'; return n;
}
async function createMd(parentId, title, text) {
  const mp = multipart({name: title, parents: [parentId], mimeType: 'text/markdown'}, text);
  const p = await api(UP + '/files?' + qs({uploadType: 'multipart', fields: FIELDS}), {method: 'POST', headers: mp.headers, body: mp.body});
  if (!p.id) throw {message: 'Drive no confirmó el archivo nuevo.'};
  const nf = slim(p); nf.parentId = nf.parentId || parentId;
  S.files.push(nf); S.text[nf.id] = {m: nf.modifiedTime, t: text}; remember('created', {id: nf.id}); save(); return nf;
}
async function replaceFile(f, text) {
  const meta = await getMeta(f.id);
  if (meta.trashed) throw {message: 'Este archivo ya estaba en la papelera. Toca Recargar.'};
  if (meta.modifiedTime && f.modifiedTime && meta.modifiedTime !== f.modifiedTime) throw {message: 'Este archivo cambió en otro equipo después de que lo abriste. Toca Recargar y vuelve a editar, para no pisar ese cambio.'};
  const p = await api(UP + '/files/' + encodeURIComponent(f.id) + '?' + qs({uploadType: 'media', fields: FIELDS}), {method: 'PATCH', headers: {'Content-Type': 'text/markdown; charset=UTF-8'}, body: text});
  const nf = slim(p); nf.parentId = f.parentId;
  S.files = S.files.map(x => x.id === f.id ? nf : x); S.text[f.id] = {m: nf.modifiedTime, t: text}; save(); return nf;
}
async function trashFile(f) {
  await api(API + '/files/' + encodeURIComponent(f.id) + '?' + qs({fields: 'id'}), {method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({trashed: true})});
  S.files = S.files.filter(x => x.id !== f.id); delete S.text[f.id]; remember('trashed', {id: f.id}); save();
}
async function createFolder(parentId, name) {
  const p = await api(API + '/files?' + qs({fields: 'id,name'}), {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name, parents: [parentId], mimeType: 'application/vnd.google-apps.folder'})});
  if (!p.id) throw {message: 'Drive no confirmó la carpeta.'};
  S.folders[p.id] = {title: p.name || name, parentId}; remember('created', {id: p.id}); save(); return p;
}
const errText = e => e && e.code ? explain(e).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/(Entrar de nuevo|Entrar con Google|Entrar otra vez|Intentar de nuevo|Elegir la carpeta)\s*$/, '').trim() : (e && e.message) || 'No se pudo guardar.';
const mustEdit = (f, what) => { if (!f.canEdit) throw {message: 'Drive no te deja cambiar ' + what + '.'}; };

/* ---------- Pantallas de crear, preguntar y ayuda ---------- */
function openSheet(id) { document.querySelectorAll('.sheet.on').forEach(x => x.classList.remove('on')); $(id).classList.add('on'); const f = $(id).querySelector('input,textarea,select,button'); if (f) f.focus(); }
function closeSheets() { document.querySelectorAll('.sheet.on').forEach(x => x.classList.remove('on')); }
function askYes(title, text, yes) {
  return new Promise(res => {
    $('ask-t').textContent = title; $('ask-p').textContent = text; $('ask-yes').textContent = yes;
    $('ask').classList.add('on'); $('ask-no').focus();
    $('ask-yes').onclick = () => { $('ask').classList.remove('on'); res(true); };
    $('ask-no').onclick = () => { $('ask').classList.remove('on'); res(false); };
  });
}
function fillSelects() {
  const dirs = [''].concat(Object.keys(S.folders).map(folderPath).filter(Boolean).sort());
  const opts = (sel) => dirs.map(d => '<option value="' + esc(d) + '"' + (d === sel ? ' selected' : '') + '>' + esc(d || 'Mi Centro (raíz)') + '</option>').join('');
  $('nn-dir').innerHTML = opts(dirs.includes('01-memoria') ? '01-memoria' : '');
  $('nc-dir').innerHTML = opts('');
  $('nt-proj').innerHTML = '<option value="">Ninguno</option>' + projects().map(p => '<option>' + esc(p.name) + '</option>').join('');
}
function startNew(kind) {
  if (!S.files.length) { notice('<p>Para crear cosas, la app tiene que haber leído tu carpeta. Toca Recargar.</p>'); closeSheets(); return; }
  fillSelects(); $('sh-menu').hidden = true; $('f-atrapa').hidden = true;
  ['proyecto', 'tarea', 'nota', 'enlace', 'carpeta', 'puente'].forEach(k => { $('f-' + k).hidden = k !== kind; $('f-' + k).querySelector('.msg').textContent = ''; });
  const first = $('f-' + kind).querySelector('input,textarea'); if (first) first.focus();
}
function resetSheet() { $('sh-menu').hidden = false; ['proyecto', 'tarea', 'nota', 'enlace', 'carpeta', 'puente'].forEach(k => { $('f-' + k).hidden = true; $('f-' + k).reset(); }); $('f-atrapa').hidden = false; }
async function runForm(form, work) {
  const msg = form.querySelector('.msg'), btn = form.querySelector('[type=submit]');
  btn.disabled = true; msg.textContent = 'Guardando en tu Drive…';
  try { await work(); closeSheets(); resetSheet(); route(); }
  catch (e) { msg.textContent = errText(e); }
  finally { btn.disabled = false; }
}
async function editTasks(change) {
  const f = inDir('03-tareas').find(x => /pendientes/i.test(x.title));
  if (!f) throw {message: 'No encontré 03-tareas/pendientes.md.'};
  mustEdit(f, 'pendientes.md');
  const now = await freshText(f);
  const next = change(now);
  if (next === now) return;
  await replaceFile(Object.assign({}, f, {modifiedTime: ''}), next);
}
function insertUnder(md, heading, line) {
  const L = md.split('\n'), i = L.findIndex(l => norm(l).trim() === norm(heading));
  if (i < 0) return md.replace(/\s*$/, '') + '\n\n' + heading + '\n' + line + '\n';
  let j = i + 1; while (j < L.length && !/^##\s/.test(L[j])) j++;
  let k = j; while (k > i + 1 && !L[k - 1].trim()) k--;
  L.splice(k, 0, line); return L.join('\n');
}
function showEditor(on) {
  $('edform').hidden = !on; $('vbody').hidden = on; $('vedit').hidden = on; $('vdel').hidden = on;
  if (on) { $('edtext').value = txt(current); $('edmsg').textContent = 'Al guardar, Drive guarda la versión anterior en el historial del archivo.'; $('edtext').focus(); }
}

/* ---------- Eventos ---------- */
$('fab').onclick = () => { resetSheet(); openSheet('sheet'); };
$('helpbtn').onclick = () => { $('acct-info').textContent = tokenOk() ? 'Sesión de Google activa' + (TOK && TOK.exp ? ' hasta las ' + new Date(TOK.exp).toLocaleTimeString('es-CL', {hour: '2-digit', minute: '2-digit'}) : '') + '.' : 'No has entrado con Google.'; openSheet('help'); };
$('acct-folder').onclick = () => { closeSheets(); if (tokenOk()) chooseFolder(); else login(chooseFolder); };
$('acct-out').onclick = async () => {
  closeSheets();
  if (!await askYes('¿Cerrar sesión?', 'La app deja de entrar a tu Drive en este equipo. Tus notas no se tocan. Para volver, toca Entrar.', 'Sí, cerrar sesión')) return;
  signOut(); authUi(); notice(explain({code: 'login'}));
};
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => { closeSheets(); resetSheet(); });
document.querySelectorAll('[data-new]').forEach(b => b.onclick = () => startNew(b.dataset.new));
document.querySelectorAll('.sheet').forEach(sh => sh.addEventListener('click', e => { if (e.target === sh && sh.id !== 'ask') { closeSheets(); resetSheet(); } }));
$('f-proyecto').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const name = $('np-name').value.trim(), que = $('np-que').value.trim(), nx = $('np-next').value.trim(), d = today();
  const md = '---\nproyecto: ' + name + '\nestado: activo\ncategoria:\nactualizado: ' + d + '\npor: Oscar (app Mi Centro)\n---\n\n# ' + name +
    '\n\n## Qué es\n' + (que || '(por completar)') + '\n\n## Estado actual\nActivo.\n\n## Siguiente acción\n' + (nx || '(por definir)') +
    '\n\n## Herramientas\n- (por completar)\n\n## Decisiones\n| Fecha | Decisión | Por qué | Quién |\n|---|---|---|---|\n\n## Archivos y enlaces\n- (por buscar)\n\n## Historial\n- ' + d + ' · Oscar (app Mi Centro) · Creó esta ficha\n\n(Las tareas de este proyecto van en `03-tareas/pendientes.md`.)\n';
  const pid = folderId('02-proyectos'); if (!pid) throw {message: 'No encontré la carpeta 02-proyectos.'};
  await createMd(pid, freeName(pid, slug(name)), md); location.hash = '#proyectos';
}); };
$('f-tarea').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const t = $('nt-text').value.trim().replace(/\s*·\s*/g, ', '), d = $('nt-date').value, pr = $('nt-prio').value, pj = $('nt-proj').value;
  const line = '- [ ] ' + (d || 'sin fecha') + ' · ' + pr + ' · ' + t + (pj ? ' · ' + pj : '');
  await editTasks(md => insertUnder(md, '## Por hacer', line)); location.hash = '#tareas';
}); };
$('f-nota').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const title = $('nn-title').value.trim(), pid = folderId($('nn-dir').value); if (!pid) throw {message: 'No encontré esa carpeta. Toca Recargar.'};
  const nf = await createMd(pid, freeName(pid, slug(title)), '# ' + title + '\n\n' + $('nn-text').value.trim() + '\n');
  notice('<p>Nota guardada. La encuentras en Inicio, en Radar, y en Memoria, en ' + esc(($('nn-dir').value === '01-memoria' ? 'Notas' : $('nn-dir').value) || 'Guías de la carpeta') + '.</p>');
  setTimeout(() => openFile(nf.id), 0);
}); };
$('f-atrapa').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const t = $('at-text').value.trim(); if (!t) return;
  const n = new Date(), stamp = today() + '-' + pad(n.getHours()) + pad(n.getMinutes());
  const head = t.split('\n')[0].slice(0, 70);
  const pid = await bandejaFolder();
  await createMd(pid, freeName(pid, stamp + '-' + slug(head).slice(0, 40)), '# ' + head + '\n\n' + t + '\n\n(atrapado ' + today() + ' ' + pad(n.getHours()) + ':' + pad(n.getMinutes()) + ' desde la app Mi Centro)\n');
  notice('<p>Guardado en la bandeja. Lo ordenas en la revisión semanal.</p>');
}); };
let bridgeTarget = null;
function openBridge(id) {
  const f = S.files.find(x => x.id === id); if (!f) return;
  const p = projects().find(x => x.f.id === id) || {};
  bridgeTarget = f; resetSheet(); openSheet('sheet'); startNew('puente');
  $('pu-title').textContent = 'Puente: ' + (p.name || f.title);
  $('pu-quede').value = p.quede || ''; $('pu-sigue').value = p.sigue || (isBlank(p.next) ? '' : (p.next || '').split('\n')[0]);
  $('pu-quede').focus();
}
$('f-puente').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  if (!bridgeTarget) return;
  mustEdit(bridgeTarget, 'esta ficha');
  const q = $('pu-quede').value.trim().replace(/\n/g, ' '), sg = $('pu-sigue').value.trim().replace(/\n/g, ' ');
  await setPuente(Object.assign({}, bridgeTarget, {modifiedTime: ''}), q, sg); bridgeTarget = null;
}); };
document.addEventListener('click', async e => {
  const g = e.target.closest('[data-go]'); if (g) { REV.step = 1; location.hash = '#' + g.dataset.go; return; }
  const br = e.target.closest('[data-bridge]'); if (br) { openBridge(br.dataset.bridge); return; }
  const r = e.target.closest('[data-rev]');
  if (r) {
    const to = +r.dataset.rev;
    if (REV.step === 2 && to === 3 && REV.drop.size) {
      const n = REV.drop.size;
      if (!await askYes('¿Soltar ' + n + ' pendiente' + (n > 1 ? 's' : '') + '?', 'Salen de tu lista y quedan anotados bajo Soltadas en pendientes.md. No se borran.', 'Sí, soltar')) return;
      r.disabled = true; $('rev-msg').textContent = 'Guardando en tu Drive…';
      try {
        await editTasks(md => { let L = md.split('\n'); const gone = []; L = L.filter(l => { if (REV.drop.has(l)) { gone.push(l); return false; } return true; });
          let out = L.join('\n'); gone.forEach(l => { out = insertUnder(out, '## Soltadas', '- soltada ' + today() + ' · ' + l.replace(/^\s*[-*]\s+\[ \]\s*/, '')); }); return out; });
        REV.dropped += n; REV.drop.clear();
      } catch (er) { r.disabled = false; $('rev-msg').textContent = errText(er); return; }
    }
    REV.step = to; route(); scrollTo(0, 0); return;
  }
  const k = e.target.closest('[data-keep],[data-drop]');
  if (k && REV.open) { const x = REV.open[+(k.dataset.keep ?? k.dataset.drop)]; if (x) { if (k.dataset.drop !== undefined) REV.drop.add(x.line); else REV.drop.delete(x.line); route(); } return; }
  const b = e.target.closest('[data-bj]');
  if (b) {
    const f = S.files.find(x => x.id === b.dataset.id); if (!f) return;
    const act = b.dataset.bj;
    if (act === 'despues') { REV.skip.add(f.id); route(); return; }
    const body = front(txt(f)).body.replace(/^#\s+.*\n/, '').replace(/\(atrapad[oa][^)]*\)/i, '').trim() || firstTitle(txt(f));
    if (act === 'soltar' && !await askYes('¿Soltar esto?', 'Se va a la papelera de Drive, donde queda 30 días.', 'Sí, soltar')) return;
    b.disabled = true; b.textContent = 'Guardando…';
    try {
      if (act === 'tarea') await editTasks(md => insertUnder(md, '## Por hacer', '- [ ] sin fecha · media · ' + body.split('\n')[0].replace(/\s*·\s*/g, ', ')));
      if (act === 'nota') { const pid = folderId('01-memoria') || ROOT, head = firstTitle(txt(f)) || body.slice(0, 60); await createMd(pid, freeName(pid, slug(head)), '# ' + head + '\n\n' + body + '\n'); }
      if (!f.canTrash) throw {message: 'Hecho, pero Drive no me deja quitarlo de la bandeja.'};
      await trashFile(f);
      if (act === 'soltar') REV.dropped++; else REV.moved++;
      route();
    } catch (er) { b.disabled = false; notice('<p>' + esc(errText(er)) + '</p>'); route(); }
    return;
  }
  if (e.target.id === 'rev-done') {
    const btn = e.target; btn.disabled = true; $('rev-msg').textContent = 'Anotando en la bitácora…';
    const f = inDir('09-registro').find(x => pathOf(x) === '09-registro' && /bitacora/i.test(norm(x.title)));
    const line = '- ' + today() + ' · Oscar (app Mi Centro) · Revisión semanal: ' + REV.moved + ' de la bandeja ordenadas, ' + REV.dropped + ' soltadas · 11-bandeja, 03-tareas';
    try {
      if (f && f.canEdit) { const md = await freshText(f); const L = md.split('\n'); const i = L.findIndex(l => /^\s*-\s+\d{4}-/.test(l)); if (i >= 0) L.splice(i, 0, line); else L.push(line); await replaceFile(Object.assign({}, f, {modifiedTime: ''}), L.join('\n')); }
      REV.step = 1; REV.moved = REV.dropped = 0; REV.skip.clear(); notice('<p>Revisión terminada. Buen trabajo.</p>'); location.hash = '#inicio';
    } catch (er) { btn.disabled = false; $('rev-msg').textContent = errText(er); }
  }
});
$('f-enlace').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const raw = $('ne-url').value.trim(), desc = $('ne-desc').value.trim().replace(/\s*·\s*/g, ', ');
  const isUrl = /^https?:\/\//i.test(raw);
  let name = $('ne-name').value.trim();
  if (!name) { if (isUrl) { try { name = new URL(raw).hostname.replace(/^www\./, ''); } catch (er) { name = raw; } } else name = raw.split(/[\\\/]/).pop() || raw; }
  name = name.replace(/[\[\]]/g, '').replace(/\s*·\s*/g, ', ');
  if (isUrl && /[\s()]/.test(raw)) throw {message: 'El enlace tiene espacios o paréntesis. Revísalo y pégalo de nuevo.'};
  const line = isUrl ? '- [' + name + '](' + raw + ')' + (desc ? ' · ' + desc : '') : '- ' + name + ' · PC: `' + raw.replace(/`/g, '') + '`' + (desc ? ' · ' + desc : '');
  let f = linkFile();
  if (!f) {
    let pid = folderId('10-enlaces'); if (!pid) pid = (await createFolder(ROOT, '10-enlaces')).id;
    await createMd(pid, 'enlaces.md', '# Enlaces\n\nPáginas, juegos y programas guardados desde la app Mi Centro.\nFormato web: `- [Nombre](https://…) · para qué sirve`\nFormato PC: `- Nombre · PC: ruta · para qué sirve`\n\n' + line + '\n');
  } else {
    mustEdit(f, 'enlaces.md');
    const now = await freshText(f);
    await replaceFile(Object.assign({}, f, {modifiedTime: ''}), now.replace(/\s*$/, '') + '\n' + line + '\n');
  }
  location.hash = '#enlaces';
}); };
$('view').addEventListener('click', async e => {
  const c = e.target.closest('[data-copy]');
  if (c) { try { await navigator.clipboard.writeText(c.dataset.copy); c.textContent = 'Copiado'; } catch (er) { c.textContent = 'No se pudo copiar'; } return; }
  const u = e.target.closest('[data-unlink]'); if (!u) return;
  const x = linkKeys[+u.dataset.unlink], f = x && x.f; if (!x || !f) return;
  if (!await askYes('¿Quitar ' + x.name + '?', 'Se borra de tu lista de enlaces. Drive guarda la versión anterior de la lista en su historial.', 'Sí, quitar')) return;
  u.disabled = true; u.textContent = 'Quitando…';
  try {
    mustEdit(f, 'este archivo de enlaces');
    const now = await freshText(f);
    const L = now.split('\n'), i = L.indexOf(x.line); if (i < 0) throw {message: 'Ese enlace cambió en otro equipo. Toca Recargar.'};
    L.splice(i, 1); await replaceFile(Object.assign({}, f, {modifiedTime: ''}), L.join('\n')); route();
  } catch (er) { notice('<p>' + esc(errText(er)) + '</p>'); route(); }
});
$('f-carpeta').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const name = $('nc-name').value.trim().replace(/[\/\\]/g, '-'), pid = folderId($('nc-dir').value); if (!pid) throw {message: 'No encontré esa carpeta. Toca Recargar.'};
  if (Object.values(S.folders).some(x => x.parentId === pid && norm(x.title) === norm(name))) throw {message: 'Ya hay una carpeta con ese nombre ahí.'};
  await createFolder(pid, name); notice('<p>Carpeta “' + esc(name) + '” creada.</p>');
}); };
$('vedit').onclick = () => { if (current && current.canEdit) showEditor(true); };
$('edcancel').onclick = () => showEditor(false);
$('edform').onsubmit = async e => {
  e.preventDefault(); if (!current) return;
  if ($('edtext').value === txt(current)) { showEditor(false); return; }
  $('edsave').disabled = true; $('edmsg').textContent = 'Guardando en tu Drive…';
  try { const nf = await replaceFile(current, $('edtext').value); route(); openFile(nf.id); }
  catch (err) { $('edmsg').textContent = errText(err); }
  finally { $('edsave').disabled = false; }
};
$('vdel').onclick = async () => {
  if (!current || !current.canTrash) return;
  const f = current;
  if (!await askYes('¿Mandar ' + f.title + ' a la papelera?', 'Drive lo guarda 30 días en su papelera, por si quieres recuperarlo.', 'Sí, a la papelera')) return;
  try { await trashFile(f); closeFile(); route(); notice('<p>' + esc(f.title) + ' quedó en la papelera de Drive.</p>'); }
  catch (err) { $('vmeta').textContent = errText(err); }
};
$('view').addEventListener('click', async e => {
  const b = e.target.closest('[data-done]'); if (!b) return;
  const x = taskKeys[+b.dataset.done]; if (!x) return;
  b.disabled = true; b.textContent = 'Guardando…';
  try {
    await editTasks(md => {
      const L = md.split('\n'), i = L.indexOf(x.line); if (i < 0) throw {message: 'Esa tarea cambió en otro equipo. Toca Recargar.'};
      L.splice(i, 1); return insertUnder(L.join('\n'), '## Hechas', x.line.replace(/\[ \]/, '[x]').replace(/\s*$/, '') + ' · hecha ' + today());
    });
    route();
  } catch (err) { b.disabled = false; b.textContent = 'Marcar hecha'; notice('<p>' + esc(errText(err)) + '</p>'); }
});
addEventListener('keydown', e => { if (e.key === 'Escape' && document.querySelector('.sheet.on')) { closeSheets(); resetSheet(); } });
try { if (!localStorage.getItem(KEY + '.help')) { localStorage.setItem(KEY + '.help', '1'); setTimeout(() => openSheet('help'), 400); } } catch (e) {}

document.addEventListener('click', e => { const b = e.target.closest('[data-open]'); if (b) openFile(b.dataset.open); });
$('vback').onclick = closeFile;
addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('.sheet.on') && $('viewer').classList.contains('on')) closeFile(); });
addEventListener('hashchange', () => { if (location.hash !== '#buscar') $('q').value = ''; route(); });
$('sform').addEventListener('submit', e => { e.preventDefault(); $('q').blur(); });
$('q').addEventListener('input', () => { const q = $('q').value.trim(); if (q) { if (location.hash !== '#buscar') history.replaceState(null, '', '#buscar'); route(); } else { if (location.hash === '#buscar') location.hash = '#inicio'; else route(); } });
$('reload').onclick = () => { if (tokenOk()) sync(); else login(afterLogin); };
setInterval(showSyncAge, 60000);
addEventListener('online', () => { if (tokenOk() && ROOT) sync(); });

/* ---------- Enfoque: reloj circular tipo Pomodoro ----------
   Todo queda en este navegador (localStorage). No lee ni escribe nada en tu Drive. */
const PKEY = KEY + '.pomo', PN = 120, PRESETS = [
  {mode: 'enfoque', min: 25, label: 'Enfoque 25'}, {mode: 'enfoque', min: 50, label: 'Enfoque 50'},
  {mode: 'descanso', min: 5, label: 'Descanso 5'}, {mode: 'descanso', min: 15, label: 'Descanso 15'}];
let P = {mode: 'enfoque', dur: 1500, left: 1500, end: 0, sound: true, awake: false, count: 0, day: '', focus: 25, done: ''};
try { Object.assign(P, JSON.parse(localStorage.getItem(PKEY) || '{}')); } catch (e) {}
const pSave = () => { try { localStorage.setItem(PKEY, JSON.stringify(P)); } catch (e) {} };
const pRun = () => P.end > 0;
const pLeft = () => pRun() ? Math.max(0, Math.ceil((P.end - Date.now()) / 1000)) : Math.max(0, P.left);
const pFmt = s => pad(Math.floor(s / 60)) + ':' + pad(s % 60);
const pCount = () => P.day === today() ? P.count : 0;
const PIC = {
  timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/>',
  snd: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
  mute: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l5 6M22 9l-5 6"/>'
};
const pic = n => '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + PIC[n] + '</svg>';

/* Sonido: tres pitidos, dos veces. El navegador lo deja sonar porque se activa al tocar Iniciar. */
let AC = null;
function pAudio() { try { AC = AC || new (window.AudioContext || window.webkitAudioContext)(); if (AC.state === 'suspended') AC.resume(); } catch (e) { AC = null; } return AC; }
function pBeep(times) {
  const ac = pAudio(); if (!ac) return;
  const t0 = ac.currentTime + 0.05;
  for (let i = 0; i < times; i++) {
    const t = t0 + i * 0.32 + (i >= 3 ? 0.5 : 0);
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine'; o.frequency.value = i % 3 === 2 ? 1175 : 880;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    o.connect(g); g.connect(ac.destination); o.start(t); o.stop(t + 0.25);
  }
}

/* Pantalla encendida mientras corre (si el navegador lo permite). */
let WL = null;
async function pWake() {
  const want = P.awake && pRun() && document.visibilityState === 'visible' && 'wakeLock' in navigator;
  try {
    if (want && !WL) { WL = await navigator.wakeLock.request('screen'); WL.addEventListener('release', () => { WL = null; }); }
    else if (!want && WL) { const w = WL; WL = null; await w.release(); }
  } catch (e) { WL = null; }
}

let PT = null, PE = null;
function pArm() {
  clearInterval(PT); clearTimeout(PE); PT = PE = null;
  if (pRun()) { PT = setInterval(pTick, 1000); PE = setTimeout(pTick, Math.max(0, P.end - Date.now()) + 60); }
  pWake(); pTick();
}
function pTick() { if (pRun() && Date.now() >= P.end) pFinish(Date.now() - P.end > 120000); pDraw(); pChip(); }
function pFinish(quiet) {
  const old = Date.now() - P.end > 3600000;
  P.end = 0; P.left = 0; P.done = P.mode;
  if (P.mode === 'enfoque') { P.count = pCount() + 1; P.day = today(); }
  if (old) { P.done = ''; P.left = P.dur; }
  pSave(); pArm();
  if (!quiet) { if (P.sound) pBeep(6); if (navigator.vibrate) try { navigator.vibrate([400, 200, 400, 200, 400]); } catch (e) {} }
}
function pSet(mode, min) { P.mode = mode; P.dur = P.left = min * 60; P.end = 0; P.done = ''; if (mode === 'enfoque') P.focus = min; pSave(); pArm(); }
function pToggle() {
  if (pRun()) { P.left = pLeft(); P.end = 0; }
  else { pAudio(); if (P.left <= 0) { P.left = P.dur; } P.done = ''; P.end = Date.now() + P.left * 1000; }
  pSave(); pArm();
}
function pReset() { P.end = 0; P.left = P.dur; P.done = ''; pSave(); pArm(); }
function pAdjust(d) {
  const clamp = s => Math.min(3600, Math.max(60, s));
  if (pRun()) { const s = Math.min(3600, Math.max(1, pLeft() + d * 60)); P.end = Date.now() + s * 1000; if (s > P.dur) P.dur = Math.ceil(s / 60) * 60; }
  else if (P.left > 0 && P.left < P.dur) { P.left = Math.min(3600, Math.max(1, P.left + d * 60)); if (P.left > P.dur) P.dur = Math.ceil(P.left / 60) * 60; }
  else { P.dur = P.left = clamp(Math.round(P.dur / 60) * 60 + d * 60); P.done = ''; if (P.mode === 'enfoque') P.focus = P.dur / 60; }
  pSave(); pArm();
}
function pDial(min) { if (pRun()) return; min = Math.min(60, Math.max(1, min)); P.dur = P.left = min * 60; P.done = ''; if (P.mode === 'enfoque') P.focus = min; pSave(); pDraw(); pChip(); }

function vEnfoque() {
  let seg = '', lab = '';
  for (let i = 0; i < PN; i++) {
    const a = (i + 0.5) * 2 * Math.PI / PN, s = Math.sin(a), c = Math.cos(a), f = v => v.toFixed(1);
    seg += '<line x1="' + f(160 + 97 * s) + '" y1="' + f(160 - 97 * c) + '" x2="' + f(160 + 123 * s) + '" y2="' + f(160 - 123 * c) + '"/>';
  }
  for (let m = 0; m < 60; m += 5) { const a = m * Math.PI / 30; lab += '<text x="' + (160 + 143 * Math.sin(a)).toFixed(1) + '" y="' + (160 - 143 * Math.cos(a) + 5).toFixed(1) + '">' + m + '</text>'; }
  const pre = PRESETS.map((x, i) => '<button type="button" class="ppb" data-ppre="' + i + '">' + esc(x.label) + '<span>' + (x.mode === 'enfoque' ? 'trabajar' : 'pausa') + '</span></button>').join('');
  return '<div id="pomo"><h2>Enfoque</h2><p class="sub">Trabaja por bloques. Gira el anillo o usa los botones para elegir los minutos, y toca Iniciar.</p><div class="pgrid">' +
    '<div class="pdev"><button class="psnd" id="p-snd" type="button"></button>' +
    '<svg id="p-dial" viewBox="0 0 320 320" role="slider" tabindex="0" aria-label="Minutos del reloj" aria-valuemin="1" aria-valuemax="60">' +
    '<g id="p-seg">' + seg + '</g><g class="plab" aria-hidden="true">' + lab + '</g>' +
    '<text id="p-mode" x="160" y="124" aria-hidden="true"></text><text id="p-time" x="160" y="181"></text><text id="p-sub" x="160" y="212" aria-hidden="true"></text></svg></div>' +
    '<div class="pside"><div class="pmain"><button class="pbig" id="p-go" type="button">Iniciar</button><button class="ghost" id="p-reset" type="button">Reiniciar</button></div>' +
    '<div class="padj"><button class="ghost" type="button" data-padj="-1">− 1 min</button><button class="ghost" type="button" data-padj="1">+ 1 min</button></div>' +
    '<div id="p-done" aria-live="polite"></div>' +
    '<p class="sm">Bloques rápidos</p><div class="ppre">' + pre + '</div>' +
    ('wakeLock' in navigator ? '<label class="pchk"><input type="checkbox" id="p-awake"> Mantener la pantalla encendida mientras corre</label>' : '') +
    '<p class="sm" id="p-today"></p><p class="sm">El reloj queda solo en este equipo y no se guarda en tu Drive. Suena al terminar si la app está abierta.</p></div></div></div>';
}
function pDraw() {
  if (!$('pomo')) return;
  const run = pRun(), s = pLeft(), lit = s / 30, desc = P.mode === 'descanso';
  const lines = $('p-seg').children;
  for (let i = 0; i < lines.length; i++) { const v = Math.max(0, Math.min(1, lit - i)); lines[i].setAttribute('class', v > 0 ? 'on' : ''); lines[i].style.opacity = v > 0 && v < 1 ? (0.35 + 0.65 * v).toFixed(2) : ''; }
  $('pomo').querySelector('.pdev').classList.toggle('rest', desc);
  $('p-dial').classList.toggle('drag', !run);
  $('p-mode').textContent = P.done ? 'TERMINÓ' : desc ? 'DESCANSO' : 'ENFOQUE';
  $('p-time').textContent = pFmt(s);
  $('p-sub').textContent = run ? 'corriendo' : P.done ? '' : s < P.dur && s > 0 ? 'en pausa' : 'listo';
  const mins = Math.ceil(s / 60);
  $('p-dial').setAttribute('aria-valuenow', Math.max(1, mins)); $('p-dial').setAttribute('aria-valuetext', pFmt(s) + (run ? ' restantes' : ''));
  const go = $('p-go'); go.textContent = run ? 'Pausar' : s > 0 && s < P.dur ? 'Seguir' : 'Iniciar'; go.classList.toggle('pause', run);
  const sb = $('p-snd'); sb.innerHTML = pic(P.sound ? 'snd' : 'mute'); sb.setAttribute('aria-pressed', P.sound ? 'true' : 'false');
  sb.setAttribute('aria-label', P.sound ? 'Sonido al terminar: activado' : 'Sonido al terminar: apagado'); sb.title = sb.getAttribute('aria-label');
  if ($('p-awake')) $('p-awake').checked = !!P.awake;
  document.querySelectorAll('[data-ppre]').forEach(b => { const x = PRESETS[+b.dataset.ppre]; b.setAttribute('aria-pressed', x.mode === P.mode && x.min * 60 === P.dur ? 'true' : 'false'); });
  const n = pCount(), dn = $('p-done');
  const want = P.done === 'enfoque' ? 'e' + n : P.done === 'descanso' ? 'd' : '';
  if (dn.dataset.k !== want) {
    dn.dataset.k = want;
    if (P.done === 'enfoque') { const big = n % 4 === 0; dn.innerHTML = '<div class="note"><p><b>Terminó tu bloque de enfoque.</b> ' + (big ? 'Llevas ' + n + ' hoy: toca un descanso largo.' : 'Toca descansar un poco.') + '</p><button type="button" data-pnext="descanso" data-min="' + (big ? 15 : 5) + '">Descanso de ' + (big ? 15 : 5) + ' min</button></div>'; }
    else if (P.done === 'descanso') { const f = Math.min(60, Math.max(1, P.focus || 25)); dn.innerHTML = '<div class="note"><p><b>Terminó el descanso.</b></p><button type="button" data-pnext="enfoque" data-min="' + f + '">Volver a enfocar ' + f + ' min</button></div>'; }
    else dn.innerHTML = '';
  }
  $('p-today').textContent = 'Hoy: ' + n + (n === 1 ? ' bloque de enfoque terminado' : ' bloques de enfoque terminados');
}
function pChip() {
  const b = $('pomobtn'); if (!b) return;
  const run = pRun(), s = pLeft(), paused = !run && !P.done && s > 0 && s < P.dur;
  b.classList.toggle('run', run); b.classList.toggle('paused', paused); b.classList.toggle('done', !!P.done);
  b.querySelector('span').textContent = run || paused ? pFmt(s) : P.done ? 'Terminó' : '';
  b.setAttribute('aria-label', run ? 'Reloj de enfoque: quedan ' + pFmt(s) : paused ? 'Reloj de enfoque en pausa: ' + pFmt(s) : 'Reloj de enfoque');
  document.title = run ? pFmt(s) + ' · ' + (P.mode === 'descanso' ? 'Descanso' : 'Enfoque') : P.done ? 'Terminó · Mi Centro' : 'Mi Centro';
}
function pAngle(e) {
  const r = $('p-dial').getBoundingClientRect(), x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
  let a = Math.atan2(x, -y) * 180 / Math.PI; if (a < 0) a += 360; return a;
}
let pDrag = false;
document.addEventListener('pointerdown', e => {
  const d = e.target.closest('#p-dial'); if (!d || pRun()) return;
  pDrag = true; try { d.setPointerCapture(e.pointerId); } catch (er) {}
  let m = Math.round(pAngle(e) / 6); if (m === 0) m = P.dur > 1800 ? 60 : 1; pDial(m); e.preventDefault();
});
document.addEventListener('pointermove', e => {
  if (!pDrag || !e.target.closest('#p-dial')) return;
  let m = Math.round(pAngle(e) / 6); if (m === 0) m = P.dur > 1800 ? 60 : 1; pDial(m);
});
const pUp = () => { if (pDrag) { pDrag = false; pArm(); } };
document.addEventListener('pointerup', pUp); document.addEventListener('pointercancel', pUp);
document.addEventListener('keydown', e => {
  if (!e.target.closest || !e.target.closest('#p-dial')) return;
  const k = {ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1}[e.key]; if (k) { e.preventDefault(); pAdjust(k); }
});
document.addEventListener('click', e => {
  const t = e.target.closest('#p-go,#p-reset,#p-snd,[data-padj],[data-ppre],[data-pnext],#pomobtn'); if (!t) return;
  if (t.id === 'pomobtn') { location.hash = '#enfoque'; return; }
  if (t.id === 'p-go') pToggle();
  else if (t.id === 'p-reset') pReset();
  else if (t.id === 'p-snd') { P.sound = !P.sound; pSave(); if (P.sound) pBeep(1); pDraw(); }
  else if (t.dataset.padj) pAdjust(+t.dataset.padj);
  else if (t.dataset.ppre) { const x = PRESETS[+t.dataset.ppre]; pSet(x.mode, x.min); }
  else if (t.dataset.pnext) { pAudio(); pSet(t.dataset.pnext, +t.dataset.min); pToggle(); }
});
document.addEventListener('change', e => { if (e.target.id === 'p-awake') { P.awake = e.target.checked; pSave(); pWake(); } });
document.addEventListener('visibilitychange', () => { pTick(); pWake(); });
addEventListener('storage', e => { if (e.key === PKEY) { try { P = Object.assign(P, JSON.parse(e.newValue || '{}')); } catch (er) {} pArm(); } });

/* ---------- Arranque ---------- */
showSyncAge(); route(); pArm();
if (!CLIENT_ID) notice(explain({code: 'no_client'}));
else if (!tokenOk()) notice(explain({code: S.files.length ? 'expired' : 'login'}));
else if (!ROOT) chooseFolder();
else sync();

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
