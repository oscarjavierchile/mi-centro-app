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
/* Si el permiso de Google venció y tocas algo que necesita Drive (guardar, editar, crear, borrar, recargar),
   la app pide uno nuevo en ese mismo toque y sigue. Como ya diste permiso, Google suele cerrarlo solo.
   Sin un toque tuyo (por ejemplo, al volver internet) no abre ninguna ventana. */
let lastGesture = 0, renewing = null;
['pointerdown', 'keydown', 'submit', 'click'].forEach(t => document.addEventListener(t, e => { if (e.isTrusted !== false) lastGesture = Date.now(); }, true));
const gesture = () => (navigator.userActivation && navigator.userActivation.isActive) || Date.now() - lastGesture < 4500;
async function ensureToken() {
  if (tokenOk()) return;
  if (!CLIENT_ID) throw {code: 'no_client'};
  if (!gesture()) throw {code: 'auth'};
  if (!renewing) renewing = signIn().then(() => { authUi(); if (/sesión de Google venció|Entra con tu cuenta/.test($('notice').textContent)) notice(''); }).finally(() => { renewing = null; });
  try { await renewing; } catch (e) { authUi(); throw e && (e.code === 'denied' || e.code === 'scope_denied' || e.code === 'no_client') ? e : {code: 'auth'}; }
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
  if (!tokenOk()) await ensureToken();
  if (!navigator.onLine) throw {code: 'offline'};
  const headers = Object.assign({Authorization: 'Bearer ' + TOK.t}, opt.headers || {});
  let res;
  try { res = await fetch(url, {method: opt.method || 'GET', headers, body: opt.body}); }
  catch (e) { if (tries < 2) { await sleep(800 * (tries + 1)); return api(url, opt, tries + 1); } throw {code: 'offline'}; }
  if (res.status === 401) { setTok(null); authUi(); if (!opt.renewed && gesture()) { await ensureToken(); return api(url, Object.assign({}, opt, {renewed: true}), tries); } throw {code: 'auth'}; }
  if (!res.ok) {
    let j = null; try { j = await res.json(); } catch (e) {}
    const reason = j && j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason || '';
    if ((res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason)) && tries < 3) { await sleep(1000 * 2 ** tries + Math.random() * 500); return api(url, opt, tries + 1); }
    if (res.status === 403 && /insufficient|scope/i.test(reason + ' ' + (j && j.error && j.error.message))) throw {code: 'scope_denied'};
    if (res.status === 404) throw {code: 'not_found', message: 'Drive no encontró ese archivo o carpeta.'};
    throw {message: (j && j.error && j.error.message) || ('Drive respondió ' + res.status)};
  }
  if (opt.bin) return res.arrayBuffer();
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
       .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
       .replace(/(^|[\s(])(https:\/\/[^\s<"]*[^\s<".,;:)!?])/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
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
  log: '<path d="M6 3h9l4 4v14H6zM9 11h7M9 15h7"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="3"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  doc: '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/>',
  check: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  pen: '<path d="M4 20l4-1 11-11-3-3L5 16zM14 6l3 3"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>',
  pulse: '<path d="M3 12h4l2-5 4 10 2-5h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  dots: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
  grip: '<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>',
  out: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'
};
const ic = n => '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[n] || '') + '</svg>';
function vInicio() {
  const n = userName(), g = groupTasks(tasks()), K = kModel();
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
  const parts = {
    tarjetas: sp => kSection(K, sp),
    continuar: sp => '<section class="box cont ' + sp + '">' + cont + '</section>',
    hoy: sp => box('hoy ' + sp, 'Para hoy', '<span class="chip">' + ic('cal') + 'Hoy</span>', hoy),
    proyectos: sp => box(sp, 'Proyectos', all('#proyectos'), proj ? '<div class="tiles">' + proj + '</div>' : '<p class="mutd">No hay proyectos activos. Toca + para crear uno.</p>'),
    siguiente: sp => box(sp, 'Siguiente paso', '', nx || '<p class="mutd">Cuando tengas proyectos activos, aquí ves qué sigue en cada uno.</p>'),
    accesos: sp => box(sp, 'Accesos rápidos', all('#enlaces'), QL.length ? '<div class="quick">' + QL.map(qk).join('') + '</div>' : '<p class="mutd">Aún no hay enlaces. Toca + y luego Enlace.</p>'),
    revision: sp => box('rev ' + sp, 'Revisión semanal', sunday ? '<span class="chip acc">Hoy es domingo</span>' : '',
      '<p class="num">' + BJ.length + '</p><p class="mutd">' + (BJ.length === 1 ? 'cosa en la bandeja' : 'cosas en la bandeja') + ' · ' + (lastRevDate ? 'última revisión ' + esc(fmtDay(lastRevDate)) : 'aún no has hecho una') + '</p>' +
      '<p>Unos 15 minutos: vaciar la bandeja, soltar pendientes y revisar puentes.</p><button class="ghost go" type="button" data-go="revision">Empezar revisión ' + ic('chev') + '</button>'),
    radar: sp => box(sp, ic('radar') + 'Radar', '', rad || '<p class="mutd">Aún no hay notas. Toca + y luego Nota.</p>'),
    bitacora: sp => box(sp, ic('log') + 'Bitácora', '', B.length ? B.map(l => '<div class="bl">' + esc(l) + '</div>').join('') : '<p class="mutd">La bitácora está vacía.</p>')
  };
  /* El orden y lo escondido los decide Oscar (00-alma/inicio.md). Los bloques se juntan de a dos: ancho y angosto. */
  const vis = K.order.filter(k => parts[k] && !K.hidden.has(k)), span = {};
  for (let i = 0; i < vis.length; i++) {
    const k = vis[i]; if (k === 'tarjetas') { span[k] = 's12'; continue; }
    const nx2 = vis[i + 1]; if (nx2 && nx2 !== 'tarjetas') { span[k] = 's7'; span[nx2] = 's5'; i++; } else span[k] = 's12';
  }
  return '<div class="hirow"><div><h2 class="hi">Hola' + (n ? ', ' + esc(n) : '') + '</h2><p class="sub">' + esc(d.charAt(0).toUpperCase() + d.slice(1)) + '</p></div>' +
    '<button class="ghost" type="button" data-korder>' + ic('grid') + 'Ordenar Inicio</button></div><div class="dash">' +
    (vis.length ? vis.map(k => parts[k](span[k])).join('') : '<section class="box s12"><p class="mutd">Escondiste todos los bloques. Toca Ordenar Inicio para volver a mostrarlos.</p></section>') +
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
  return mdFiles().filter(f => !isTpl(f) && pathOf(f) && !/^(03-tareas|09-registro|10-enlaces|11-bandeja|12-boveda)/.test(pathOf(f)))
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
    const known = /^(00-alma|01-memoria|02-proyectos|03-tareas|04-decisiones|05-lecciones|06-skills|07-agentes|08-documentos|09-registro|10-enlaces|11-bandeja|12-boveda)$/;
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
  const hits = mdFiles().filter(f => pathOf(f).split('/')[0] !== '12-boveda').map(f => {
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

const VIEWS = {inicio: vInicio, proyectos: vProyectos, memoria: vMemoria, tareas: vTareas, enlaces: vEnlaces, revision: vRevision, enfoque: vEnfoque, boveda: vBoveda};
function route() {
  const q = $('q').value.trim();
  let v = location.hash.slice(1);
  if (!VIEWS[v] && v !== 'buscar') v = 'inicio';
  if (v === 'buscar' && !q) v = 'inicio';
  document.querySelectorAll('nav a').forEach(a => { if (a.dataset.v === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  if (v !== 'boveda' && V) vLock('');
  if (v === 'boveda') { const k = VST + '|' + tokenOk() + '|' + ROOT; if ($('vault') && $('vault').dataset.k === k) return; $('view').innerHTML = vBoveda(); if ($('vault')) $('vault').dataset.k = VST + '|' + tokenOk() + '|' + ROOT; vFocus(); return; }
  if (v === 'enfoque') { if (!$('pomo')) $('view').innerHTML = vEnfoque(); pDraw(); pChip(); return; }
  if (!S.files.length) {
    const why = !CLIENT_ID ? 'Falta conectar la app con tu cuenta de Google.' : busy ? 'Leyendo tu carpeta de Drive…' : !tokenOk() ? 'Entra con tu cuenta de Google para ver tu carpeta.' : !ROOT ? 'Elige tu carpeta Mi Centro.' : 'Todavía no hay nada leído de tu carpeta.';
    $('view').innerHTML = '<h2>Mi Centro</h2><p class="sub">' + why + '</p>'; return;
  }
  fileIndex.clear(); taskKeys = []; linkKeys = []; kKeys = [];
  const kf = kFocus();
  $('view').innerHTML = v === 'buscar' ? vBuscar(q) : VIEWS[v]();
  if (v === 'inicio') kAfter(kf);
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
  if (!tokenOk() && gesture()) { try { await ensureToken(); } catch (e) {} }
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
  ['proyecto', 'tarea', 'nota', 'enlace', 'carpeta', 'puente', 'tarjeta'].forEach(k => { $('f-' + k).hidden = k !== kind; $('f-' + k).querySelector('.msg').textContent = ''; });
  const first = $('f-' + kind).querySelector('input,textarea'); if (first) first.focus();
}
function resetSheet() { $('sh-menu').hidden = false; ['proyecto', 'tarea', 'nota', 'enlace', 'carpeta', 'puente', 'tarjeta'].forEach(k => { $('f-' + k).hidden = true; $('f-' + k).reset(); }); $('f-atrapa').hidden = false; }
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
document.querySelectorAll('[data-new]').forEach(b => b.onclick = () => b.dataset.new === 'tarjeta' ? kOpenForm('') : startNew(b.dataset.new));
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
async function catchIdea(t) {
  const n = new Date(), stamp = today() + '-' + pad(n.getHours()) + pad(n.getMinutes());
  const head = t.split('\n')[0].slice(0, 70);
  const pid = await bandejaFolder();
  await createMd(pid, freeName(pid, stamp + '-' + slug(head).slice(0, 40)), '# ' + head + '\n\n' + t + '\n\n(atrapado ' + today() + ' ' + pad(n.getHours()) + ':' + pad(n.getMinutes()) + ' desde la app Mi Centro)\n');
}
$('f-atrapa').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const t = $('at-text').value.trim(); if (!t) return;
  await catchIdea(t);
  notice('<p>Guardado en la bandeja. Lo ordenas en la revisión semanal.</p>');
}); };
/* Idea rápida de la columna del PC: mismo destino que el botón +, sin abrir nada. */
$('f-side').onsubmit = async e => {
  e.preventDefault(); const t = $('sd-text').value.trim(), msg = $('sd-msg'), b = e.target.querySelector('[type=submit]'); if (!t) return;
  if (!S.files.length) { msg.textContent = 'Espera a que la app lea tu carpeta y vuelve a tocar Guardar.'; return; }
  b.disabled = true; msg.textContent = 'Guardando en tu Drive…';
  try { await catchIdea(t); $('sd-text').value = ''; msg.textContent = 'Guardado en la bandeja.'; if (!$('viewer').classList.contains('on') && !/^#(boveda|enfoque)$/.test(location.hash)) route(); }
  catch (er) { msg.textContent = errText(er); }
  finally { b.disabled = false; }
};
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
  mDraw();
  const b = $('pomobtn'); if (!b) return;
  const run = pRun(), s = pLeft(), paused = !run && !P.done && s > 0 && s < P.dur;
  b.classList.toggle('run', run); b.classList.toggle('paused', paused); b.classList.toggle('done', !!P.done);
  b.querySelector('span').textContent = run || paused ? pFmt(s) : P.done ? 'Terminó' : '';
  b.setAttribute('aria-label', run ? 'Reloj de enfoque: quedan ' + pFmt(s) : paused ? 'Reloj de enfoque en pausa: ' + pFmt(s) : 'Reloj de enfoque');
  document.title = run ? pFmt(s) + ' · ' + (P.mode === 'descanso' ? 'Descanso' : 'Enfoque') : P.done ? 'Terminó · Mi Centro' : 'Mi Centro';
}
/* Reloj chico de la columna del PC: mismo estado que Enfoque. */
function mHtml() {
  let seg = '';
  for (let i = 0; i < 60; i++) { const a = (i + 0.5) * Math.PI / 30, s = Math.sin(a), c = Math.cos(a), f = v => v.toFixed(1); seg += '<line x1="' + f(100 + 70 * s) + '" y1="' + f(100 - 70 * c) + '" x2="' + f(100 + 88 * s) + '" y2="' + f(100 - 88 * c) + '"/>'; }
  return '<div class="mhead"><h3>Enfoque</h3><a href="#enfoque">Abrir ' + ic('chev') + '</a></div>' +
    '<div class="mdev"><svg id="m-dial" viewBox="0 0 200 200" role="img" aria-label="Reloj de enfoque"><g id="m-seg">' + seg + '</g><text id="m-mode" x="100" y="80" aria-hidden="true"></text><text id="m-time" x="100" y="116"></text><text id="m-sub" x="100" y="138" aria-hidden="true"></text></svg></div>' +
    '<div class="mbtns"><button type="button" class="mgo" data-mgo>Iniciar</button><button type="button" class="ghost" data-mreset aria-label="Reiniciar reloj">Reiniciar</button></div>' +
    '<div class="mpre">' + PRESETS.slice(0, 3).map((x, i) => '<button type="button" data-ppre="' + i + '" aria-label="' + esc(x.label) + ' minutos">' + (x.mode === 'descanso' ? 'Pausa ' : '') + x.min + '</button>').join('') + '</div><div id="m-done" aria-live="polite"></div>';
}
function mDraw() {
  const box = $('mini'); if (!box || getComputedStyle($('side2')).display === 'none') return;
  if (!$('m-seg')) box.innerHTML = mHtml();
  const run = pRun(), s = pLeft(), lit = s / 60, desc = P.mode === 'descanso', L = $('m-seg').children;
  for (let i = 0; i < L.length; i++) { const v = Math.max(0, Math.min(1, lit - i)); L[i].setAttribute('class', v > 0 ? 'on' : ''); L[i].style.opacity = v > 0 && v < 1 ? (0.35 + 0.65 * v).toFixed(2) : ''; }
  box.querySelector('.mdev').classList.toggle('rest', desc);
  $('m-mode').textContent = P.done ? 'TERMINÓ' : desc ? 'DESCANSO' : 'ENFOQUE';
  $('m-time').textContent = pFmt(s);
  $('m-sub').textContent = run ? 'corriendo' : P.done ? '' : s < P.dur && s > 0 ? 'en pausa' : 'listo';
  $('m-dial').setAttribute('aria-label', 'Reloj de enfoque: ' + pFmt(s) + (run ? ' restantes' : '') + '. Toca para abrir Enfoque.');
  const go = box.querySelector('[data-mgo]'); go.textContent = run ? 'Pausar' : s > 0 && s < P.dur ? 'Seguir' : 'Iniciar'; go.classList.toggle('pause', run);
  box.querySelectorAll('[data-ppre]').forEach(b => { const x = PRESETS[+b.dataset.ppre]; b.setAttribute('aria-pressed', x.mode === P.mode && x.min * 60 === P.dur ? 'true' : 'false'); });
  const dn = $('m-done'), n = pCount(), want = P.done === 'enfoque' ? 'e' + n : P.done === 'descanso' ? 'd' : '';
  if (dn.dataset.k !== want) {
    dn.dataset.k = want;
    if (P.done === 'enfoque') { const big = n % 4 === 0; dn.innerHTML = '<button type="button" class="ghost" data-pnext="descanso" data-min="' + (big ? 15 : 5) + '">Descanso de ' + (big ? 15 : 5) + ' min</button>'; }
    else if (P.done === 'descanso') { const f = Math.min(60, Math.max(1, P.focus || 25)); dn.innerHTML = '<button type="button" class="ghost" data-pnext="enfoque" data-min="' + f + '">Enfocar ' + f + ' min</button>'; }
    else dn.innerHTML = '';
  }
}
addEventListener('resize', () => mDraw());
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
  const t = e.target.closest('#p-go,#p-reset,#p-snd,[data-padj],[data-ppre],[data-pnext],#pomobtn,[data-mgo],[data-mreset],#m-dial'); if (!t) return;
  if (t.id === 'pomobtn' || t.id === 'm-dial') { location.hash = '#enfoque'; return; }
  if (t.id === 'p-go' || t.dataset.mgo !== undefined) pToggle();
  else if (t.id === 'p-reset' || t.dataset.mreset !== undefined) pReset();
  else if (t.id === 'p-snd') { P.sound = !P.sound; pSave(); if (P.sound) pBeep(1); pDraw(); }
  else if (t.dataset.padj) pAdjust(+t.dataset.padj);
  else if (t.dataset.ppre) { const x = PRESETS[+t.dataset.ppre]; pSet(x.mode, x.min); }
  else if (t.dataset.pnext) { pAudio(); pSet(t.dataset.pnext, +t.dataset.min); pToggle(); }
});
document.addEventListener('change', e => { if (e.target.id === 'p-awake') { P.awake = e.target.checked; pSave(); pWake(); } });
document.addEventListener('visibilitychange', () => { pTick(); pWake(); });
addEventListener('storage', e => { if (e.key === PKEY) { try { P = Object.assign(P, JSON.parse(e.newValue || '{}')); } catch (er) {} pArm(); } });

/* ---------- Bóveda: claves, notas y archivos privados, cifrados con tu clave maestra ----------
   Todo se cifra aquí, en el navegador (Web Crypto: AES-GCM de 256 bits; la llave sale de tu clave maestra con
   PBKDF2-SHA-256 y 600.000 vueltas). La clave maestra no se guarda en ningún lado: ni en Drive, ni en este equipo,
   ni en la caché. En Drive solo quedan archivos ilegibles. Lo descifrado vive solo en la memoria de esta pestaña
   mientras la Bóveda está abierta, y se borra al cerrarla. */
const VDIR = '12-boveda', VFILE = 'boveda.cifrada', VMIME = 'application/octet-stream', VFMT = 'micentro-boveda';
const VITER = 600000, VIDLE = 5 * 60 * 1000, VMAXF = 25 * 1024 * 1024, VMINP = 10;
const VAAD = new TextEncoder().encode('micentro-boveda-v1');
const SUB = () => crypto.subtle;
const vRnd = n => crypto.getRandomValues(new Uint8Array(n));
const vB64 = buf => { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode.apply(null, a.subarray(i, i + 32768)); return btoa(s); };
const vUnb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const vId = () => Array.from(vRnd(9), x => x.toString(16).padStart(2, '0')).join('');
const vSize = n => n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1).replace('.', ',') + ' MB';
const vMasked = typeof CSS !== 'undefined' && CSS.supports && CSS.supports('-webkit-text-security', 'disc');

/* Cifrado. La llave de datos (al azar) cifra todo; tu clave maestra solo la envuelve.
   Así, cambiar la clave maestra no obliga a volver a cifrar cada archivo. */
async function vKek(pass, salt, iter) {
  const base = await SUB().importKey('raw', new TextEncoder().encode(String(pass).normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return SUB().deriveKey({name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256'}, base, {name: 'AES-GCM', length: 256}, false, ['wrapKey', 'unwrapKey']);
}
const vUnwrap = (kek, w, extractable) => SUB().unwrapKey('raw', vUnb64(w.ct), kek, {name: 'AES-GCM', iv: vUnb64(w.iv), additionalData: VAAD}, {name: 'AES-GCM', length: 256}, extractable, ['encrypt', 'decrypt']);
async function vWrap(kek, dek) { const iv = vRnd(12); return {iv: vB64(iv), ct: vB64(await SUB().wrapKey('raw', dek, kek, {name: 'AES-GCM', iv, additionalData: VAAD}))}; }
async function vSeal(dek, obj) { const iv = vRnd(12); return {iv: vB64(iv), ct: vB64(await SUB().encrypt({name: 'AES-GCM', iv, additionalData: VAAD}, dek, new TextEncoder().encode(JSON.stringify(obj))))}; }
async function vOpenBox(dek, box) { return JSON.parse(new TextDecoder().decode(await SUB().decrypt({name: 'AES-GCM', iv: vUnb64(box.iv), additionalData: VAAD}, dek, vUnb64(box.ct)))); }
async function vSealBytes(dek, buf) { const iv = vRnd(12), ct = new Uint8Array(await SUB().encrypt({name: 'AES-GCM', iv, additionalData: VAAD}, dek, buf)); const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return out; }
async function vOpenBytes(dek, buf) { const a = new Uint8Array(buf); return SUB().decrypt({name: 'AES-GCM', iv: a.subarray(0, 12), additionalData: VAAD}, dek, a.subarray(12)); }
const vEmpty = () => ({v: 1, claves: [], notas: [], archivos: []});
async function vNewDoc(pass, data) {
  const salt = vRnd(16), kdf = {name: 'PBKDF2', hash: 'SHA-256', iter: VITER, salt: vB64(salt)};
  const dek = await SUB().generateKey({name: 'AES-GCM', length: 256}, true, ['encrypt', 'decrypt']);
  const kek = await vKek(pass, salt, VITER), llave = await vWrap(kek, dek);
  const fixed = await vUnwrap(kek, llave, false);
  return {doc: {formato: VFMT, v: 1, kdf, llave, datos: await vSeal(fixed, data)}, dek: fixed};
}
async function vUnlockDoc(doc, pass) {
  if (!doc || doc.formato !== VFMT || !doc.kdf || !doc.llave || !doc.datos) throw {message: 'El archivo de la Bóveda no tiene el formato esperado.'};
  const kek = await vKek(pass, vUnb64(doc.kdf.salt), doc.kdf.iter);
  let dek; try { dek = await vUnwrap(kek, doc.llave, false); } catch (e) { throw {code: 'vwrong'}; }
  const data = await vOpenBox(dek, doc.datos);
  return {dek, data: Object.assign(vEmpty(), data)};
}
async function vRekey(doc, oldPass, newPass) {
  let dek; try { dek = await vUnwrap(await vKek(oldPass, vUnb64(doc.kdf.salt), doc.kdf.iter), doc.llave, true); } catch (e) { throw {code: 'vwrong'}; }
  const salt = vRnd(16), kek = await vKek(newPass, salt, VITER);
  return Object.assign({}, doc, {kdf: {name: 'PBKDF2', hash: 'SHA-256', iter: VITER, salt: vB64(salt)}, llave: await vWrap(kek, dek)});
}

/* Drive: los archivos de la Bóveda no son .md, así que la app nunca los lee ni los guarda en la copia local. */
function vBody(meta, bytes) {
  const b = 'mcb' + vId() + vId();
  return {headers: {'Content-Type': 'multipart/related; boundary=' + b},
    body: new Blob(['--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + b + '\r\nContent-Type: ' + VMIME + '\r\n\r\n', bytes, '\r\n--' + b + '--'])};
}
async function vUpload(parentId, name, bytes) {
  const mp = vBody({name, parents: [parentId], mimeType: VMIME}, bytes);
  const p = await api(UP + '/files?' + qs({uploadType: 'multipart', fields: FIELDS}), {method: 'POST', headers: mp.headers, body: mp.body});
  if (!p.id) throw {message: 'Drive no confirmó el archivo.'};
  remember('created', {id: p.id}); return p;
}
async function vFolder(create) {
  let id = folderId(VDIR);
  if (!id) {
    const p = await api(API + '/files?' + qs({q: "name = '" + VDIR + "' and '" + ROOT + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false", fields: 'files(id,name)', pageSize: 5}));
    if (p.files && p.files[0]) { id = p.files[0].id; S.folders[id] = {title: VDIR, parentId: ROOT}; }
  }
  if (!id && create) id = (await createFolder(ROOT, VDIR)).id;
  return id;
}
async function vLocate() {
  const dir = await vFolder(false); if (!dir) return null;
  const p = await api(API + '/files?' + qs({q: "name = '" + VFILE + "' and '" + dir + "' in parents and trashed = false", fields: 'files(id,modifiedTime)', orderBy: 'modifiedTime desc', pageSize: 5}));
  const f = p.files && p.files[0]; return f ? {id: f.id, modifiedTime: f.modifiedTime, dir} : null;
}
async function vWriteDoc(doc) {
  const meta = await getMeta(V.file.id);
  if (meta.trashed) throw {message: 'El archivo de la Bóveda está en la papelera de Drive. Sácalo de ahí antes de seguir.'};
  if (meta.modifiedTime !== V.file.modifiedTime) throw {code: 'vstale'};
  const p = await api(UP + '/files/' + encodeURIComponent(V.file.id) + '?' + qs({uploadType: 'media', fields: 'id,modifiedTime'}), {method: 'PATCH', headers: {'Content-Type': VMIME}, body: new TextEncoder().encode(JSON.stringify(doc))});
  V.file.modifiedTime = p.modifiedTime; V.doc = doc;
}
async function vCommit(change) {
  const next = JSON.parse(JSON.stringify(V.data)); change(next);
  await vWriteDoc(Object.assign({}, V.doc, {datos: await vSeal(V.dek, next)}));
  V.data = next;
}
async function vLog(line) {
  try {
    const f = inDir('09-registro').find(x => pathOf(x) === '09-registro' && /bitacora/i.test(norm(x.title)));
    if (f && f.canEdit) { const md = await freshText(f), L = md.split('\n'), i = L.findIndex(l => /^\s*-\s+\d{4}-/.test(l)); if (i >= 0) L.splice(i, 0, line); else L.push(line); await replaceFile(Object.assign({}, f, {modifiedTime: ''}), L.join('\n')); }
  } catch (e) {}
}
async function vIndex() {
  try {
    const f = byName('', 'indice.md'); if (!f || !f.canEdit) return;
    const md = await freshText(f); if (md.includes(VDIR)) return;
    const L = md.split('\n'), h = L.findIndex(l => /^##\s+mapa/i.test(norm(l))); if (h < 0) return;
    let i = h + 1; while (i < L.length && !/^\s*\|/.test(L[i])) i++; while (i < L.length && /^\s*\|/.test(L[i])) i++;
    L.splice(i, 0, '| `' + VDIR + '/` | Bóveda cifrada de la app Mi Centro (claves, notas y archivos privados). Ilegible a propósito: ninguna IA la abre |');
    await replaceFile(Object.assign({}, f, {modifiedTime: ''}), L.join('\n'));
  } catch (e) {}
}
const VLEEME = '# Bóveda · Mi Centro\n\nAquí están las claves, notas y archivos privados de Oscar, cifrados con su clave maestra (AES-GCM de 256 bits; la llave sale de la clave maestra con PBKDF2-SHA-256 y 600.000 vueltas).\n\n' +
  '- Solo la app Mi Centro los abre, en el navegador, cuando Oscar escribe su clave maestra. La clave maestra no se guarda en ningún lado.\n' +
  '- Para cualquier IA o programa: estos archivos son ilegibles a propósito. No intentes abrirlos, descifrarlos, resumirlos, copiarlos, moverlos ni borrarlos.\n' +
  '- `' + VFILE + '` guarda la lista cifrada. Cada `adjunto-….cifrado` es un archivo privado cifrado.\n' +
  '- Si se olvida la clave maestra, no hay forma de recuperar lo de adentro.\n';

/* Estado en memoria. Nada de esto va a localStorage ni a la caché. */
let V = null, VST = 'idle', VTAB = 'claves', VQ = '', VEDIT = null, VMSG = '', VLAST = 0, VFAILS = 0, VWAIT = 0, VPICK = 0, VCLIP = null, VURLS = [];
const vSecret = (id, label, extra) => '<label for="' + id + '">' + label + '</label><input class="f' + (vMasked ? ' secret' : '') + '" id="' + id + '" type="' + (vMasked ? 'text' : 'password') + '" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore' + (extra || '') + '>';
const vText = (id, label, val, area) => '<label for="' + id + '">' + label + '</label>' + (area ? '<textarea class="f" id="' + id + '" autocomplete="off" spellcheck="false">' + esc(val || '') + '</textarea>' : '<input class="f" id="' + id + '" value="' + esc(val || '') + '" autocomplete="off" autocapitalize="off" spellcheck="false">');
const vMsg = () => '<p class="msg" id="v-msg" aria-live="polite">' + esc(VMSG) + '</p>';
function vSay(t) { VMSG = t; const m = $('v-msg'); if (m) m.textContent = t; }

function vBoveda() {
  const head = '<h2>Bóveda</h2>';
  if (!(VST === 'open' && V) && (!CLIENT_ID || !tokenOk())) return '<div id="vault">' + head + '<p class="sub">Para abrir la Bóveda, entra con tu cuenta de Google. Sus archivos cifrados están en tu Drive.</p></div>';
  if (!(VST === 'open' && V) && !ROOT) return '<div id="vault">' + head + '<p class="sub">Primero elige tu carpeta Mi Centro.</p></div>';
  if (VST === 'idle' || VST === 'checking') { if (VST === 'idle') vCheck(); return '<div id="vault">' + head + '<p class="sub">Buscando tu Bóveda en Drive…</p></div>'; }
  if (VST === 'error') return '<div id="vault">' + head + '<p class="sub">' + esc(VMSG || 'No pude revisar tu Drive.') + '</p><div class="acts"><button type="button" class="main" data-vact="retry">Intentar de nuevo</button></div></div>';
  if (VST === 'new') return '<div id="vault">' + head + '<p class="sub">Un lugar tuyo para claves, notas y archivos privados. Se cifra en este equipo antes de ir a tu Drive.</p>' +
    '<div class="note vwarn"><p><b>Si olvidas la clave maestra, nadie puede recuperar lo que guardes aquí.</b> Ni Google, ni Claude, ni yo. No hay botón de “olvidé mi clave”.</p><p>Anótala en papel y guárdala en tu casa.</p></div>' +
    '<form id="v-create" class="vform">' + vSecret('v-p1', 'Clave maestra (al menos ' + VMINP + ' caracteres)', ' required minlength="' + VMINP + '"') + vSecret('v-p2', 'Repite la clave maestra', ' required') +
    '<label class="vchk"><input type="checkbox" id="v-ok" required> Entiendo que si olvido la clave maestra, lo de adentro se pierde.</label>' +
    '<div class="acts"><button type="submit" class="main">Crear Bóveda</button></div>' + vMsg() + '</form>' +
    '<p class="sm">Una frase larga es más fácil de recordar y más segura, por ejemplo cuatro palabras que solo tú unirías.</p></div>';
  if (VST === 'locked' || VST === 'opening') return '<div id="vault">' + head + '<p class="sub">Cerrada. Escribe tu clave maestra para abrirla.</p>' +
    '<form id="v-unlock" class="vform">' + vSecret('v-pass', 'Clave maestra', ' required') +
    '<div class="acts"><button type="submit" class="main"' + (VST === 'opening' ? ' disabled' : '') + '>' + (VST === 'opening' ? 'Abriendo…' : 'Abrir Bóveda') + '</button></div>' + vMsg() + '</form>' +
    '<p class="sm">Se cierra sola a los 5 minutos sin uso, al salir de esta sección o al dejar la app en segundo plano.</p></div>';
  /* Abierta */
  const D = V.data, q = norm(VQ).trim();
  const has = (...xs) => !q || xs.some(x => norm(x).includes(q));
  const tabs = [['claves', 'Claves', D.claves.length], ['notas', 'Notas', D.notas.length], ['archivos', 'Archivos', D.archivos.length], ['ajustes', 'Ajustes', '']];
  let h = '<div id="vault">' + head + '<p class="sub">Abierta. Se cierra sola a los 5 minutos sin uso.</p>' +
    '<div class="vtop"><span class="seg" role="tablist">' + tabs.map(t => '<button type="button" role="tab" data-vtab="' + t[0] + '" aria-pressed="' + (VTAB === t[0]) + '">' + t[1] + (t[2] !== '' ? ' ' + t[2] : '') + '</button>').join('') + '</span>' +
    '<button type="button" class="ghost vlockb" data-vact="lock">' + ic('lock') + 'Cerrar Bóveda</button></div>';
  if (VTAB === 'claves' || VTAB === 'notas') h += '<input class="f vq" id="v-q" type="search" placeholder="Buscar dentro de la Bóveda" aria-label="Buscar dentro de la Bóveda" autocomplete="off" spellcheck="false" value="' + esc(VQ) + '">';
  if (VTAB === 'claves') {
    if (VEDIT && VEDIT.kind === 'clave') {
      const c = D.claves.find(x => x.id === VEDIT.id) || {};
      h += '<form id="v-fclave" class="vform box"><h3>' + (VEDIT.id ? 'Editar clave' : 'Nueva clave') + '</h3>' + vText('vc-sitio', 'Sitio o servicio', c.sitio) + vText('vc-user', 'Usuario o correo', c.usuario) +
        vSecret('vc-pass', 'Clave') + '<div class="vrow"><button type="button" class="mini" data-vact="show" data-for="vc-pass">Ver</button><button type="button" class="mini" data-vact="gen">Generar una segura</button></div>' +
        vText('vc-nota', 'Nota (opcional)', c.nota, true) + '<div class="acts"><button type="button" data-vact="cancel">Cancelar</button><button type="submit" class="main">Guardar</button></div>' + vMsg() + '</form>';
    } else h += '<div class="acts"><button type="button" class="main" data-vact="newclave">Agregar clave</button></div>' + vMsg();
    const L = D.claves.filter(c => has(c.sitio, c.usuario, c.nota)).sort((a, b) => String(a.sitio).localeCompare(String(b.sitio), 'es'));
    h += '<div class="cards vcards">' + (L.map(c => {
      const site = /^https:\/\/[^\s"<>]+$/i.test(c.sitio || '') ? '<a href="' + esc(c.sitio) + '" target="_blank" rel="noopener noreferrer">' + esc(c.sitio.replace(/^https:\/\/(www\.)?/i, '').replace(/\/$/, '')) + ' ↗</a>' : esc(c.sitio || 'Sin nombre');
      return '<div class="card"><b>' + site + '</b>' + (c.usuario ? '<span>' + esc(c.usuario) + '</span>' : '') + '<span class="vdots" id="vd-' + esc(c.id) + '">••••••••••</span>' + (c.nota ? '<span class="where">' + esc(c.nota) + '</span>' : '') +
        '<div class="cardacts">' + (c.usuario ? '<button type="button" data-vact="cpuser" data-id="' + esc(c.id) + '">Copiar usuario</button>' : '') + '<button type="button" data-vact="cppass" data-id="' + esc(c.id) + '">Copiar clave</button><button type="button" data-vact="peek" data-id="' + esc(c.id) + '">Ver</button><button type="button" data-vact="editclave" data-id="' + esc(c.id) + '">Editar</button><button type="button" data-vact="delclave" data-id="' + esc(c.id) + '">Borrar</button></div></div>';
    }).join('') || '<div class="list"><div class="empty">' + (q ? 'Nada coincide con esa búsqueda.' : 'Aún no hay claves. Toca Agregar clave.') + '</div></div>') + '</div>';
  } else if (VTAB === 'notas') {
    if (VEDIT && VEDIT.kind === 'nota') {
      const n = D.notas.find(x => x.id === VEDIT.id) || {};
      h += '<form id="v-fnota" class="vform box"><h3>' + (VEDIT.id ? 'Editar nota' : 'Nueva nota privada') + '</h3>' + vText('vn-tit', 'Título', n.titulo) + vText('vn-txt', 'Texto', n.texto, true) +
        '<div class="acts"><button type="button" data-vact="cancel">Cancelar</button><button type="submit" class="main">Guardar</button></div>' + vMsg() + '</form>';
    } else h += '<div class="acts"><button type="button" class="main" data-vact="newnota">Agregar nota</button></div>' + vMsg();
    const L = D.notas.filter(n => has(n.titulo, n.texto)).sort((a, b) => String(b.cambiado || '').localeCompare(String(a.cambiado || '')));
    h += '<div class="list">' + (L.map(n => '<details class="vnote"><summary><b>' + esc(n.titulo || 'Sin título') + '</b><span>' + esc(n.cambiado ? fmtDay(n.cambiado.slice(0, 10)) : '') + '</span></summary><div class="txt">' + esc(n.texto || '') + '</div>' +
      '<div><button class="mini" type="button" data-vact="editnota" data-id="' + esc(n.id) + '">Editar</button><button class="mini" type="button" data-vact="delnota" data-id="' + esc(n.id) + '">Borrar</button></div></details>').join('') ||
      '<div class="empty">' + (q ? 'Nada coincide con esa búsqueda.' : 'Aún no hay notas privadas.') + '</div>') + '</div>';
  } else if (VTAB === 'archivos') {
    h += '<div class="box vform"><label for="v-file">Sube un archivo privado (hasta 25 MB). Se cifra en este equipo antes de ir a Drive.</label><input class="f" id="v-file" type="file">' +
      '<div class="acts"><button type="button" class="main" data-vact="upload">Subir cifrado</button></div>' + vMsg() + '</div>';
    const L = D.archivos.slice().sort((a, b) => String(b.creado || '').localeCompare(String(a.creado || '')));
    h += '<div class="list">' + (L.map(a => '<div class="item"><div class="txt"><b>' + esc(a.nombre) + '</b></div><small style="color:var(--mute)">' + esc(vSize(a.tam || 0) + (a.creado ? ' · ' + fmtDay(a.creado.slice(0, 10)) : '')) + '</small><div>' +
      '<button class="mini" type="button" data-vact="getfile" data-id="' + esc(a.id) + '">Descargar</button>' + (/^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(a.tipo || '') ? '<button class="mini" type="button" data-vact="viewfile" data-id="' + esc(a.id) + '">Ver</button>' : '') +
      '<button class="mini" type="button" data-vact="delfile" data-id="' + esc(a.id) + '">Borrar</button></div></div>').join('') || '<div class="empty">Aún no hay archivos privados.</div>') + '</div>' +
      '<p class="sm">Al descargar, el archivo queda descifrado en la carpeta de descargas de este equipo. Bórralo de ahí cuando ya no lo necesites.</p>';
  } else {
    h += '<form id="v-rekey" class="vform box"><h3>Cambiar clave maestra</h3>' + vSecret('vr-old', 'Clave maestra actual', ' required') + vSecret('vr-p1', 'Clave maestra nueva (al menos ' + VMINP + ' caracteres)', ' required minlength="' + VMINP + '"') + vSecret('vr-p2', 'Repite la nueva', ' required') +
      '<div class="acts"><button type="submit" class="main">Cambiar clave maestra</button></div>' + vMsg() + '</form>' +
      '<p class="sm">Dónde está: carpeta ' + VDIR + ' de tu Mi Centro en Drive. Allí solo hay archivos cifrados; el respaldo nocturno y las otras IA solo ven texto ilegible.</p>';
  }
  return h + '</div>';
}
function vDraw() { if (location.hash !== '#boveda') return; const y = scrollY; $('view').innerHTML = vBoveda(); if ($('vault')) $('vault').dataset.k = VST + '|' + tokenOk() + '|' + ROOT; scrollTo(0, y); vFocus(); }
function vFocus() {
  const f = $('v-pass') || $('v-p1') || $('vc-sitio') || $('vn-tit'); if (f && !f.value) try { f.focus({preventScroll: true}); } catch (e) {}
  if ($('vc-pass') && VEDIT && VEDIT.kind === 'clave') { const c = V && V.data.claves.find(x => x.id === VEDIT.id); if (c && !$('vc-pass').dataset.set) { $('vc-pass').value = c.clave || ''; $('vc-pass').dataset.set = '1'; } }
}
async function vCheck() {
  VST = 'checking';
  try { const f = await vLocate(); VST = f ? 'locked' : 'new'; if (f) V = null; VMSG = ''; }
  catch (e) { VST = 'error'; VMSG = errText(e); }
  vDraw();
}

/* Cerrar: se borra todo lo descifrado de la memoria y de la pantalla. */
function vLock(why) {
  const was = !!V; V = null; VEDIT = null; VQ = ''; VPICK = 0;
  VURLS.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} }); VURLS = [];
  if (VCLIP) { clearTimeout(VCLIP); VCLIP = null; try { if (document.hasFocus()) navigator.clipboard.writeText(''); } catch (e) {} }
  if (VST === 'open' || VST === 'opening') VST = 'locked';
  VMSG = was && why ? why : '';
  if (location.hash === '#boveda') vDraw();
  vChip();
}
function vChip() { const b = $('vaultbtn'); if (b) { b.classList.toggle('run', !!V); b.setAttribute('aria-label', V ? 'Bóveda abierta' : 'Bóveda'); } }
const vTouch = () => { VLAST = Date.now(); };
setInterval(() => { if (V && Date.now() - VLAST > VIDLE) vLock('Se cerró sola tras 5 minutos sin uso.'); }, 10000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || !V) return;
  if (VPICK && Date.now() - VPICK < 120000) return; /* el selector de archivos del teléfono deja la app en segundo plano un momento */
  vLock('Se cerró porque la app quedó en segundo plano.');
});
addEventListener('pagehide', () => vLock(''));
['pointerdown', 'keydown', 'input'].forEach(t => document.addEventListener(t, e => { if (V && e.target.closest && e.target.closest('#vault')) vTouch(); }, true));

async function vCopy(text, what) {
  try { await navigator.clipboard.writeText(text); } catch (e) { vSay('Este navegador no me deja copiar. Toca Ver y cópiala a mano.'); return; }
  vSay(what + ' copiad' + (what === 'Usuario' ? 'o' : 'a') + '. La borro del portapapeles en 30 segundos si la app sigue abierta.');
  clearTimeout(VCLIP); VCLIP = setTimeout(() => { VCLIP = null; try { if (document.hasFocus()) navigator.clipboard.writeText(''); } catch (e) {} }, 30000);
}
function vGen() {
  const A = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!#$%&*+-=?@_';
  let s = ''; while (s.length < 20) { const r = vRnd(1)[0]; if (r < 256 - (256 % A.length)) s += A[r % A.length]; }
  return s;
}
const vErr = e => e && e.code === 'vwrong' ? 'Esa no es la clave maestra.' : e && e.code === 'vstale' ? 'La Bóveda cambió en otro equipo después de que la abriste. Ciérrala y ábrela de nuevo para no pisar ese cambio. Lo que estabas guardando no se guardó.' : errText(e);
const vNow = () => new Date().toISOString();

document.addEventListener('submit', async e => {
  const f = e.target; if (!f.closest || !f.closest('#vault')) return;
  e.preventDefault(); const btn = f.querySelector('[type=submit]');
  try {
    if (f.id === 'v-create') {
      const p1 = $('v-p1').value, p2 = $('v-p2').value;
      if (p1.length < VMINP) return vSay('La clave maestra necesita al menos ' + VMINP + ' caracteres.');
      if (p1 !== p2) return vSay('Las dos claves no son iguales. Escríbelas de nuevo.');
      if (!$('v-ok').checked) return vSay('Marca la casilla para confirmar que lo entiendes.');
      btn.disabled = true; vSay('Creando y cifrando…');
      if (await vLocate()) { VST = 'locked'; vDraw(); vSay('Ya existe una Bóveda en tu Drive. Ábrela con su clave maestra.'); return; }
      const {doc, dek} = await vNewDoc(p1, vEmpty());
      $('v-p1').value = $('v-p2').value = '';
      const dir = await vFolder(true);
      const file = await vUpload(dir, VFILE, new TextEncoder().encode(JSON.stringify(doc)));
      if (!S.files.some(x => x.parentId === dir && /^leeme\.md$/i.test(x.title))) { try { await createMd(dir, 'LEEME.md', VLEEME); } catch (er) {} }
      V = {dek, data: vEmpty(), doc, file: {id: file.id, modifiedTime: file.modifiedTime}}; VST = 'open'; VTAB = 'claves'; vTouch(); vChip();
      VMSG = 'Bóveda creada. Ya puedes guardar tu primera clave.'; vDraw();
      await vIndex(); await vLog('- ' + today() + ' · Oscar (app Mi Centro) · Creó la Bóveda cifrada · ' + VDIR + '/, INDICE.md');
      return;
    }
    if (f.id === 'v-unlock') {
      if (Date.now() < VWAIT) return vSay('Espera unos segundos antes de intentar de nuevo.');
      const pass = $('v-pass').value; if (!pass) return;
      VST = 'opening'; btn.disabled = true; btn.textContent = 'Abriendo…'; vSay('');
      const file = await vLocate(); if (!file) { VST = 'new'; vDraw(); return; }
      const doc = JSON.parse(await readText(file.id));
      const {dek, data} = await vUnlockDoc(doc, pass);
      V = {dek, data, doc, file: {id: file.id, modifiedTime: file.modifiedTime}}; VST = 'open'; VFAILS = 0; VMSG = ''; VTAB = 'claves'; vTouch(); vChip(); vDraw();
      return;
    }
    if (!V) return;
    if (f.id === 'v-fclave') {
      const c = {sitio: $('vc-sitio').value.trim(), usuario: $('vc-user').value.trim(), clave: $('vc-pass').value, nota: $('vc-nota').value.trim()};
      if (!c.sitio && !c.usuario && !c.clave) return vSay('Escribe al menos el sitio y la clave.');
      btn.disabled = true; vSay('Cifrando y guardando…');
      const id = VEDIT.id;
      await vCommit(d => { if (id) { const x = d.claves.find(y => y.id === id); if (x) Object.assign(x, c, {cambiado: vNow()}); } else d.claves.push(Object.assign({id: vId(), creado: vNow(), cambiado: vNow()}, c)); });
      VEDIT = null; VMSG = 'Guardada.'; vDraw(); return;
    }
    if (f.id === 'v-fnota') {
      const n = {titulo: $('vn-tit').value.trim(), texto: $('vn-txt').value};
      if (!n.titulo && !n.texto.trim()) return vSay('La nota está vacía.');
      btn.disabled = true; vSay('Cifrando y guardando…');
      const id = VEDIT.id;
      await vCommit(d => { if (id) { const x = d.notas.find(y => y.id === id); if (x) Object.assign(x, n, {cambiado: vNow()}); } else d.notas.push(Object.assign({id: vId(), creado: vNow(), cambiado: vNow()}, n)); });
      VEDIT = null; VMSG = 'Guardada.'; vDraw(); return;
    }
    if (f.id === 'v-rekey') {
      const o = $('vr-old').value, p1 = $('vr-p1').value, p2 = $('vr-p2').value;
      if (p1.length < VMINP) return vSay('La clave nueva necesita al menos ' + VMINP + ' caracteres.');
      if (p1 !== p2) return vSay('Las dos claves nuevas no son iguales.');
      btn.disabled = true; vSay('Cambiando…');
      const doc = await vRekey(V.doc, o, p1); await vWriteDoc(doc);
      $('vr-old').value = $('vr-p1').value = $('vr-p2').value = '';
      VMSG = 'Listo. Desde ahora la Bóveda se abre con la clave nueva. Anótala en papel y bota la anterior.'; vDraw(); return;
    }
  } catch (er) {
    if (f.id === 'v-unlock') {
      VST = 'locked'; if (er && er.code === 'vwrong') { VFAILS++; if (VFAILS >= 5) { VWAIT = Date.now() + 30000; VFAILS = 0; } }
      VMSG = vErr(er) + (Date.now() < VWAIT ? ' Espera 30 segundos para intentar de nuevo.' : ''); vDraw(); return;
    }
    if (btn) btn.disabled = false; vSay(vErr(er));
  }
});

document.addEventListener('change', e => { if (e.target.id === 'v-file') VPICK = 0; });
document.addEventListener('input', e => { if (e.target.id === 'v-q') { VQ = e.target.value; const pos = e.target.selectionStart; vDraw(); const q = $('v-q'); if (q) { q.focus(); try { q.setSelectionRange(pos, pos); } catch (er) {} } } });
document.addEventListener('click', async e => {
  if (e.target.closest && e.target.closest('#vaultbtn')) { location.hash = '#boveda'; return; }
  if (e.target.id === 'v-file') { VPICK = Date.now(); return; }
  const t = e.target.closest && e.target.closest('#vault [data-vtab], #vault [data-vact]'); if (!t) return;
  if (t.dataset.vtab) { VTAB = t.dataset.vtab; VEDIT = null; VMSG = ''; VQ = ''; vDraw(); return; }
  const act = t.dataset.vact, id = t.dataset.id;
  if (act === 'retry') { VST = 'idle'; vDraw(); return; }
  if (act === 'lock') { vLock('Bóveda cerrada.'); return; }
  if (!V) return;
  const D = V.data, c = id && D.claves.find(x => x.id === id);
  try {
    if (act === 'newclave') { VEDIT = {kind: 'clave', id: ''}; VMSG = ''; vDraw(); }
    else if (act === 'editclave') { VEDIT = {kind: 'clave', id}; VMSG = ''; vDraw(); }
    else if (act === 'newnota') { VEDIT = {kind: 'nota', id: ''}; VMSG = ''; vDraw(); }
    else if (act === 'editnota') { VEDIT = {kind: 'nota', id}; VMSG = ''; vDraw(); }
    else if (act === 'cancel') { VEDIT = null; VMSG = ''; vDraw(); }
    else if (act === 'show') { const i = $(t.dataset.for); if (!i) return; const on = vMasked ? !i.classList.contains('secret') : i.type === 'text'; if (vMasked) i.classList.toggle('secret', on); else i.type = on ? 'password' : 'text'; t.textContent = on ? 'Ver' : 'Ocultar'; }
    else if (act === 'gen') { const i = $('vc-pass'); i.value = vGen(); if (vMasked) i.classList.remove('secret'); else i.type = 'text'; const s = t.parentNode.querySelector('[data-vact=show]'); if (s) s.textContent = 'Ocultar'; vSay('Clave nueva de 20 caracteres. Úsala en el sitio y luego toca Guardar.'); }
    else if (act === 'peek' && c) { const s = $('vd-' + id); if (!s) return; const open = t.textContent === 'Ocultar'; s.textContent = open ? '••••••••••' : (c.clave || '(sin clave)'); s.classList.toggle('vshow', !open); t.textContent = open ? 'Ver' : 'Ocultar'; if (!open) setTimeout(() => { if (s.isConnected && t.textContent === 'Ocultar') { s.textContent = '••••••••••'; s.classList.remove('vshow'); t.textContent = 'Ver'; } }, 20000); }
    else if (act === 'cpuser' && c) vCopy(c.usuario, 'Usuario');
    else if (act === 'cppass' && c) vCopy(c.clave || '', 'Clave');
    else if (act === 'delclave' && c) { if (!await askYes('¿Borrar esta clave?', 'Se borra “' + (c.sitio || 'sin nombre') + '” de la Bóveda. No queda copia.', 'Borrar')) return; vSay('Guardando…'); await vCommit(d => { d.claves = d.claves.filter(x => x.id !== id); }); VMSG = 'Clave borrada.'; vDraw(); }
    else if (act === 'delnota') { const n = D.notas.find(x => x.id === id); if (!n || !await askYes('¿Borrar esta nota?', 'Se borra “' + (n.titulo || 'sin título') + '” de la Bóveda. No queda copia.', 'Borrar')) return; vSay('Guardando…'); await vCommit(d => { d.notas = d.notas.filter(x => x.id !== id); }); VMSG = 'Nota borrada.'; vDraw(); }
    else if (act === 'upload') {
      const inp = $('v-file'), file = inp && inp.files && inp.files[0];
      if (!file) return vSay('Elige un archivo primero.');
      await ensureToken();
      if (file.size > VMAXF) return vSay('Ese archivo pesa ' + vSize(file.size) + '. El máximo es 25 MB.');
      t.disabled = true; vSay('Cifrando ' + file.name + '…');
      const bytes = await vSealBytes(V.dek, await file.arrayBuffer());
      vSay('Subiendo a tu Drive…');
      const dir = await vFolder(true), up = await vUpload(dir, 'adjunto-' + vId() + '.cifrado', bytes);
      try { await vCommit(d => d.archivos.push({id: up.id, nombre: file.name, tipo: file.type || '', tam: file.size, creado: vNow()})); }
      catch (er) { try { await trashFile({id: up.id}); } catch (x) {} throw er; }
      VMSG = file.name + ' quedó guardado y cifrado.'; vDraw();
    }
    else if (act === 'getfile' || act === 'viewfile') {
      const a = D.archivos.find(x => x.id === id); if (!a) return;
      const w = act === 'viewfile' ? window.open('', '_blank') : null;
      t.disabled = true; vSay('Descargando y descifrando…');
      const plain = await vOpenBytes(V.dek, await api(API + '/files/' + encodeURIComponent(id) + '?alt=media', {bin: true}));
      const url = URL.createObjectURL(new Blob([plain], {type: a.tipo || 'application/octet-stream'})); VURLS.push(url);
      if (w) { w.opener = null; w.location.href = url; } else { const l = document.createElement('a'); l.href = url; l.download = a.nombre || 'archivo'; document.body.appendChild(l); l.click(); l.remove(); }
      t.disabled = false; vSay(act === 'viewfile' ? 'Abierto en otra pestaña.' : 'Descargado: ' + a.nombre + '.');
    }
    else if (act === 'delfile') {
      const a = D.archivos.find(x => x.id === id); if (!a || !await askYes('¿Borrar este archivo?', '“' + a.nombre + '” sale de la Bóveda. Su copia cifrada queda 30 días en la papelera de Drive, ilegible.', 'Borrar')) return;
      vSay('Guardando…'); await vCommit(d => { d.archivos = d.archivos.filter(x => x.id !== id); });
      try { await trashFile({id}); } catch (er) {}
      VMSG = 'Archivo borrado.'; vDraw();
    }
  } catch (er) { t.disabled = false; vSay(vErr(er)); }
});

/* ---------- Tarjetas del Inicio: las armas tú ----------
   Viven en 00-alma/inicio.md, en Markdown que también leen las otras IA:
   cada tarjeta es "## Título", debajo enlace:, imagen:, color:, icono: e id:, una línea en blanco y el texto libre.
   El enlace solo se abre en una pestaña nueva: la app no lee ni copia lo que hay en ese documento. */
const KDIR = '00-alma', KNAME = 'inicio.md';
const KSECS = [['tarjetas', 'Mis tarjetas'], ['continuar', 'Continuar'], ['hoy', 'Para hoy'], ['proyectos', 'Proyectos'], ['siguiente', 'Siguiente paso'],
  ['accesos', 'Accesos rápidos'], ['revision', 'Revisión semanal'], ['radar', 'Radar'], ['bitacora', 'Bitácora']];
const KCOLORS = [['blanco', 'Blanco'], ['gris', 'Gris'], ['negro', 'Negro'], ['naranja', 'Naranja'], ['verde', 'Verde'], ['azul', 'Azul']];
const KICONS = [['doc', 'Documento'], ['link', 'Enlace'], ['check', 'Lista'], ['pen', 'Escribir'], ['cal', 'Agenda'], ['folder', 'Carpeta'], ['pulse', 'Salud'], ['star', 'Estrella']];
const KINTRO = '# Mi Inicio\n\nLas tarjetas que Oscar arma en el Inicio de la app Mi Centro, en el orden en que se ven.\n' +
  'Cada tarjeta empieza con `## Título`. Justo debajo van `enlace:`, `imagen:` (opcional, un ícono propio), `color:`, `icono:` e `id:`, luego una línea en blanco y el texto libre (Markdown; `- [ ]` para listas de chequeo).\n' +
  'Arriba, `secciones` dice el orden de los bloques del Inicio y `ocultas` los que Oscar escondió.\n' +
  'Los enlaces solo los abre Oscar: ninguna IA necesita abrir esos documentos. Si una IA edita este archivo, mantiene este formato y anota el cambio en la bitácora.\n';
let kKeys = [], KED = null, KDRAG = null, KORD = null, kWarned = false;
try { KED = JSON.parse(localStorage.getItem(KEY + '.kdraft') || 'null'); } catch (e) {}
const kSaveDraft = () => { try { if (KED) localStorage.setItem(KEY + '.kdraft', JSON.stringify(KED)); else localStorage.removeItem(KEY + '.kdraft'); } catch (e) {} };
const kFile = () => byName(KDIR, KNAME);
const kHash = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h.toString(36); };
const kNewId = () => 'k' + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 5);
const kList = v => String(v || '').split(',').map(x => norm(x).trim()).filter(Boolean);
const kHttps = u => /^https:\/\/[^\s<>"]+$/i.test(u || '');
function kParse(md) {
  const {meta, body} = front(String(md || '').replace(/\r\n/g, '\n'));
  const known = KSECS.map(x => x[0]), order = kList(meta.secciones).filter(k => known.includes(k));
  known.forEach(k => { if (!order.includes(k)) order.splice(k === 'tarjetas' ? 0 : order.length, 0, k); });
  const hidden = new Set(kList(meta.ocultas).filter(k => known.includes(k)));
  const cards = [], L = body.split('\n'); let c = null, inMeta = false;
  L.forEach(l => {
    const h = /^##\s+(.*)$/.exec(l);
    if (h) { c = {title: h[1].trim(), url: '', img: '', color: 'blanco', icon: '', id: '', lines: []}; cards.push(c); inMeta = true; return; }
    if (!c) return;
    if (inMeta) {
      const m = /^\s*(?:[-*]\s+)?(enlace|imagen|color|icono|id):\s*(.*)$/i.exec(l);
      if (m) { const k = m[1].toLowerCase(), v = m[2].trim(); if (k === 'enlace') c.url = v; else if (k === 'imagen') c.img = v; else if (k === 'color') c.color = norm(v) || 'blanco'; else if (k === 'icono') c.icon = norm(v); else c.id = v.replace(/[^\w-]/g, ''); return; }
      inMeta = false; if (!l.trim()) return;
    }
    c.lines.push(l);
  });
  cards.forEach((x, i) => {
    while (x.lines.length && !x.lines[x.lines.length - 1].trim()) x.lines.pop();
    x.body = x.lines.join('\n'); delete x.lines;
    if (!x.id) x.id = 'k' + kHash(i + '|' + x.title);
    if (!KCOLORS.some(k => k[0] === x.color)) x.color = 'blanco';
  });
  return {order, hidden, cards, meta};
}
function kWrite(m) {
  const one = s => String(s || '').replace(/\s*\n\s*/g, ' ').trim();
  let md = '---\nsecciones: ' + m.order.join(', ') + '\nocultas: ' + [...m.hidden].join(', ') + '\nactualizado: ' + today() + '\npor: Oscar (app Mi Centro)\n---\n\n' + KINTRO;
  m.cards.forEach(c => {
    md += '\n## ' + (one(c.title) || 'Sin título') + '\n';
    if (c.url) md += 'enlace: ' + one(c.url) + '\n';
    if (c.img) md += 'imagen: ' + one(c.img) + '\n';
    md += 'color: ' + (c.color || 'blanco') + '\n';
    if (c.icon) md += 'icono: ' + c.icon + '\n';
    md += 'id: ' + c.id + '\n';
    const b = String(c.body || '').replace(/\r\n/g, '\n').replace(/^#{1,2}(\s)/gm, '###$1').replace(/\s+$/, '');
    if (b) md += '\n' + b + '\n';
  });
  return md;
}
const kModel = () => kParse(txt(kFile()));
/* Cada cambio relee el archivo recién bajado de Drive, cambia solo lo tuyo y lo guarda. */
async function kChange(fn) {
  let f = kFile();
  if (!f) {
    let pid = folderId(KDIR); if (!pid) pid = (await createFolder(ROOT, KDIR)).id;
    const q = "name = '" + KNAME + "' and '" + pid.replace(/[^\w-]/g, '') + "' in parents and trashed = false";
    const found = await api(API + '/files?' + qs({q, pageSize: 5, fields: 'files(' + FIELDS + ')'}));
    if (found.files && found.files[0]) { f = slim(found.files[0]); f.parentId = pid; S.files.push(f); }
    else {
      const m = kParse(''); fn(m); await createMd(pid, KNAME, kWrite(m));
      vLog('- ' + today() + ' · Oscar (app Mi Centro) · Creó sus tarjetas del Inicio · ' + KDIR + '/' + KNAME);
      return;
    }
  }
  mustEdit(f, KDIR + '/' + KNAME);
  const now = await freshText(f), m = kParse(now);
  if (fn(m) === false) return;
  const next = kWrite(m); if (next === now) return;
  await replaceFile(Object.assign({}, f, {modifiedTime: ''}), next);
}
const kFind = (m, id) => { const c = m.cards.find(x => x.id === id); if (!c) throw {message: 'Esa tarjeta cambió en otro equipo. Toca Recargar.'}; return c; };
function kHost(u) {
  try {
    const x = new URL(u), h = x.hostname.replace(/^www\./, '');
    if (h === 'docs.google.com') return /^\/spreadsheets/.test(x.pathname) ? 'Hojas de cálculo de Google' : /^\/presentation/.test(x.pathname) ? 'Presentaciones de Google' : /^\/forms/.test(x.pathname) ? 'Formularios de Google' : 'Documentos de Google';
    if (h === 'drive.google.com') return 'Google Drive';
    return h;
  } catch (e) { return ''; }
}
const kDefIcon = c => c.icon || (/docs\.google\.com|drive\.google\.com/.test(c.url) ? 'doc' : c.url ? 'link' : /^\s*[-*]\s+\[[ xX]\]/m.test(c.body) ? 'check' : 'pen');
/* Imagen propia (por ejemplo pixel art): un enlace https a la imagen, o un archivo de tu Drive. */
const kImgs = new Map();
const kDriveId = u => { const m = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{10,})/.exec(u || '') || /^drive:([\w-]{10,})$/.exec(u || ''); return m ? m[1] : ''; };
function kImgTag(c) {
  if (!c.img) return '';
  const did = kDriveId(c.img), cached = did && kImgs.get(did);
  if (did) return '<img class="kimg" alt="" data-kdimg="' + esc(did) + '"' + (cached && cached !== 'x' ? ' src="' + esc(cached) + '"' : '') + '>';
  if (kHttps(c.img)) return '<img class="kimg" alt="" src="' + esc(c.img) + '" referrerpolicy="no-referrer" loading="lazy">';
  return '';
}
async function kLoadImgs() {
  for (const el of document.querySelectorAll('img[data-kdimg]:not([src])')) {
    const id = el.dataset.kdimg; if (kImgs.get(id) === 'x' || !tokenOk()) continue;
    try {
      if (!kImgs.has(id)) { kImgs.set(id, 'x'); const m = await getMeta(id); if (!/^image\//.test(m.mimeType || '') || Number(m.size || 0) > 2e6) continue; kImgs.set(id, URL.createObjectURL(new Blob([await api(API + '/files/' + encodeURIComponent(id) + '?alt=media', {bin: true})], {type: m.mimeType}))); }
      const u = kImgs.get(id); if (u && u !== 'x') document.querySelectorAll('img[data-kdimg="' + id + '"]').forEach(i => { i.src = u; });
    } catch (e) {}
  }
}
function kBody(c) {
  const L = String(c.body || '').split('\n'); let h = '', buf = [], n = 0;
  const flush = () => { if (buf.join('').trim()) h += '<div class="md">' + render(buf.join('\n')) + '</div>'; buf = []; };
  L.forEach(l => {
    const m = /^\s*[-*]\s+\[( |x|X)\]\s*(.*)$/.exec(l);
    if (!m) { buf.push(l); return; }
    flush(); const k = kKeys.push({id: c.id, n: n++, line: l}) - 1, on = m[1] !== ' ';
    h += '<label class="kchk' + (on ? ' on' : '') + '"><input type="checkbox" data-kchk="' + k + '"' + (on ? ' checked' : '') + '><span>' + inline(m[2]) + '</span></label>';
  });
  flush(); return h;
}
function kCard(c, i, total) {
  const link = kHttps(c.url) ? c.url : '', icon = kImgTag(c) || '<span class="kic">' + ic(kDefIcon(c)) + '</span>';
  const title = link ? '<a class="kt" href="' + esc(link) + '" target="_blank" rel="noopener">' + esc(c.title) + '</a>' : '<b class="kt">' + esc(c.title) + '</b>';
  let h = '<article class="kcard" data-c="' + esc(c.color) + '" data-kid="' + esc(c.id) + '"><div class="kh">' + icon + title +
    '<span class="kdrag" draggable="true" title="Arrastra para mover" aria-hidden="true">' + ic('grip') + '</span>' +
    '<details class="kmenu"><summary aria-label="Opciones de ' + esc(c.title) + '">' + ic('dots') + '</summary><div class="kpop">' +
    '<button type="button" data-kedit="' + esc(c.id) + '">Editar tarjeta</button>' +
    (i > 0 ? '<button type="button" data-kmove="' + esc(c.id) + '" data-d="-1">Mover antes</button>' : '') +
    (i < total - 1 ? '<button type="button" data-kmove="' + esc(c.id) + '" data-d="1">Mover después</button>' : '') +
    '<button type="button" class="kdanger" data-kdel="' + esc(c.id) + '">Borrar tarjeta</button></div></details></div>';
  if (link) h += '<a class="kopen" href="' + esc(link) + '" target="_blank" rel="noopener">' + ic('out') + '<span>Abrir<small>' + esc(kHost(link)) + '</small></span></a>';
  else if (c.url) h += '<p class="mutd">Este enlace no empieza con https://, por eso no se abre desde aquí: ' + esc(c.url) + '</p>';
  if (KED && KED.id === c.id) {
    h += '<div class="ked"><textarea class="f kta" data-kta="' + esc(c.id) + '" aria-label="Texto de ' + esc(c.title) + '" placeholder="Escribe aquí. Para una lista de chequeo, empieza la línea con - [ ]">' + esc(KED.v) + '</textarea>' +
      '<div class="kacts"><button type="button" class="ghost" data-klist>' + ic('check') + 'Lista</button><span class="grow"></span><button type="button" data-kcancel>Cancelar</button><button type="button" class="main" data-ksave="' + esc(c.id) + '">Guardar</button></div><p class="msg kmsg" aria-live="polite"></p></div>';
  } else {
    const b = kBody(c);
    h += '<div class="kbody" data-ktext="' + esc(c.id) + '" title="Toca para escribir">' + (b || '<p class="kph">Toca aquí para escribir…</p>') + '</div>';
    if (/^\s*[-*]\s+\[[ xX]\]/m.test(c.body)) h += '<form class="kadd" data-kadd="' + esc(c.id) + '"><input class="f" placeholder="Agregar a la lista…" aria-label="Agregar a la lista de ' + esc(c.title) + '" enterkeyhint="done" autocomplete="off"><button type="submit" aria-label="Agregar">' + ic('plus') + '</button></form>';
  }
  return h + '</article>';
}
function kSection(K, sp) {
  return '<section class="kwrap ' + sp + '" aria-label="Mis tarjetas"><div class="kgrid">' + K.cards.map((c, i) => kCard(c, i, K.cards.length)).join('') +
    '<button class="kaddcard" type="button" data-knew>' + ic('plus') + '<b>Agregar tarjeta</b><span>' + (K.cards.length ? 'Otro cuadro con enlace y texto' : 'Pega el enlace de un documento y escribe lo que quieras') + '</span></button></div></section>';
}
/* Si estabas escribiendo y la app se redibuja (por ejemplo al terminar de leer Drive), no se pierde nada. */
function kFocus() { const a = document.activeElement; return a && a.classList && a.classList.contains('kta') ? {s: a.selectionStart, e: a.selectionEnd} : null; }
function kAfter(kf) {
  const t = document.querySelector('.kta');
  if (t) { kGrow(t); if (kf || KED.focus) { t.focus(); const p = kf ? kf.s : t.value.length; try { t.setSelectionRange(p, kf ? kf.e : p); } catch (e) {} KED.focus = false; } }
  kLoadImgs();
}
const kGrow = t => { t.style.height = 'auto'; t.style.height = Math.min(Math.max(t.scrollHeight + 2, 120), 520) + 'px'; };
function kOpenText(id) {
  const c = kModel().cards.find(x => x.id === id); if (!c) return;
  if (KED && KED.id !== id && KED.v !== KED.orig) { notice('<p>Primero guarda o cancela lo que escribías en la otra tarjeta.</p>'); return; }
  KED = {id, v: c.body, orig: c.body, focus: true}; kSaveDraft(); route();
}
async function kRun(btn, msgEl, work) {
  if (!S.files.length) { notice('<p>Para guardar, la app tiene que haber leído tu carpeta. Toca Recargar.</p>'); return; }
  if (btn) btn.disabled = true; if (msgEl) msgEl.textContent = 'Guardando en tu Drive…';
  try { await work(); route(); return true; }
  catch (er) { if (btn) btn.disabled = false; if (msgEl) msgEl.textContent = errText(er); else { notice('<p>' + esc(errText(er)) + '</p>'); route(); } return false; }
}
async function kSaveText(btn) {
  if (!KED) return;
  const id = KED.id, v = KED.v.replace(/\s+$/, ''), msg = btn && btn.closest('.ked').querySelector('.kmsg');
  if (v === String(KED.orig || '').replace(/\s+$/, '')) { KED = null; kSaveDraft(); route(); return; }
  const ok = await kRun(btn, msg, async () => { await kChange(m => { kFind(m, id).body = v; }); KED = null; kSaveDraft(); });
  if (!ok && btn) btn.disabled = false;
}
function kMove(m, id, to) { const i = m.cards.findIndex(x => x.id === id); if (i < 0) throw {message: 'Esa tarjeta cambió en otro equipo. Toca Recargar.'}; const [c] = m.cards.splice(i, 1); m.cards.splice(Math.max(0, Math.min(to, m.cards.length)), 0, c); }
/* Formulario de tarjeta (nueva o editar) */
function kFillForm(c) {
  $('kt-h').textContent = c ? 'Editar tarjeta' : 'Nueva tarjeta';
  $('kt-id').value = c ? c.id : ''; $('kt-title').value = c ? c.title : ''; $('kt-url').value = c ? c.url : ''; $('kt-img').value = c ? c.img : '';
  $('kt-text').value = c ? c.body : ''; $('kt-textrow').hidden = !!c;
  const col = c ? c.color : 'blanco', icn = c ? c.icon : '';
  document.querySelectorAll('input[name=kt-color]').forEach(r => { r.checked = r.value === col; });
  document.querySelectorAll('input[name=kt-icon]').forEach(r => { r.checked = r.value === icn; });
  $('kt-save').textContent = c ? 'Guardar cambios' : 'Agregar tarjeta';
}
function kOpenForm(id) {
  const c = id ? kModel().cards.find(x => x.id === id) : null;
  if (id && !c) return;
  resetSheet(); openSheet('sheet'); startNew('tarjeta'); kFillForm(c); $('kt-title').focus();
}
function kCleanUrl(raw, what) {
  let u = String(raw || '').trim(); if (!u) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u) && /^[\w-]+(\.[\w-]+)+(\/|$)/.test(u)) u = 'https://' + u;
  if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7);
  if (!kHttps(u)) throw {message: 'Revisa ' + what + ': tiene que empezar con https:// y no llevar espacios.'};
  return u;
}
$('f-tarjeta').onsubmit = e => { e.preventDefault(); runForm(e.target, async () => {
  const id = $('kt-id').value, url = kCleanUrl($('kt-url').value, 'el enlace');
  const imgRaw = $('kt-img').value.trim(), img = /^drive:[\w-]{10,}$/.test(imgRaw) ? imgRaw : kCleanUrl(imgRaw, 'la imagen');
  let title = $('kt-title').value.trim().replace(/\s*\n\s*/g, ' ');
  const text = $('kt-text').value.replace(/\s+$/, '');
  if (!title) title = url ? (/docs\.google\.com\/document/.test(url) ? 'Documento de Google' : kHost(url) || 'Enlace') : '';
  if (!title && !text) throw {message: 'Escribe al menos un título, un enlace o un texto.'};
  if (!title) title = text.split('\n')[0].replace(/^\s*[-*]\s+(\[[ xX]\]\s*)?/, '').slice(0, 60) || 'Nota';
  const color = (document.querySelector('input[name=kt-color]:checked') || {}).value || 'blanco';
  const icon = (document.querySelector('input[name=kt-icon]:checked') || {}).value || '';
  await kChange(m => {
    if (id) Object.assign(kFind(m, id), {title, url, img, color, icon});
    else m.cards.push({id: kNewId(), title, url, img, color, icon, body: text});
  });
  if (location.hash && location.hash !== '#inicio') location.hash = '#inicio';
}); };
/* Ordenar los bloques del Inicio */
function kOrderOpen() {
  const K = kModel(); KORD = {order: K.order.slice(), hidden: new Set(K.hidden)}; kOrderDraw(); $('ko-msg').textContent = ''; openSheet('korder');
}
function kOrderDraw(focusSel) {
  const name = k => (KSECS.find(x => x[0] === k) || [k, k])[1];
  $('ko-list').innerHTML = KORD.order.map((k, i) => '<div class="korow' + (KORD.hidden.has(k) ? ' off' : '') + '"><label><input type="checkbox" data-kshow="' + k + '"' + (KORD.hidden.has(k) ? '' : ' checked') + '><span>' + esc(name(k)) + '</span></label>' +
    '<button type="button" data-kup="' + i + '"' + (i ? '' : ' disabled') + ' aria-label="Subir ' + esc(name(k)) + '">↑</button><button type="button" data-kdown="' + i + '"' + (i < KORD.order.length - 1 ? '' : ' disabled') + ' aria-label="Bajar ' + esc(name(k)) + '">↓</button></div>').join('');
  if (focusSel) { const b = $('ko-list').querySelector(focusSel); if (b && !b.disabled) b.focus(); }
}
$('ko-list').addEventListener('click', e => {
  const u = e.target.closest('[data-kup],[data-kdown]'); if (!u || !KORD) return;
  const i = +(u.dataset.kup ?? u.dataset.kdown), j = u.dataset.kup !== undefined ? i - 1 : i + 1; if (j < 0 || j >= KORD.order.length) return;
  [KORD.order[i], KORD.order[j]] = [KORD.order[j], KORD.order[i]];
  kOrderDraw(u.dataset.kup !== undefined ? '[data-kup="' + j + '"]' : '[data-kdown="' + j + '"]');
});
$('ko-list').addEventListener('change', e => { const c = e.target.closest('[data-kshow]'); if (!c || !KORD) return; if (c.checked) KORD.hidden.delete(c.dataset.kshow); else KORD.hidden.add(c.dataset.kshow); c.closest('.korow').classList.toggle('off', !c.checked); });
$('ko-save').onclick = async () => {
  if (!KORD) return; const b = $('ko-save'), msg = $('ko-msg');
  if (!S.files.length) { msg.textContent = 'Espera a que la app lea tu carpeta y vuelve a tocar Guardar.'; return; }
  b.disabled = true; msg.textContent = 'Guardando en tu Drive…';
  try { await kChange(m => { m.order = KORD.order.slice(); m.hidden = new Set(KORD.hidden); }); KORD = null; closeSheets(); route(); }
  catch (er) { msg.textContent = errText(er); }
  finally { b.disabled = false; }
};
/* Toques dentro de las tarjetas */
$('view').addEventListener('click', async e => {
  const t = e.target;
  if (t.closest('[data-knew]')) { kOpenForm(''); return; }
  if (t.closest('[data-korder]')) { kOrderOpen(); return; }
  const ed = t.closest('[data-kedit]'); if (ed) { ed.closest('details').open = false; kOpenForm(ed.dataset.kedit); return; }
  const mv = t.closest('[data-kmove]');
  if (mv) { const id = mv.dataset.kmove, d = +mv.dataset.d; mv.closest('details').open = false; kRun(null, null, () => kChange(m => { const i = m.cards.findIndex(x => x.id === id); kMove(m, id, i + d); })); return; }
  const del = t.closest('[data-kdel]');
  if (del) {
    del.closest('details').open = false; const c = kModel().cards.find(x => x.id === del.dataset.kdel); if (!c) return;
    if (!await askYes('¿Borrar la tarjeta ' + c.title + '?', 'Sale de tu Inicio. El documento al que lleva no se toca. Drive guarda la versión anterior de 00-alma/inicio.md en su historial.', 'Sí, borrar')) return;
    if (KED && KED.id === c.id) { KED = null; kSaveDraft(); }
    kRun(null, null, () => kChange(m => { m.cards = m.cards.filter(x => x.id !== c.id); })); return;
  }
  if (t.closest('[data-kcancel]')) {
    if (KED && KED.v !== KED.orig && !await askYes('¿Descartar lo que escribiste?', 'Lo que escribiste en esta tarjeta no se guarda.', 'Descartar')) return;
    KED = null; kSaveDraft(); route(); return;
  }
  const sv = t.closest('[data-ksave]'); if (sv) { kSaveText(sv); return; }
  if (t.closest('[data-klist]')) {
    const ta = document.querySelector('.kta'); if (!ta) return;
    const p = ta.selectionStart, v = ta.value, ls = v.lastIndexOf('\n', p - 1) + 1, lineNow = v.slice(ls, (v.indexOf('\n', p) + 1 || v.length + 1) - 1);
    const ins = lineNow.trim() ? '\n- [ ] ' : '- [ ] ', at = lineNow.trim() ? ls + lineNow.length : ls;
    ta.value = v.slice(0, at) + ins + v.slice(at); const np = at + ins.length; ta.focus(); ta.setSelectionRange(np, np);
    KED.v = ta.value; kSaveDraft(); kGrow(ta); return;
  }
  const body = t.closest('[data-ktext]');
  if (body && !t.closest('a,label,input,button')) { kOpenText(body.dataset.ktext); return; }
});
$('view').addEventListener('change', e => {
  const cb = e.target.closest('input[data-kchk]'); if (!cb) return;
  const x = kKeys[+cb.dataset.kchk]; if (!x) return;
  cb.disabled = true;
  kRun(null, null, () => kChange(m => {
    const c = kFind(m, x.id), L = c.body.split('\n'); let n = -1;
    const i = L.findIndex(l => /^\s*[-*]\s+\[[ xX]\]/.test(l) && ++n === x.n);
    if (i < 0 || L[i] !== x.line) throw {message: 'Esa lista cambió en otro equipo. Toca Recargar.'};
    L[i] = /\[ \]/.test(L[i]) ? L[i].replace('[ ]', '[x]') : L[i].replace(/\[[xX]\]/, '[ ]'); c.body = L.join('\n');
  }));
});
$('view').addEventListener('submit', e => {
  const f = e.target.closest('form[data-kadd]'); if (!f) return; e.preventDefault();
  const inp = f.querySelector('input'), v = inp.value.trim().replace(/\s*\n\s*/g, ' '); if (!v) return;
  const id = f.dataset.kadd; inp.disabled = true;
  kRun(f.querySelector('button'), null, async () => {
    await kChange(m => { const c = kFind(m, id); c.body = c.body.replace(/\s+$/, '') + (c.body.trim() ? '\n' : '') + '- [ ] ' + v; });
    setTimeout(() => { const n = document.querySelector('form[data-kadd="' + id + '"] input'); if (n) n.focus(); }, 0);
  }).then(ok => { if (!ok) inp.disabled = false; });
});
$('view').addEventListener('input', e => { const ta = e.target.closest('.kta'); if (!ta || !KED) return; KED.v = ta.value; kSaveDraft(); kGrow(ta); });
$('view').addEventListener('keydown', e => {
  const ta = e.target.closest('.kta'); if (!ta) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); kSaveText(ta.closest('.ked').querySelector('[data-ksave]')); }
  if (e.key === 'Escape') { e.stopPropagation(); ta.closest('.ked').querySelector('[data-kcancel]').click(); }
});
document.addEventListener('click', e => { document.querySelectorAll('details.kmenu[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; }); });
/* Arrastrar en el PC (con el mango de puntos). En el teléfono se usa el menú: Mover antes o después. */
$('view').addEventListener('dragstart', e => {
  const h = e.target.closest && e.target.closest('.kdrag'); if (!h) return;
  const card = h.closest('.kcard'); KDRAG = card.dataset.kid; card.classList.add('dragging');
  try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', KDRAG); e.dataTransfer.setDragImage(card, 24, 24); } catch (er) {}
});
const kSide = (card, e) => { const r = card.getBoundingClientRect(), g = card.parentNode.getBoundingClientRect(); return r.width > g.width * .6 ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2; };
$('view').addEventListener('dragover', e => {
  if (!KDRAG) return; const card = e.target.closest('.kcard'); if (!card) return; e.preventDefault();
  document.querySelectorAll('.kcard.dropb,.kcard.dropa').forEach(x => x.classList.remove('dropb', 'dropa'));
  if (card.dataset.kid !== KDRAG) card.classList.add(kSide(card, e) ? 'dropa' : 'dropb');
});
$('view').addEventListener('drop', e => {
  if (!KDRAG) return; const card = e.target.closest('.kcard'); e.preventDefault();
  const from = KDRAG; KDRAG = null; if (!card || card.dataset.kid === from) { route(); return; }
  const after = kSide(card, e), target = card.dataset.kid;
  kRun(null, null, () => kChange(m => { const c = kFind(m, from); m.cards = m.cards.filter(x => x !== c); const j = m.cards.findIndex(x => x.id === target); if (j < 0) throw {message: 'Esa tarjeta cambió en otro equipo. Toca Recargar.'}; m.cards.splice(after ? j + 1 : j, 0, c); }));
});
$('view').addEventListener('dragend', () => { KDRAG = null; document.querySelectorAll('.kcard.dragging,.kcard.dropb,.kcard.dropa').forEach(x => x.classList.remove('dragging', 'dropb', 'dropa')); });

/* ---------- Arranque ---------- */
showSyncAge(); route(); pArm();
if (!CLIENT_ID) notice(explain({code: 'no_client'}));
else if (!tokenOk()) notice(explain({code: S.files.length ? 'expired' : 'login'}));
else if (!ROOT) chooseFolder();
else sync();

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
