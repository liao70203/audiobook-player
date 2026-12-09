/* 聽書 PWA：書庫、播放、同步字幕、進度記憶、離線下載 / 資料夾匯入 */
'use strict';

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const RATES = [0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const LIB_URL = '../books/library.json';
const BOOKS_BASE = '../books/';

const state = {
  books: [],        // 合併後的書庫
  book: null,       // 目前的書
  ch: -1,           // 目前章節 index
  cues: [],         // 目前章節字幕
  cueEls: [],
  active: -1,
  follow: true,
  objectUrl: null,
  sleep: null,      // {type:'time', until} | {type:'chapter'}
  sleepTimer: null,
};

/* ---------------- 工具 ---------------- */
const fmt = (s) => {
  if (!isFinite(s)) return '0:00';
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const fmtLong = (s) => {
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h} 小時 ${m} 分` : `${m} 分鐘`;
};
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
let toastTimer;
function toast(msg, ms = 2400) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

/* ---------------- IndexedDB（離線書籍） ---------------- */
const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('audiobooks', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('books', { keyPath: 'id' });
      r.result.createObjectStore('files');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (name, mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(name, mode);
      const out = fn(t.objectStore(name));
      t.oncomplete = () => res(out && 'result' in out ? out.result : out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  };
  return {
    allBooks: () => tx('books', 'readonly', (s) => s.getAll()),
    putBook: (b) => tx('books', 'readwrite', (s) => s.put(b)),
    delBook: (id) => tx('books', 'readwrite', (s) => s.delete(id)),
    getFile: (k) => tx('files', 'readonly', (s) => s.get(k)),
    putFile: (k, v) => tx('files', 'readwrite', (s) => s.put(v, k)),
    delFile: (k) => tx('files', 'readwrite', (s) => s.delete(k)),
  };
})();

/* ---------------- Google 雲端硬碟 ---------------- */
// 以 OAuth 隱含授權（重新導向）取得 1 小時的唯讀存取權杖；不需要彈出視窗，iPhone 主畫面 App 也能用。
class DriveAuthError extends Error {}
const drive = {
  cfg: window.TINGSHU_CONFIG || {},
  // 唯讀讀書；appdata 只能存取本播放器專用的隱藏資料夾（存聽書進度），碰不到其他檔案
  SCOPE: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.appdata',
  API: 'https://www.googleapis.com/drive/v3/',
  ids: null,            // { root, books, bookFolders: {name: id} }
  files: new Map(),     // bookId -> Map(fileName -> fileId)
  blobs: new Map(),     // `${bookId}/${i}` -> Promise<Blob>（目前章與下一章）
  get enabled() { return !!this.cfg.googleClientId; },
  get redirectUri() { return location.origin + location.pathname.replace(/index\.html$/, ''); },
  token() {
    const t = store.get('gdrive', null);
    return t && t.exp > Date.now() + 60000 ? t.token : null;
  },
  connected() { return !!store.get('gdrive', null); },
  login() {
    const nonce = Math.random().toString(36).slice(2);
    sessionStorage.setItem('gdrive-state', nonce);
    const p = new URLSearchParams({
      client_id: this.cfg.googleClientId, redirect_uri: this.redirectUri, response_type: 'token',
      scope: this.SCOPE, include_granted_scopes: 'true', state: nonce,
    });
    const hint = store.get('gdrive-hint', null);
    if (hint) p.set('login_hint', hint);
    saveProgress();
    location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
  },
  handleRedirect() {
    if (!location.hash.includes('access_token') && !location.hash.includes('error=')) return null;
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    if (h.get('error')) return '登入未完成：' + h.get('error');
    if (h.get('state') !== sessionStorage.getItem('gdrive-state')) return '登入驗證失敗，請再試一次';
    sessionStorage.removeItem('gdrive-state');
    store.set('gdrive', { token: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000 });
    const granted = h.get('scope');
    if (granted && !granted.split(' ').some((s) => s.endsWith('drive.appdata'))) store.set('sync-noscope', true);
    else localStorage.removeItem('sync-noscope');
    return 'ok';
  },
  logout() {
    const t = store.get('gdrive', null);
    if (t) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t.token), { method: 'POST' }).catch(() => {});
    localStorage.removeItem('gdrive'); localStorage.removeItem('gdrive-ids');
    localStorage.removeItem('sync-file'); localStorage.removeItem('sync-noscope');
    this.ids = null; this.files.clear(); this.blobs.clear();
  },
  async req(path, params = {}, as = 'json') {
    const tok = this.token();
    if (!tok) throw new DriveAuthError('雲端硬碟連線已過期');
    const r = await fetch(this.API + path + '?' + new URLSearchParams(params), { headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 401) { const t = store.get('gdrive', {}); t.exp = 0; store.set('gdrive', t); throw new DriveAuthError('雲端硬碟連線已過期'); }
    if (!r.ok) throw new Error(`雲端硬碟回應 ${r.status}`);
    return as === 'json' ? r.json() : as === 'text' ? r.text() : r.blob();
  },
  q: (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
  async list(q, fields = 'files(id,name,mimeType)') {
    const out = [];
    let pageToken;
    do {
      const r = await this.req('files', { q: q + ' and trashed=false', fields: 'nextPageToken,' + fields, pageSize: 1000, ...(pageToken ? { pageToken } : {}) });
      out.push(...r.files); pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  },
  FOLDER: "mimeType='application/vnd.google-apps.folder'",
  async resolve() {
    if (this.ids) return this.ids;
    const cached = store.get('gdrive-ids', null);
    if (cached) return (this.ids = cached);
    const roots = await this.list(`name='${this.q(this.cfg.driveRootFolder)}' and ${this.FOLDER}`);
    if (!roots.length) throw new Error(`雲端硬碟裡找不到「${this.cfg.driveRootFolder}」資料夾`);
    for (const root of roots) {
      const books = await this.list(`'${root.id}' in parents and name='books' and ${this.FOLDER}`);
      if (books.length) { this.ids = { root: root.id, books: books[0].id }; break; }
    }
    if (!this.ids) throw new Error(`「${this.cfg.driveRootFolder}」裡沒有 books 資料夾`);
    store.set('gdrive-ids', this.ids);
    return this.ids;
  },
  async library() {
    let ids = await this.resolve();
    let libFile;
    try {
      libFile = (await this.list(`'${ids.books}' in parents and name='library.json'`))[0];
    } catch (e) {
      if (e instanceof DriveAuthError) throw e;
      localStorage.removeItem('gdrive-ids'); this.ids = null; ids = await this.resolve(); // 資料夾被搬動：重新找
      libFile = (await this.list(`'${ids.books}' in parents and name='library.json'`))[0];
    }
    if (!libFile) return [];
    const lib = await this.req('files/' + libFile.id, { alt: 'media' }, 'json');
    const folders = await this.list(`'${ids.books}' in parents and ${this.FOLDER}`);
    const byName = Object.fromEntries(folders.map((f) => [f.name, f.id]));
    return lib.filter((b) => byName[b.id]).map((b) => ({ ...b, source: 'drive', folderId: byName[b.id] }));
  },
  async bookFiles(b) {
    if (this.files.has(b.id)) return this.files.get(b.id);
    const mp3Dir = (await this.list(`'${b.folderId}' in parents and name='mp3' and ${this.FOLDER}`))[0];
    if (!mp3Dir) throw new Error('找不到這本書的 mp3 資料夾');
    const fs = await this.list(`'${mp3Dir.id}' in parents`, 'files(id,name)');
    const m = new Map(fs.map((f) => [f.name, f.id]));
    this.files.set(b.id, m);
    return m;
  },
  async fileId(b, relPath) {
    const name = relPath.split('/').pop();
    const id = (await this.bookFiles(b)).get(name);
    if (!id) throw new Error('雲端硬碟裡找不到 ' + name + '（可能還在同步）');
    return id;
  },
  async mp3(b, i) {
    const key = `${b.id}/${i}`;
    if (!this.blobs.has(key)) {
      const p = this.fileId(b, b.chapters[i].mp3).then((id) => this.req('files/' + id, { alt: 'media' }, 'blob'))
        .then((bl) => (bl.type ? bl : new Blob([bl], { type: 'audio/mpeg' })));
      p.catch(() => this.blobs.delete(key));
      this.blobs.set(key, p);
    }
    return this.blobs.get(key);
  },
  prefetch(b, i) {
    // 只保留目前章與下一章在記憶體，其餘釋放
    for (const k of [...this.blobs.keys()]) if (!k.startsWith(b.id + '/') || ![i, i + 1].includes(+k.split('/').pop())) this.blobs.delete(k);
    if (i + 1 < b.chapters.length) this.mp3(b, i + 1).catch(() => {});
  },
  async vtt(b, i) {
    const c = b.chapters[i];
    if (!c.vtt) return '';
    return this.req('files/' + (await this.fileId(b, c.vtt)), { alt: 'media' }, 'text');
  },
};

/* ---------------- 進度同步（雲端硬碟 appDataFolder/progress.json） ---------------- */
// 每本書一筆 {ch, t, at}，以 at（最後聽的時間）較新者為準。檔案只有這個播放器看得到，不佔雲端硬碟空間。
const sync = {
  NAME: 'progress.json',
  busy: null,
  lastPushed: '',
  get ready() { return drive.enabled && !!drive.token() && !store.get('sync-noscope', false); },
  localAll() {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith('progress:')) { const v = store.get(k, null); if (v && v.at) out[k.slice(9)] = v; }
    }
    return out;
  },
  async call(url, opts = {}) {
    const tok = drive.token();
    if (!tok) throw new DriveAuthError('雲端硬碟連線已過期');
    const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + tok, ...(opts.headers || {}) } });
    if (r.status === 401) throw new DriveAuthError('雲端硬碟連線已過期');
    if (r.status === 403) {
      const msg = await r.text().catch(() => '');
      if (/insufficient|scope/i.test(msg)) { store.set('sync-noscope', true); renderDriveBar(); }
      throw new Error('沒有進度同步權限');
    }
    if (r.status === 404) { localStorage.removeItem('sync-file'); throw new Error('進度檔不見了'); }
    if (!r.ok) throw new Error('進度同步失敗 ' + r.status);
    return r;
  },
  async fileId() {
    let id = store.get('sync-file', null);
    if (id) return id;
    const q = new URLSearchParams({ spaces: 'appDataFolder', q: `name='${this.NAME}' and trashed=false`, fields: 'files(id,modifiedTime)', orderBy: 'modifiedTime desc' });
    const r = await (await this.call(drive.API + 'files?' + q)).json();
    id = r.files.length ? r.files[0].id : null;
    if (id) store.set('sync-file', id);
    return id;
  },
  async remote() {
    const id = await this.fileId();
    if (!id) return { id: null, data: {} };
    const r = await this.call(drive.API + 'files/' + id + '?alt=media');
    let data = {};
    try { data = await r.json(); } catch { /* 空檔或格式錯 */ }
    return { id, data: data && typeof data === 'object' ? data : {} };
  },
  // 下載雲端進度並併入本機；回傳被更新的書 id 清單
  merge(remote) {
    const changed = [];
    for (const [id, v] of Object.entries(remote)) {
      if (!v || typeof v.at !== 'number' || typeof v.ch !== 'number') continue;
      const l = store.get('progress:' + id, null);
      if (!l || !l.at || v.at > l.at) {
        if (state.book && state.book.id === id && !audio.paused) continue; // 正在播放的書以這台為準
        store.set('progress:' + id, { ch: v.ch, t: +v.t || 0, at: v.at });
        changed.push(id);
      }
    }
    return changed;
  },
  run(fn) {
    // 同一時間只跑一個同步動作，避免兩次上傳互相覆蓋
    const p = (this.busy || Promise.resolve()).then(fn, fn);
    this.busy = p.catch(() => {});
    return p;
  },
  pull() {
    if (!this.ready) return Promise.resolve([]);
    return this.run(async () => {
      try { return this.merge((await this.remote()).data); }
      catch { return []; }
    });
  },
  push() {
    if (!this.ready) return Promise.resolve();
    return this.run(async () => {
      try {
        const { id, data } = await this.remote();
        this.merge(data);
        const all = { ...data, ...this.localAll() };
        for (const [k, v] of Object.entries(data)) if (all[k].at < v.at) all[k] = v;
        const body = JSON.stringify(all);
        if (body === this.lastPushed && id) return;
        if (id) {
          await this.call(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`,
            { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
        } else {
          const fd = new FormData();
          fd.append('metadata', new Blob([JSON.stringify({ name: this.NAME, parents: ['appDataFolder'] })], { type: 'application/json' }));
          fd.append('file', new Blob([body], { type: 'application/json' }));
          const r = await (await this.call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', body: fd })).json();
          store.set('sync-file', r.id);
        }
        this.lastPushed = body;
      } catch { /* 沒網路或過期：進度已存在本機，下次再傳 */ }
    });
  },
};

function renderDriveBar() {
  const bar = $('driveBar');
  bar.hidden = !drive.enabled;
  if (!drive.enabled) return;
  const btn = $('btnDrive'), st = $('driveStatus');
  if (drive.token()) {
    st.textContent = store.get('sync-noscope', false)
      ? '已連線 Google 雲端硬碟（進度同步需要重新連線授權）'
      : '已連線 Google 雲端硬碟 · 進度跨裝置同步';
    if (store.get('sync-noscope', false)) {
      btn.textContent = '重新連線';
      btn.onclick = () => { localStorage.removeItem('sync-noscope'); drive.login(); };
      return;
    }
    btn.textContent = '中斷連線';
    btn.onclick = () => { if (confirm('中斷與 Google 雲端硬碟的連線？已下載到這台裝置的書不受影響。')) { drive.logout(); loadLibrary(); } };
  } else if (drive.connected()) {
    st.textContent = '雲端硬碟連線已過期（每小時需更新一次）';
    btn.textContent = '重新連線';
    btn.onclick = () => drive.login();
  } else {
    st.textContent = '從 Google 雲端硬碟直接串流，不佔手機空間';
    btn.textContent = '連線雲端硬碟';
    btn.onclick = () => drive.login();
  }
}

// 雲端硬碟權杖過期時：暫停並詢問是否重新連線（會短暫離開頁面，進度已保存）
function onDriveExpired() {
  audio.pause();
  saveProgress();
  if (confirm('Google 雲端硬碟的連線已過期（每小時需更新一次）。\n要現在重新連線嗎？進度已保存，回來後可接著聽。')) {
    if (state.book) store.set('gdrive-resume', state.book.id);
    drive.login();
  }
}

/* ---------------- 字幕 ---------------- */
function parseVtt(text) {
  const cues = [];
  const toSec = (t) => { const [h, m, s] = t.split(':'); return +h * 3600 + +m * 60 + parseFloat(s); };
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->').map((x) => x.trim().split(' ')[0]);
    const id = ti > 0 ? lines[ti - 1] : '';
    const kind = (id.match(/-(t|p|s)$/) || [])[1] || 's';
    cues.push(...splitCue({ start: toSec(a), end: toSec(b), text: lines.slice(ti + 1).join(''), kind }));
  }
  return cues;
}

// 一段字幕可能有好幾句：在標點處切成短句，時間依字數與標點停頓分配
const CUE_MAX = 24; // 一次最多高亮的字數（單一子句本身更長時例外）
const CUE_GAP = { t: 1.5, p: 1, s: 0.5 }; // 段尾的靜音，與 config.json 的 pauses_sec 一致
function splitCue(c) {
  if (c.kind === 't' || c.text.length <= CUE_MAX) return [c];
  const clauses = c.text.match(/[^，、；：。！？…]*(?:[，、；：。！？…]+[」』”’）》】]*|$)/g).filter(Boolean);
  const parts = [];
  for (const s of clauses) {
    const last = parts[parts.length - 1];
    const ended = last && /[。！？；…][」』”’）》】]*$/.test(last);
    if (last && ((last.length + s.length <= CUE_MAX && !ended) || last.length < 5 || s.length < 4)) parts[parts.length - 1] += s;
    else parts.push(s);
  }
  if (parts.length < 2) return [c];
  const weight = (s) => [...s].reduce((n, ch) => n + (/[。！？；…]/.test(ch) ? 3 : /[，、：]/.test(ch) ? 2 : /[一-鿿]/.test(ch) ? 1 : /[A-Za-z0-9]/.test(ch) ? 0.5 : 0), 0);
  const w = parts.map(weight);
  const tail = weight(parts[parts.length - 1].match(/[^一-鿿A-Za-z0-9]*$/)[0]); // 句尾標點的停頓已算在段尾靜音
  const total = w.reduce((a, b) => a + b, 0) - tail || 1;
  const speech = Math.max((c.end - c.start) * 0.5, c.end - c.start - CUE_GAP[c.kind]);
  let acc = 0;
  return parts.map((text, i) => {
    const start = c.start + (speech * acc) / total;
    acc += w[i];
    const lastPart = i === parts.length - 1;
    return { start, end: lastPart ? c.end : c.start + (speech * acc) / total, text, kind: lastPart ? c.kind : 's' };
  });
}

function renderTranscript() {
  const box = $('transcript');
  box.textContent = '';
  state.cueEls = [];
  if (!state.cues.length) {
    box.innerHTML = '<p class="loading">這一章沒有字幕檔</p>';
    return;
  }
  let p = null;
  state.cues.forEach((c, i) => {
    let el;
    if (c.kind === 't') {
      el = document.createElement('h2');
      el.className = 'cue';
      box.appendChild(el);
      p = null;
    } else {
      if (!p) { p = document.createElement('p'); box.appendChild(p); }
      el = document.createElement('span');
      el.className = 'cue';
      p.appendChild(el);
      if (c.kind === 'p') p = null;
    }
    el.textContent = c.kind === 't' ? c.text.replace(/[。.]$/, '') : c.text;
    el.dataset.i = i;
    state.cueEls.push(el);
  });
  state.active = -1;
}

function findCue(t) {
  const cs = state.cues;
  let lo = 0, hi = cs.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cs[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function updateActive(force = false) {
  const i = findCue(audio.currentTime);
  if (i === state.active && !force) return;
  const prev = state.active;
  state.active = i;
  state.cueEls.forEach((el, k) => {
    if (k === i) el.className = 'cue active';
    else if (k < i) { if (el.className !== 'cue done') el.className = 'cue done'; }
    else if (el.className !== 'cue') el.className = 'cue';
  });
  if (i >= 0 && state.follow) scrollToCue(i, prev < 0 || force ? 'auto' : 'smooth');
}

let programmaticScroll = 0;
function scrollToCue(i, behavior = 'smooth') {
  const el = state.cueEls[i];
  if (!el) return;
  programmaticScroll = Date.now();
  const main = document.querySelector('main');
  const r = el.getBoundingClientRect(), mr = main.getBoundingClientRect();
  const target = main.scrollTop + (r.top - mr.top) - mr.height * 0.35;
  main.scrollTo({ top: Math.max(0, target), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : behavior });
}

/* ---------------- 書庫 ---------------- */
async function loadLibrary() {
  let server = [];
  const hasServer = !location.hostname.endsWith('github.io'); // 雲端版只有匯入的書
  if (hasServer) {
    try {
      const r = await fetch(LIB_URL, { cache: 'no-store' });
      if (r.ok) server = await r.json();
    } catch { /* 離線或沒有伺服器 */ }
  }
  let cloud = [];
  renderDriveBar();
  if (drive.enabled && drive.token()) {
    try { cloud = await drive.library(); }
    catch (e) { if (!(e instanceof DriveAuthError)) toast(e.message, 4000); }
    renderDriveBar();
  }
  let local = [];
  try { local = await idb.allBooks(); } catch { /* 無 IndexedDB */ }
  const map = new Map();
  for (const b of server) map.set(b.id, { ...b, source: 'server' });
  for (const b of cloud) if (!map.has(b.id)) map.set(b.id, b);
  for (const b of local) {
    const s = map.get(b.id);
    // 伺服器上的章節可能更多（還在合成）；離線版只要章節齊全就優先用離線
    if (s && s.chapters.length > b.chapters.length) map.set(b.id, { ...s, offline: b });
    else map.set(b.id, { ...b, source: 'local', server: s || null });
  }
  state.books = [...map.values()];
  renderLibrary();
  if (sync.ready) sync.pull().then((ch) => { if (ch.length && !$('viewLibrary').hidden) renderLibrary(); });
}

function bookDuration(b) { return b.chapters.reduce((a, c) => a + (c.duration || 0), 0); }
function bookProgress(b) {
  const p = store.get('progress:' + b.id, null);
  if (!p) return 0;
  const total = bookDuration(b);
  if (!total) return 0;
  const before = b.chapters.slice(0, p.ch).reduce((a, c) => a + (c.duration || 0), 0);
  return Math.min(1, (before + p.t) / total);
}

function renderLibrary() {
  const list = $('libraryList');
  list.textContent = '';
  $('libraryEmpty').hidden = state.books.length > 0;
  for (const b of state.books) {
    const btn = document.createElement('button');
    btn.className = 'book';
    const pct = Math.round(bookProgress(b) * 100);
    const done = b.total && b.chapters.length < b.total ? `（已完成 ${b.chapters.length}/${b.total} 章）` : '';
    const badge = b.source === 'local' || b.offline ? '離線可聽' : b.source === 'drive' ? '雲端硬碟' : '電腦串流';
    btn.innerHTML = `
      <div class="cover"></div>
      <div><h2></h2><div class="meta"></div><div class="bar"><i style="width:${pct}%"></i></div></div>
      <span class="badge"></span>`;
    btn.querySelector('.cover').textContent = (b.title.match(/[一-鿿]/) || [b.title[0]])[0];
    btn.querySelector('h2').textContent = b.title;
    btn.querySelector('.meta').textContent = `${b.chapters.length} 章 · ${fmtLong(bookDuration(b))}${pct ? ` · 已聽 ${pct}%` : ''}${done}`;
    btn.querySelector('.badge').textContent = badge;
    btn.onclick = () => openBook(b);
    list.appendChild(btn);
  }
}

/* ---------------- 開書 / 章節 ---------------- */
function showView(name) {
  const lib = name === 'library';
  $('viewLibrary').hidden = !lib;
  $('viewReader').hidden = lib;
  $('btnBack').hidden = lib;
  $('btnChapters').hidden = lib;
  $('btnImport').hidden = !lib;
  $('playerBar').hidden = lib && !state.book;
  if (lib) { $('pageTitle').textContent = '聽書'; $('pageSub').textContent = state.book ? `正在聽：${state.book.title}` : ''; }
}

async function openBook(b) {
  if (state.book && state.book.id === b.id) { showView('reader'); setHeader(); updateActive(true); return; }
  saveProgress();
  if (state.book) sync.push();
  state.book = b;
  const before = store.get('progress:' + b.id, null);
  if (sync.ready) {
    // 先拿其他裝置的最新進度（最多等 4 秒，沒網路就用本機的）
    const got = await Promise.race([sync.pull(), new Promise((r) => setTimeout(() => r([]), 4000))]);
    if (state.book !== b) return;
    if (got.includes(b.id) && before) toast('已接續其他裝置的進度');
  }
  const p = store.get('progress:' + b.id, { ch: 0, t: 0 });
  showView('reader');
  await loadChapter(Math.min(p.ch, b.chapters.length - 1), p.t, false);
}

function setHeader() {
  const b = state.book, c = b.chapters[state.ch];
  $('pageTitle').textContent = b.title;
  $('pageSub').textContent = c ? `第 ${state.ch + 1}/${b.chapters.length} 章 · ${c.title}` : '';
  $('chapterLabel').textContent = c ? c.title : '';
}

// 回傳 {audioSrc, vttText}；優先用離線檔
async function chapterSources(b, i) {
  const c = b.chapters[i];
  const off = b.source === 'local' ? b : b.offline;
  const oc = off && off.chapters[i];
  if (oc) {
    const blob = await idb.getFile(oc.mp3Key);
    if (blob) {
      const vtt = oc.vttKey ? await idb.getFile(oc.vttKey) : null;
      return { src: URL.createObjectURL(blob), vtt: typeof vtt === 'string' ? vtt : vtt ? await vtt.text() : '', blob: true };
    }
  }
  const srv = b.source === 'local' ? b.server : b;
  if (srv && srv.source === 'drive') {
    const [blob, vtt] = await Promise.all([drive.mp3(srv, i), drive.vtt(srv, i).catch((e) => { if (e instanceof DriveAuthError) throw e; return ''; })]);
    drive.prefetch(srv, i);
    return { src: URL.createObjectURL(blob), vtt, blob: true };
  }
  const sc = srv ? srv.chapters[i] : c;
  let vtt = '';
  if (sc.vtt) {
    try { vtt = await (await fetch(BOOKS_BASE + encPath(sc.vtt))).text(); } catch { /* 無字幕 */ }
  }
  return { src: BOOKS_BASE + encPath(sc.mp3), vtt };
}

async function loadChapter(i, startAt = 0, autoplay = true) {
  const b = state.book;
  if (!b || i < 0 || i >= b.chapters.length) return;
  state.ch = i;
  setHeader();
  $('transcript').innerHTML = `<p class="loading">${b.source === 'drive' && !b.offline ? '從雲端硬碟下載本章……' : '載入中……'}</p>`;
  let srcs;
  try { srcs = await chapterSources(b, i); }
  catch (e) {
    if (e instanceof DriveAuthError) { $('transcript').innerHTML = '<p class="loading">雲端硬碟連線已過期</p>'; onDriveExpired(); return; }
    $('transcript').innerHTML = '<p class="loading"></p>';
    $('transcript').firstChild.textContent = '讀取章節失敗：' + e.message;
    toast('讀取章節失敗：' + e.message, 4000); return;
  }
  if (state.book !== b || state.ch !== i) return; // 下載期間使用者已切換章節
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = srcs.blob ? srcs.src : null;
  state.cues = parseVtt(srcs.vtt || '');
  renderTranscript();
  audio.src = srcs.src;
  audio.playbackRate = store.get('rate', 1);
  state.pendingStart = startAt; // 音檔載入前 currentTime 還是 0，存進度時改用這個值
  audio.addEventListener('loadedmetadata', function once() {
    audio.removeEventListener('loadedmetadata', once);
    if (startAt > 0 && startAt < audio.duration - 1) audio.currentTime = startAt;
    state.pendingStart = null;
    updateActive(true);
    updateTime();
  });
  state.follow = true;
  $('btnFollow').hidden = true;
  $('playerBar').hidden = false;
  setMediaSession();
  if (autoplay) audio.play().catch(() => {});
  saveProgress();
}

function saveProgress() {
  if (!state.book || state.ch < 0) return;
  const t = state.pendingStart != null ? state.pendingStart : audio.currentTime || 0;
  store.set('progress:' + state.book.id, { ch: state.ch, t, at: Date.now() });
}

/* ---------------- 播放控制 ---------------- */
function togglePlay() { if (!audio.src) return; audio.paused ? audio.play() : audio.pause(); }
function skip(sec) { if (audio.src) audio.currentTime = Math.max(0, Math.min((audio.duration || 0) - 0.2, audio.currentTime + sec)); }
function setPlayIcon() {
  $('playIcon').setAttribute('d', audio.paused ? 'M8 5v14l11-7z' : 'M7 5h4v14H7zM13 5h4v14h-4z');
  $('btnPlay').setAttribute('aria-label', audio.paused ? '播放' : '暫停');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}
let seeking = false;
function paintSeek() { $('seek').style.setProperty('--p', $('seek').value / 10 + '%'); }
function updateTime() {
  $('tCur').textContent = fmt(audio.currentTime);
  $('tDur').textContent = fmt(audio.duration);
  if (!seeking && audio.duration) $('seek').value = Math.round((audio.currentTime / audio.duration) * 1000);
  paintSeek();
}
function setRateLabel() {
  const r = store.get('rate', 1);
  $('btnRate').textContent = r.toFixed(r % 1 && (r * 10) % 1 ? 2 : 1) + '×';
}

function setMediaSession() {
  if (!('mediaSession' in navigator) || !state.book) return;
  const c = state.book.chapters[state.ch];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: c.title, artist: state.book.title, album: state.book.title,
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  const h = {
    play: () => audio.play(), pause: () => audio.pause(),
    seekbackward: () => skip(-15), seekforward: () => skip(30),
    previoustrack: () => loadChapter(state.ch - 1), nexttrack: () => loadChapter(state.ch + 1),
    seekto: (d) => { audio.currentTime = d.seekTime; },
  };
  for (const [k, fn] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, fn); } catch { /* 不支援 */ } }
}

/* ---------------- 睡眠計時 ---------------- */
function setSleep(v) {
  clearInterval(state.sleepTimer);
  state.sleep = null;
  if (v === 'chapter') state.sleep = { type: 'chapter' };
  else if (+v > 0) state.sleep = { type: 'time', until: Date.now() + v * 60000 };
  const btn = $('btnSleep');
  btn.classList.toggle('on', !!state.sleep);
  const tick = () => {
    if (!state.sleep) { btn.textContent = '定時'; return; }
    if (state.sleep.type === 'chapter') { btn.textContent = '本章'; return; }
    const left = state.sleep.until - Date.now();
    if (left <= 0) { audio.pause(); setSleep(0); toast('睡眠計時結束，已暫停'); return; }
    btn.textContent = Math.ceil(left / 60000) + '分';
  };
  tick();
  if (state.sleep && state.sleep.type === 'time') state.sleepTimer = setInterval(tick, 5000);
  if (state.sleep) toast(v === 'chapter' ? '本章結束後暫停' : `${v} 分鐘後暫停`);
}

/* ---------------- 章節清單 / 離線 ---------------- */
function openChapters() {
  const b = state.book, ol = $('chapterList');
  ol.textContent = '';
  b.chapters.forEach((c, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.innerHTML = '<span></span><span class="dur"></span>';
    btn.firstChild.textContent = c.title;
    btn.lastChild.textContent = c.duration ? fmt(c.duration) : '';
    if (i === state.ch) btn.firstChild.className = 'cur';
    btn.onclick = () => { $('dlgChapters').close(); loadChapter(i); };
    li.appendChild(btn); ol.appendChild(li);
  });
  if (b.total && b.chapters.length < b.total) {
    const li = document.createElement('li');
    li.className = 'pending';
    li.textContent = `還有 ${b.total - b.chapters.length} 章正在合成，完成後重新整理就會出現。`;
    ol.appendChild(li);
  }
  renderOfflineBox();
  $('dlgChapters').showModal();
  const cur = ol.querySelector('.cur');
  if (cur) cur.scrollIntoView({ block: 'center' });
}

function renderOfflineBox() {
  const b = state.book, box = $('offlineBox');
  box.textContent = '';
  const info = document.createElement('span');
  const btn = document.createElement('button');
  const off = b.source === 'local' ? b : b.offline;
  if (off) {
    info.textContent = `已存在這台裝置（${off.chapters.length} 章），可離線收聽`;
    btn.textContent = '移除離線檔';
    btn.onclick = () => removeOffline(b);
  } else {
    info.textContent = b.source === 'drive' ? '目前從雲端硬碟串流（需要網路）' : '目前是從電腦串流';
    btn.textContent = '下載到這台裝置';
    btn.onclick = () => downloadOffline(b, btn);
  }
  box.append(info, btn);
}

async function downloadOffline(b, btn) {
  btn.disabled = true;
  try {
    const chapters = [];
    for (let i = 0; i < b.chapters.length; i++) {
      const c = b.chapters[i];
      btn.textContent = `下載中 ${i + 1}/${b.chapters.length}`;
      const fromDrive = b.source === 'drive';
      const mp3 = fromDrive ? await drive.mp3(b, i) : await (await fetch(BOOKS_BASE + encPath(c.mp3))).blob();
      const mp3Key = `${b.id}/${i}.mp3`;
      await idb.putFile(mp3Key, mp3);
      let vttKey = null;
      if (c.vtt) {
        vttKey = `${b.id}/${i}.vtt`;
        await idb.putFile(vttKey, fromDrive ? await drive.vtt(b, i) : await (await fetch(BOOKS_BASE + encPath(c.vtt))).text());
      }
      chapters.push({ title: c.title, duration: c.duration, mp3Key, vttKey });
    }
    const rec = { id: b.id, title: b.title, total: b.total, chapters, savedAt: Date.now() };
    await idb.putBook(rec);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    b.offline = rec;
    toast('已下載，可離線收聽');
  } catch (e) {
    if (e instanceof DriveAuthError) { $('dlgChapters').close(); onDriveExpired(); return; }
    toast('下載失敗：' + e.message, 4000);
  }
  renderOfflineBox();
}

async function removeOffline(b) {
  const off = b.source === 'local' ? b : b.offline;
  if (!confirm(`從這台裝置移除「${b.title}」的離線檔？${b.source === 'local' && !b.server ? '\n（這本書沒有伺服器版本，移除後需重新匯入）' : ''}`)) return;
  for (const c of off.chapters) { await idb.delFile(c.mp3Key); if (c.vttKey) await idb.delFile(c.vttKey); }
  await idb.delBook(b.id);
  $('dlgChapters').close();
  toast('已移除離線檔');
  if (b.source === 'local' && !b.server) { audio.pause(); audio.removeAttribute('src'); state.book = null; showView('library'); }
  await loadLibrary();
  if (state.book) state.book = state.books.find((x) => x.id === state.book.id) || state.book;
}

/* ---------------- 匯入（zip / 多檔 / 資料夾） ---------------- */
// entries: [{ path: '書名/mp3/01_x.mp3', name: '01_x.mp3', blob }]
async function importEntries(entries, fallbackName) {
  const meta = entries.find((e) => e.name === 'book.json');
  let bookMeta = null;
  if (meta) { try { bookMeta = JSON.parse(await meta.blob.text()); } catch { /* 忽略 */ } }
  const groups = new Map();
  for (const e of entries) {
    const parts = e.path.split('/').filter(Boolean);
    parts.pop();
    if (parts[parts.length - 1] === 'mp3') parts.pop();
    const bookName = (bookMeta && bookMeta.title) || parts[parts.length - 1] || fallbackName || '匯入的書';
    if (!groups.has(bookName)) groups.set(bookName, []);
    groups.get(bookName).push(e);
  }
  let n = 0;
  for (const [name, es] of groups) {
    const mp3s = es.filter((e) => /\.mp3$/i.test(e.name) && !/_試聽\.mp3$/.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }));
    if (!mp3s.length) continue;
    const vtts = new Map(es.filter((e) => /\.vtt$/i.test(e.name)).map((e) => [e.name.replace(/\.vtt$/i, ''), e]));
    const titles = bookMeta && bookMeta.chapters ? Object.fromEntries(bookMeta.chapters.map((c) => [c.file, c.title])) : {};
    // 同一本書重複匯入：先清掉舊檔
    const old = (await idb.allBooks()).find((b) => b.id === name);
    if (old) for (const c of old.chapters) { await idb.delFile(c.mp3Key); if (c.vttKey) await idb.delFile(c.vttKey); }
    const chapters = [];
    for (let i = 0; i < mp3s.length; i++) {
      const m = mp3s[i], stem = m.name.replace(/\.mp3$/i, '');
      toast(`匯入「${name}」${i + 1}/${mp3s.length}`, 60000);
      const blob = m.blob.type ? m.blob : new Blob([m.blob], { type: 'audio/mpeg' });
      const mp3Key = `${name}/${i}.mp3`;
      await idb.putFile(mp3Key, blob);
      let vttKey = null, duration = null;
      const v = vtts.get(stem);
      if (v) {
        const text = await v.blob.text();
        vttKey = `${name}/${i}.vtt`;
        await idb.putFile(vttKey, text);
        const cs = parseVtt(text);
        duration = cs.length ? cs[cs.length - 1].end : null;
      }
      chapters.push({ title: titles[stem] || stem.replace(/^\d+_/, ''), duration, mp3Key, vttKey });
    }
    await idb.putBook({ id: name, title: name, total: (bookMeta && bookMeta.total) || chapters.length, chapters, savedAt: Date.now() });
    n++;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  toast(n ? `已匯入 ${n} 本書，可離線收聽` : '沒有找到 mp3 檔', 3500);
  await loadLibrary();
}

// 極簡 zip 讀取：只讀中央目錄，逐檔用 File.slice 取出，不會把整個 zip 讀進記憶體
async function readZip(file) {
  const u8 = async (start, len) => new Uint8Array(await file.slice(start, start + len).arrayBuffer());
  const tailLen = Math.min(file.size, 65557);
  const tail = await u8(file.size - tailLen, tailLen);
  const dv = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('不是有效的 zip 檔');
  let count = dv.getUint16(eocd + 10, true), cdSize = dv.getUint32(eocd + 12, true), cdOff = dv.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff) { // ZIP64
    const loc = eocd - 20;
    if (dv.getUint32(loc, true) !== 0x07064b50) throw new Error('不支援的 zip 格式');
    const z64Off = Number(dv.getBigUint64(loc + 8, true));
    const z = new DataView((await u8(z64Off, 56)).buffer);
    count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
  }
  const cd = await u8(cdOff, cdSize), cdv = new DataView(cd.buffer);
  const utf8 = new TextDecoder('utf-8'), big5 = (() => { try { return new TextDecoder('big5'); } catch { return utf8; } })();
  const out = [];
  let p = 0;
  for (let k = 0; k < count; k++) {
    if (cdv.getUint32(p, true) !== 0x02014b50) break;
    const flags = cdv.getUint16(p + 8, true), method = cdv.getUint16(p + 10, true);
    let csize = cdv.getUint32(p + 20, true), usize = cdv.getUint32(p + 24, true);
    const nlen = cdv.getUint16(p + 28, true), xlen = cdv.getUint16(p + 30, true), clen = cdv.getUint16(p + 32, true);
    let lho = cdv.getUint32(p + 42, true);
    const nameBytes = cd.subarray(p + 46, p + 46 + nlen);
    let path;
    if (flags & 0x800) path = utf8.decode(nameBytes);
    else { try { path = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); } catch { path = big5.decode(nameBytes); } }
    // ZIP64 額外欄位
    let x = p + 46 + nlen; const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = cdv.getUint16(x, true), sz = cdv.getUint16(x + 2, true);
      if (id === 0x0001) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(cdv.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cdv.getBigUint64(q, true)); q += 8; }
        if (lho === 0xffffffff) { lho = Number(cdv.getBigUint64(q, true)); }
      }
      x += 4 + sz;
    }
    p = xend + clen;
    if (path.endsWith('/')) continue;
    out.push({ path, method, csize, lho });
  }
  const entries = [];
  for (const e of out) {
    const name = e.path.split('/').pop();
    if (!/\.(mp3|vtt|json)$/i.test(name)) continue;
    const lh = new DataView((await u8(e.lho, 30)).buffer);
    const dataStart = e.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    let blob = file.slice(dataStart, dataStart + e.csize);
    if (e.method === 8) {
      if (!('DecompressionStream' in window)) throw new Error('這個瀏覽器無法解壓縮，請改用「選擇多個檔案」');
      blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    } else if (e.method !== 0) continue;
    const type = /\.mp3$/i.test(name) ? 'audio/mpeg' : 'text/plain';
    entries.push({ path: e.path, name, blob: new Blob([blob], { type }) });
  }
  return entries;
}

async function handleImport(kind, files) {
  if (!files.length) return;
  try {
    if (kind === 'zip') {
      for (const f of files) {
        toast(`讀取 ${f.name}……`, 60000);
        const entries = await readZip(f);
        await importEntries(entries, f.name.replace(/(_手機匯入)?\.zip$/i, ''));
      }
    } else if (kind === 'files') {
      const name = prompt('這本書的名稱？', '匯入的書');
      if (!name) return;
      await importEntries(files.map((f) => ({ path: `${name}/${f.name}`, name: f.name, blob: f })), name);
    } else {
      await importEntries(files.map((f) => ({ path: f.webkitRelativePath || f.name, name: f.name, blob: f })));
    }
  } catch (e) {
    toast('匯入失敗：' + e.message, 5000);
  }
}

/* ---------------- 事件 ---------------- */
audio.addEventListener('timeupdate', () => { updateTime(); updateActive(); });
audio.addEventListener('play', setPlayIcon);
audio.addEventListener('pause', () => { setPlayIcon(); saveProgress(); sync.push(); });
audio.addEventListener('seeked', () => { updateActive(true); saveProgress(); });
audio.addEventListener('ended', () => {
  if (state.sleep && state.sleep.type === 'chapter') { setSleep(0); toast('本章結束，已暫停'); saveProgress(); return; }
  if (state.ch < state.book.chapters.length - 1) loadChapter(state.ch + 1, 0, true);
  else toast('全書聽完了');
});
audio.addEventListener('error', () => { if (audio.src) toast('音檔無法播放，請確認伺服器仍在執行'); });
let syncTick = 0;
setInterval(() => {
  if (audio.paused) return;
  saveProgress();
  if (++syncTick % 6 === 0) sync.push(); // 播放中每 30 秒同步一次
}, 5000);
window.addEventListener('pagehide', () => { saveProgress(); sync.push(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveProgress(); sync.push(); return; }
  // 回到這個分頁或 App：若沒在播放，拿其他裝置的最新進度
  if (audio.paused && sync.ready) {
    sync.pull().then((ch) => {
      if (!ch.length) return;
      if (!$('viewLibrary').hidden) renderLibrary();
      else if (state.book && ch.includes(state.book.id)) {
        const p = store.get('progress:' + state.book.id);
        toast('已接續其他裝置的進度');
        if (p.ch !== state.ch) loadChapter(Math.min(p.ch, state.book.chapters.length - 1), p.t, false);
        else if (audio.duration) { audio.currentTime = p.t; updateActive(true); }
      }
    });
  }
});

$('btnPlay').onclick = togglePlay;
$('btnBack15').onclick = () => skip(-15);
$('btnFwd30').onclick = () => skip(30);
$('btnPrev').onclick = () => (audio.currentTime > 5 ? (audio.currentTime = 0) : loadChapter(state.ch - 1));
$('btnNext').onclick = () => loadChapter(state.ch + 1);
$('btnRate').onclick = () => {
  const r = store.get('rate', 1);
  const next = RATES[(RATES.indexOf(r) + 1) % RATES.length] || 1;
  store.set('rate', next); audio.playbackRate = next; setRateLabel();
};
$('btnSleep').onclick = () => $('dlgSleep').showModal();
document.querySelectorAll('[data-sleep]').forEach((b) => (b.onclick = () => { $('dlgSleep').close(); setSleep(b.dataset.sleep); }));
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));
$('btnBack').onclick = () => { saveProgress(); showView('library'); renderLibrary(); };
$('btnChapters').onclick = openChapters;
$('btnImport').onclick = () => $('dlgImport').showModal();
const importInputs = { zip: 'fileImportZip', files: 'fileImportFiles', dir: 'fileImport' };
document.querySelectorAll('[data-import]').forEach((b) => (b.onclick = () => { $('dlgImport').close(); $(importInputs[b.dataset.import]).click(); }));
for (const [kind, id] of Object.entries(importInputs)) {
  $(id).onchange = (e) => { const fs = [...e.target.files]; e.target.value = ''; handleImport(kind, fs); };
}

const seekEl = $('seek');
seekEl.addEventListener('input', () => { seeking = true; paintSeek(); $('tCur').textContent = fmt((seekEl.value / 1000) * (audio.duration || 0)); });
seekEl.addEventListener('change', () => { if (audio.duration) audio.currentTime = (seekEl.value / 1000) * audio.duration; seeking = false; });

$('transcript').addEventListener('click', (e) => {
  const el = e.target.closest('.cue');
  if (!el) return;
  audio.currentTime = state.cues[+el.dataset.i].start + 0.01;
  state.follow = true; $('btnFollow').hidden = true;
  if (audio.paused) audio.play();
});
document.querySelector('main').addEventListener('scroll', () => {
  if (Date.now() - programmaticScroll < 900 || $('viewReader').hidden) return;
  state.follow = false;
  $('btnFollow').hidden = state.active < 0;
}, { passive: true });
$('btnFollow').onclick = () => { state.follow = true; $('btnFollow').hidden = true; scrollToCue(state.active); };

function setFont(delta) {
  const fs = Math.min(32, Math.max(15, store.get('fontSize', 21) + delta));
  store.set('fontSize', fs);
  document.documentElement.style.setProperty('--fs', fs + 'px');
  if (state.active >= 0) scrollToCue(state.active, 'auto');
}
$('btnFontDown').onclick = () => setFont(-1);
$('btnFontUp').onclick = () => setFont(1);

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea') || document.querySelector('dialog[open]') || !state.book) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowLeft') skip(-15);
  else if (e.code === 'ArrowRight') skip(30);
});

/* ---------------- 啟動 ---------------- */
if (store.get('fontSize', null)) document.documentElement.style.setProperty('--fs', store.get('fontSize') + 'px');
setRateLabel();
setPlayIcon();
showView('library');
(async () => {
  const r = drive.handleRedirect();
  if (r && r !== 'ok') toast(r, 4000);
  await loadLibrary();
  if (r === 'ok') {
    toast('已連線 Google 雲端硬碟');
    const resume = store.get('gdrive-resume', null);
    localStorage.removeItem('gdrive-resume');
    const b = resume && state.books.find((x) => x.id === resume);
    if (b) openBook(b); // 回到過期前正在聽的書（需要再按一次播放）
  }
})();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
