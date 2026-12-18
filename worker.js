/* ワーカー：Drive APIからの一覧取得、IndexedDBへのキャッシュ、差分更新、分析を担当します。
   画面（app.js）とは postMessage で通信します。ファイルの中身は一切読みません。 */
'use strict';
importScripts('common.js');

const FILE_FIELDS = 'id,name,mimeType,size,quotaBytesUsed,md5Checksum,modifiedTime,viewedByMeTime,parents,trashed,ownedByMe,driveId';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

let API_BASE = 'https://www.googleapis.com/drive/v3/';
let db = null;
let dbName = '';
let token = null;
let tokenWaiters = [];
let cancelFlag = false;
let running = false;

const post = (m) => self.postMessage(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Cancelled extends Error { constructor() { super('中断しました'); this.name = 'Cancelled'; } }
class ApiError extends Error {
  constructor(status, body) {
    super((body && body.error && body.error.message) || ('HTTP ' + status));
    this.name = 'ApiError';
    this.status = status;
  }
}

/* ---------- アクセストークン（更新は画面側に依頼する） ---------- */
function getToken() {
  if (token) return Promise.resolve(token);
  return new Promise((resolve, reject) => {
    tokenWaiters.push({ resolve, reject });
    if (tokenWaiters.length === 1) post({ ev: 'needToken' });
  });
}
function setToken(t) {
  token = t;
  const w = tokenWaiters; tokenWaiters = [];
  w.forEach((x) => x.resolve(t));
}
function rejectTokenWaiters() {
  const w = tokenWaiters; tokenWaiters = [];
  w.forEach((x) => x.reject(new Cancelled()));
}

/* ---------- IndexedDB ---------- */
function openDb(name) {
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open(name, 1);
    rq.onupgradeneeded = () => {
      const d = rq.result;
      // files_A/B, folders_A/B は「世代」。再取得中も古いキャッシュを残すため2世代を交互に使う。
      for (const s of ['files_A', 'files_B', 'folders_A', 'folders_B']) d.createObjectStore(s, { keyPath: 'i' });
      d.createObjectStore('meta', { keyPath: 'k' });
      d.createObjectStore('ignored', { keyPath: 'k' });
      d.createObjectStore('results', { keyPath: 'k' });
    };
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });
}
const rp = (rq) => new Promise((resolve, reject) => { rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error); });
const txDone = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new Error('保存に失敗しました（容量不足の可能性があります）'));
});
async function getMeta(k) { const r = await rp(db.transaction('meta').objectStore('meta').get(k)); return r ? r.v : undefined; }
async function put(store, obj) { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(obj); await txDone(tx); }
async function clearStores(names) {
  const tx = db.transaction(names, 'readwrite');
  for (const n of names) tx.objectStore(n).clear();
  await txDone(tx);
}
async function getState() { return (await getMeta('state')) || { active: null, snapshot: 0, scan: null }; }
async function putState(st) { await put('meta', { k: 'state', v: st }); }

async function scanStore(name, batch, cb, onBatch) {
  let last = null;
  for (;;) {
    if (cancelFlag) throw new Cancelled();
    const range = last === null ? undefined : IDBKeyRange.lowerBound(last, true);
    const rows = await rp(db.transaction(name).objectStore(name).getAll(range, batch));
    for (let j = 0; j < rows.length; j++) cb(rows[j]);
    if (onBatch) onBatch(rows.length);
    if (rows.length < batch) break;
    last = rows[rows.length - 1].i;
    if (last === undefined || last === null) break;
  }
}

/* ---------- Drive API ---------- */
async function api(path, params) {
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  let delay = 800;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (cancelFlag) throw new Cancelled();
    const t = await getToken();
    let r;
    try {
      r = await fetch(url, { headers: { Authorization: 'Bearer ' + t } });
    } catch (e) {
      post({ ev: 'note', text: '通信エラーのため、少し待ってやり直しています…' });
      await sleep(delay); delay = Math.min(delay * 2, 30000);
      continue;
    }
    if (r.ok) return r.json();
    if (r.status === 401) { token = null; continue; } // 期限切れ → 画面側で再取得
    let body = null;
    try { body = await r.json(); } catch (_) { /* 本文なし */ }
    const reason = (body && body.error && body.error.errors && body.error.errors[0] && body.error.errors[0].reason) || '';
    const retriable = r.status === 429 || r.status >= 500 || (r.status === 403 && /rateLimit|quotaExceeded|backendError/i.test(reason));
    if (retriable) {
      post({ ev: 'note', text: 'Googleの利用制限のため待機しています（' + Math.round(delay / 1000) + '秒）…' });
      await sleep(delay + Math.random() * 300); delay = Math.min(delay * 2, 30000);
      continue;
    }
    throw new ApiError(r.status, body);
  }
  throw new Error('通信を繰り返し試みましたが失敗しました。時間をおいて「再開」してください（取得済みの分は保存されています）。');
}

/* 1件分を保存用の小さな形にする（i=id n=名前 m=MIME s=サイズ q=使用容量 h=md5 t=更新 v=最終閲覧 p=親 x=ビット(1:ゴミ箱 2:自分の所有) d=共有ドライブ） */
function compact(f) {
  const x = (f.trashed ? 1 : 0) | (f.ownedByMe ? 2 : 0);
  const p = (f.parents && f.parents[0]) || '';
  if (f.mimeType === FOLDER_MIME) return { folder: true, r: { i: f.id, n: f.name || '', p, x, d: f.driveId || '' } };
  const s = f.size ? Number(f.size) : 0;
  const q = f.quotaBytesUsed != null ? Number(f.quotaBytesUsed) : s;
  return {
    folder: false,
    r: {
      i: f.id, n: f.name || '', m: f.mimeType || '', s, q, h: f.md5Checksum || '',
      t: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
      v: f.viewedByMeTime ? Date.parse(f.viewedByMeTime) : 0,
      p, x, d: f.driveId || '',
    },
  };
}

async function fetchRootId() {
  try { return (await api('files/root', { fields: 'id' })).id || ''; }
  catch { return ''; }
}

/* ---------- 全件取得（途中再開に対応） ---------- */
/* ---------- 共有ドライブの名前 ----------
   drives.list（drive.readonly が必要）で、見える共有ドライブの id と名前を一度に取る。
   権限が足りない・失敗したときは null を返し、呼び出し側は files.get(driveId)（共有ドライブのルートフォルダ）にフォールバックする。 */
async function listDrives() {
  try {
    const out = {};
    let pt = '';
    do {
      const params = { pageSize: '100', fields: 'nextPageToken,drives(id,name)' };
      if (pt) params.pageToken = pt;
      const r = await api('drives', params);
      for (const d of r.drives || []) out[d.id] = d.name || '';
      pt = r.nextPageToken || '';
    } while (pt);
    return out;
  } catch (e) { if (e instanceof Cancelled) throw e; return null; }
}
async function refreshDriveNames(gen) {
  // 名前は drives.list の結果だけを使う。files.get(driveId) はルートフォルダの汎用名（「ドライブ」など）が返るので使わない。
  try {
    const ids = new Set();
    for (const store of ['files_' + gen, 'folders_' + gen]) {
      await scanStore(store, 5000, (r) => { if (r.d) ids.add(r.d); });
    }
    const old = (await getMeta('drives')) || {};
    const listed = await listDrives();
    if (!listed) return false; // 取れなかったら、いまある名前は触らない
    const next = {};
    for (const id of ids) if (listed[id]) next[id] = listed[id];
    const changed = JSON.stringify(Object.entries(next).sort()) !== JSON.stringify(Object.entries(old).sort());
    if (changed) await put('meta', { k: 'drives', v: next });
    return changed;
  } catch (e) { if (e instanceof Cancelled) throw e; return false; }
}

function driveList(sc) {
  const nm = (id) => (sc.driveNames || {})[id] || '';
  const units = sc.units || [];
  if (units.some((u) => u.k === 'drive')) {
    // ドライブごとに取得している場合：待機中・取得中・完了・失敗が分かる
    const cur = units.find((u) => !u.done);
    return units.filter((u) => u.k === 'drive').map((u) => ({
      id: u.id, name: nm(u.id), count: (sc.drives || {})[u.id] || 0,
      state: u.err ? 'error' : u.done ? 'done' : u === cur ? 'active' : 'wait', err: u.err || '' }));
  }
  // 旧形式（全ドライブをまとめて取得）：完了の判定はできない
  return Object.entries(sc.drives || {}).map(([id, count]) => ({ id, name: nm(id), count, state: '' })).sort((x, y) => y.count - x.count);
}

async function doScan(a) {
  let st = await getState();
  let sc = st.scan;
  if (a.fresh || !sc) {
    const gen = st.active === 'A' ? 'B' : 'A';
    // 取得前に「変更履歴の起点」を控えておく。取得中に起きた変更は、あとで差分更新が拾う。
    const sp = await api('changes/startPageToken', { supportsAllDrives: 'true' });
    await clearStores(['files_' + gen, 'folders_' + gen]);
    sc = { gen, pageToken: '', done: false, count: 0, folders: 0, startedAt: Date.now(), startPageToken: sp.startPageToken, includeShared: !!a.includeShared, bytes: 0, drives: {}, driveNames: {}, units: [{ k: 'user', pt: '', done: false }] };
    if (a.includeShared) {
      // 共有ドライブは、ドライブごとに取得する（ドライブごとの完了が分かり、失敗したドライブだけを切り分けられる）
      const listed = await listDrives();
      if (listed) {
        for (const [id, nm] of Object.entries(listed)) { sc.driveNames[id] = nm; sc.drives[id] = 0; sc.units.push({ k: 'drive', id, pt: '', done: false }); }
      } else sc.units = [{ k: 'all', pt: '', done: false }]; // 一覧が取れないときは、従来どおりまとめて取得
    }
    st.scan = sc;
    await putState(st);
  }
  // 進み具合の目安に使う「ここまでに取得した所有ファイルの容量」。古い保存状態から再開した場合は、保存済みの分から数え直す。
  if (typeof sc.bytes !== 'number') {
    sc.bytes = 0;
    await scanStore('files_' + sc.gen, 5000, (f) => { if (f.x & 2) sc.bytes += f.q; }, () => {});
  }
  sc.expectedBytes = Number(a.expectedBytes) || sc.expectedBytes || 0;
  if (!sc.drives) { sc.drives = {}; sc.driveNames = {}; } // 古い保存状態から再開した場合
  if (!sc.units) {
    // 旧形式で取得が途中の場合も、そのまま続きから再開できるようにする（自分＋共有ドライブをまとめて取得していた分）
    sc.units = [{ k: sc.includeShared ? 'all' : 'user', pt: sc.pageToken || '', done: !!sc.done }];
    if (sc.includeShared) {
      const listed = await listDrives(); // 古い方式で入った名前（ルートフォルダの汎用名）は捨てて、正しい名前に替える
      sc.driveNames = listed ? Object.assign({}, listed) : {};
      if (listed) for (const id of Object.keys(listed)) if (!(id in sc.drives)) sc.drives[id] = 0;
    }
  }
  const t0 = Date.now();
  const n0 = sc.count, b0 = sc.bytes;
  // 直近60秒の速さで残り時間を見積もる（中断・再ログイン待ち・再開をまたいでも、全体の平均に引きずられない）
  const samples = [];
  const recentRate = () => {
    const now = Date.now();
    samples.push([now, sc.bytes]);
    while (samples.length > 2 && now - samples[0][0] > 60000) samples.shift();
    const [t1, b1] = samples[0];
    return now > t1 ? (sc.bytes - b1) / ((now - t1) / 1000) : 0;
  };
  const postProgress = () => {
    const el = (Date.now() - t0) / 1000;
    const drivesUnits = sc.units.filter((u) => u.k === 'drive');
    post({ ev: 'progress', phase: 'scan', count: sc.count, elapsed: el, rate: el > 0 ? (sc.count - n0) / el : 0,
      bytes: sc.bytes, expected: sc.expectedBytes, bytesRate: recentRate(), drives: driveList(sc),
      userDone: !!(sc.units.find((u) => u.k === 'user') || {}).done, perDrive: drivesUnits.length > 0,
      drivesDone: drivesUnits.filter((u) => u.done).length, drivesTotal: drivesUnits.length,
      text: DC.fmtNum(sc.count) + ' 件を取得しました' });
  };
  let cur;
  while ((cur = sc.units.find((u) => !u.done))) {
    const params = { pageSize: '1000', fields: 'nextPageToken,files(' + FILE_FIELDS + ')', spaces: 'drive', supportsAllDrives: 'true' };
    if (cur.k === 'all') { params.corpora = 'allDrives'; params.includeItemsFromAllDrives = 'true'; }
    else if (cur.k === 'drive') { params.corpora = 'drive'; params.driveId = cur.id; params.includeItemsFromAllDrives = 'true'; }
    else params.corpora = 'user';
    if (cur.pt) params.pageToken = cur.pt;
    let resp;
    try { resp = await api('files', params); }
    catch (e) {
      // 1つの共有ドライブだけが読めない（権限・削除など）場合は、そのドライブを失敗として記録して、他のドライブの取得を続ける
      if (cur.k === 'drive' && (e.status === 403 || e.status === 404)) {
        cur.done = true; cur.err = e.message || ('HTTP ' + e.status);
        st.scan = sc; await putState(st); postProgress();
        continue;
      }
      throw e;
    }
    const files = resp.files || [];
    for (const f of files) if (f.driveId) sc.drives[f.driveId] = (sc.drives[f.driveId] || 0) + 1;
    const tx = db.transaction(['files_' + sc.gen, 'folders_' + sc.gen, 'meta'], 'readwrite');
    const fs = tx.objectStore('files_' + sc.gen);
    const ds = tx.objectStore('folders_' + sc.gen);
    for (const f of files) {
      const c = compact(f);
      if (c.folder) { ds.put(c.r); sc.folders++; } else { fs.put(c.r); if (c.r.x & 2) sc.bytes += c.r.q; }
    }
    sc.count += files.length;
    cur.pt = resp.nextPageToken || '';
    cur.done = !resp.nextPageToken;
    sc.done = !sc.units.some((u) => !u.done);
    st.scan = sc;
    tx.objectStore('meta').put({ k: 'state', v: st });
    await txDone(tx); // ページ単位で原子的に保存。ここまでが「再開できる地点」。
    postProgress();
    if (!sc.done && cancelFlag) throw new Cancelled();
  }
  if (sc.includeShared) {
    await refreshDriveNames(sc.gen); // 取得中に名前が取れなかった分を取り直す
    const names = (await getMeta('drives')) || {};
    st.sharedDrives = Object.entries(sc.drives || {}).map(([id, count]) => {
      const u = sc.units.find((x) => x.k === 'drive' && x.id === id);
      return { id, name: names[id] || (sc.driveNames || {})[id] || '', count, err: (u && u.err) || '' };
    }).sort((x, y) => y.count - x.count);
  } else st.sharedDrives = [];
  const old = st.active;
  st.active = sc.gen;
  if (!st.rootId) st.rootId = await fetchRootId();
  st.changesToken = sc.startPageToken;
  st.includeShared = sc.includeShared;
  st.lastFullScanAt = Date.now();
  st.lastUpdateAt = Date.now();
  st.fileCount = sc.count - sc.folders;
  st.folderCount = sc.folders;
  st.snapshot = (st.snapshot || 0) + 1;
  st.scan = null;
  await putState(st);
  if (old) await clearStores(['files_' + old, 'folders_' + old]); // 新しい世代が完成してから古い世代を消す
  return st;
}

/* ---------- 差分更新（Changes API） ---------- */
async function doUpdate() {
  const st = await getState();
  if (!st.active || !st.changesToken) throw new Error('キャッシュがありません。先に一覧を取得してください。');
  const gen = st.active;
  let pageToken = st.changesToken;
  let total = 0;
  const t0 = Date.now();
  for (;;) {
    let resp;
    try {
      resp = await api('changes', {
        pageToken, pageSize: '1000', includeRemoved: 'true', spaces: 'drive', supportsAllDrives: 'true',
        includeItemsFromAllDrives: st.includeShared ? 'true' : 'false',
        fields: 'nextPageToken,newStartPageToken,changes(fileId,removed,file(' + FILE_FIELDS + '))',
      });
    } catch (e) {
      if (e.status === 400 || e.status === 404 || e.status === 410) {
        const err = new Error('変更履歴の保存期限が切れたため、差分更新ができません。「全件取り直し」を実行してください。');
        err.needFull = true; throw err;
      }
      throw e;
    }
    const changes = resp.changes || [];
    const tx = db.transaction(['files_' + gen, 'folders_' + gen, 'meta'], 'readwrite');
    const fs = tx.objectStore('files_' + gen);
    const ds = tx.objectStore('folders_' + gen);
    for (const ch of changes) {
      if (!ch.fileId) continue; // 共有ドライブ自体の変更（changeType=drive）には fileId がない。キーなしで delete すると「No valid key…」になる
      const f = ch.file;
      if (ch.removed || !f || (!st.includeShared && f.driveId)) { fs.delete(ch.fileId); ds.delete(ch.fileId); continue; }
      const c = compact(f);
      if (c.folder) { fs.delete(f.id); ds.put(c.r); } else { ds.delete(f.id); fs.put(c.r); }
    }
    total += changes.length;
    st.changesToken = resp.nextPageToken || resp.newStartPageToken || pageToken;
    tx.objectStore('meta').put({ k: 'state', v: st });
    await txDone(tx);
    post({ ev: 'progress', phase: 'update', count: total, elapsed: (Date.now() - t0) / 1000,
      text: DC.fmtNum(total) + ' 件の変更を反映しました' });
    if (!resp.nextPageToken) break;
    pageToken = resp.nextPageToken;
    if (cancelFlag) throw new Cancelled();
  }
  st.fileCount = await rp(db.transaction('files_' + gen).objectStore('files_' + gen).count());
  st.folderCount = await rp(db.transaction('folders_' + gen).objectStore('folders_' + gen).count());
  st.lastUpdateAt = Date.now();
  const namesChanged = st.includeShared ? await refreshDriveNames(gen) : false; // 名前が取れたら、再分析で表示に反映する
  let rootIdChanged = false;
  if (!st.rootId) {
    const rid = await fetchRootId();
    if (rid) { st.rootId = rid; rootIdChanged = true; }
  }
  if (total > 0 || namesChanged || rootIdChanged) st.snapshot = (st.snapshot || 0) + 1;
  st.lastChangeCount = total;
  await putState(st);
  return st;
}

/* ---------- 分析 ---------- */
const VER_RE = /(?:^|[\s_\-.])(?:v\d+(?:\.\d+)*|ver\d+|final\d*|copy|コピー|\d{8}|\d{4}[-_.]\d{2}[-_.]\d{2}|old|backup|bak|最新|最終)(?=$|[\s_\-.])/gi;
function splitName(n) { const dot = n.lastIndexOf('.'); return dot > 0 ? [n.slice(0, dot), n.slice(dot + 1).toLowerCase()] : [n, '']; }
function normStem(stem) {
  return stem.replace(/\s*\(\d+\)\s*$/, '').replace(VER_RE, '').replace(/[\s_\-.]+$/, '').toLowerCase();
}
const UNITS = { trash: 'ファイル', filePattern: 'ファイル', derivedPairs: 'ファイル', folderPattern: 'フォルダ', dupFolders: 'フォルダ', duplicates: '個の余分なコピー', versionSeries: '個の旧版' };
function pushBounded(list, rec, K) {
  list.push(rec);
  if (list.length > K * 2 + 200) { list.sort((a, b) => b.q - a.q); list.length = K; }
}

/* フォルダの木と、パス・除外・範囲の判定を用意する（分析・試し実行・検索で共有） */
async function buildTree(G, opt, ignoreIds, quiet) {
  if (!quiet) post({ ev: 'progress', phase: 'analyze', text: 'フォルダ構造を読み込み中…' });
  const folders = await rp(db.transaction('folders_' + G).objectStore('folders_' + G).getAll());
  const driveNames = (await getMeta('drives')) || {};
  const rootId = (await getState()).rootId || '';
  const nF = folders.length;
  const fIdx = new Map();
  for (let k = 0; k < nF; k++) fIdx.set(folders[k].i, k);
  const par = new Int32Array(nF).fill(-1);
  for (let k = 0; k < nF; k++) {
    const p = folders[k].p;
    if (p) { const j = fIdx.get(p); if (j !== undefined && j !== k) par[k] = j; }
  }
  const firstChild = new Int32Array(nF).fill(-1);
  const nextSib = new Int32Array(nF).fill(-1);
  for (let k = nF - 1; k >= 0; k--) { const p = par[k]; if (p >= 0) { nextSib[k] = firstChild[p]; firstChild[p] = k; } }
  const order = new Int32Array(nF); // 親が必ず子より先に来る順
  let oc = 0;
  {
    const stack = [];
    for (let k = 0; k < nF; k++) if (par[k] < 0) stack.push(k);
    while (stack.length) {
      const k = stack.pop();
      order[oc++] = k;
      for (let c = firstChild[k]; c >= 0; c = nextSib[c]) stack.push(c);
    }
  }

  const pathCache = new Array(nF);
  const rootLabel = (rec) => ((!rec.p || (rootId && rec.p === rootId)) ? ((rec.x & 2) ? 'マイドライブ' : '共有アイテム') : (rec.d ? (driveNames[rec.d] || '共有ドライブ') : '(親フォルダ不明)'));
  function folderPath(k, depth) {
    let s = pathCache[k];
    if (s !== undefined) return s;
    const f = folders[k];
    const d = depth || 0;
    const base = (par[k] >= 0 && d < 200) ? folderPath(par[k], d + 1) : rootLabel(f);
    s = base + '/' + f.n;
    pathCache[k] = s;
    return s;
  }
  function filePath(r) {
    const pi = r.pi !== undefined ? r.pi : (r.p ? (fIdx.get(r.p) ?? -1) : -1);
    return (pi >= 0 ? folderPath(pi) : rootLabel(r)) + '/' + r.n;
  }

  // 除外・対象範囲
  const excl = new Uint8Array(nF);
  const inScope = new Uint8Array(nF);
  const exMatch = DC.compileNames(opt.excludeFolderNames);
  const prefix = String(opt.scopePrefix || '').trim().replace(/\/+$/, '').toLowerCase();
  for (let o = 0; o < oc; o++) {
    const k = order[o], p = par[k];
    excl[k] = ((p >= 0 && excl[p]) || ignoreIds.has(folders[k].i) || (exMatch && exMatch(folders[k].n))) ? 1 : 0;
    if (!prefix) inScope[k] = 1;
    else { const pl = folderPath(k).toLowerCase(); inScope[k] = (pl === prefix || pl.startsWith(prefix + '/')) ? 1 : 0; }
  }
  // 名前に一致するフォルダのうち、一番外側のもの（入れ子の中身はそこにまとめる）
  function rootArray(match) {
    const arr = new Int32Array(nF).fill(-1);
    for (let o = 0; o < oc; o++) {
      const k = order[o], p = par[k];
      arr[k] = (p >= 0 && arr[p] >= 0) ? arr[p] : (match(folders[k].n) ? k : -1);
    }
    return arr;
  }

  return { folders, nF, fIdx, par, order, oc, rootLabel, folderPath, filePath, rootArray, excl, inScope, prefix };
}

async function doAnalyze(a) {
  const prof = a.profile || { rules: [], options: {} };
  const opt = Object.assign({ ownedOnly: true, scopePrefix: '', excludeFolderNames: [] }, prof.options || {});
  const st = await getState();
  if (!st.active) throw new Error('キャッシュがありません。先にDriveの一覧を取得してください。');
  const G = st.active;
  const quiet = !!a.preview;
  const t0 = Date.now();

  const ignoreRows = await rp(db.transaction('ignored').objectStore('ignored').getAll());
  const ignore = new Set(ignoreRows.map((r) => r.k));
  const ignoreIds = new Set();
  for (const k of ignore) if (k.startsWith('id:')) ignoreIds.add(k.slice(3));

  const T = await buildTree(G, opt, ignoreIds, quiet);
  const { folders, nF, fIdx, par, order, oc, rootLabel, folderPath, filePath, rootArray, excl, inScope, prefix } = T;

  /* ----- ルールの準備 ----- */
  let curRec = null;
  const getRec = (f, pi) => curRec || (curRec = { i: f.i, n: f.n, pi, p: f.p, x: f.x, d: f.d, s: f.s, q: f.q, t: f.t, v: f.v, h: f.h });
  const parentKey = (pi, p) => (pi >= 0 ? pi : 'u' + p);

  const ago = (f) => Math.floor((now0 - (f.t > f.v ? f.t : f.v)) / 86400000);
  const now0 = Date.now();
  const whyFile = (o, f) => {
    const b = [];
    if (o.names) { const w = o.names.which(f.n); if (w >= 0) b.push('名前が「' + o.names.patterns[w] + '」に一致'); }
    if (o.minBytes) b.push(DC.fmtBytes(f.q) + '（' + DC.fmtBytes(o.minBytes) + ' 以上）');
    if (o.ageMs) b.push('更新・閲覧とも ' + ago(f) + ' 日以上前（条件 ' + o.P.olderThanDays + ' 日）');
    if (o.hasInF) b.push('「' + o.P.inFolderNames.filter((x) => String(x).trim()).join('」「') + '」の配下');
    return b.join(' ・ ') || '条件なし（すべてのファイル）';
  };
  const rules = [];
  for (const r of (prof.rules || [])) {
    if (r.enabled === false || !DC.RULE_TYPES[r.type]) continue;
    const P = Object.assign(DC.defaultParams(r.type), r.params || {});
    const o = {
      r, P, type: r.type,
      topN: Math.max(1, Number(P.topN) || 100),
      minBytes: (Number(P.minSizeMB) || 0) * 1048576,
      ageMs: (Number(P.olderThanDays) || 0) * 86400000,
      names: P.fileNames ? DC.compileNames(P.fileNames) : null,
      hasInF: !!(P.inFolderNames && P.inFolderNames.some((s) => String(s).trim())),
      inRoot: null,
    };
    if (o.hasInF) { const m = DC.compileNames(P.inFolderNames); o.inRoot = m ? rootArray(m) : null; }
    const inOk = (pi) => !o.hasInF || (o.inRoot && pi >= 0 && o.inRoot[pi] >= 0);

    if (o.type === 'trash') {
      o.list = []; o.total = 0; o.count = 0;
    } else if (o.type === 'folderPattern') {
      const m = DC.compileNames(P.names);
      o.m = m;
      o.root = m ? rootArray(m) : null;
      o.acc = new Map();
      o.on = (f, pi) => {
        if (!o.root || pi < 0) return;
        const root = o.root[pi];
        if (root < 0) return;
        let x = o.acc.get(root);
        if (x === undefined) { x = [0, 0]; o.acc.set(root, x); }
        x[0]++; x[1] += f.q;
      };
    } else if (o.type === 'filePattern') {
      o.list = []; o.total = 0; o.count = 0; o.fmap = new Map();
      const gb = P.groupBy || 'file';
      o.on = (f, pi, age) => {
        if (f.q < o.minBytes) return;
        if (o.names && !o.names(f.n)) return;
        if (o.ageMs && age < o.ageMs) return;
        if (!inOk(pi)) return;
        o.total += f.q; o.count++;
        if (gb === 'file') pushBounded(o.list, getRec(f, pi), o.topN);
        else {
          let key;
          if (gb === 'folder') key = pi;
          else {
            const w = o.names ? o.names.which(f.n) : -1;
            key = w >= 0 ? o.names.patterns[w] : (splitName(f.n)[1] ? '*.' + splitName(f.n)[1] : '(拡張子なし)');
          }
          let x = o.fmap.get(key);
          if (x === undefined) { x = [0, 0]; o.fmap.set(key, x); }
          x[0]++; x[1] += f.q;
        }
      };
    } else if (o.type === 'duplicates') {
      o.list = [];
      o.on = (f, pi) => {
        if (!f.h || f.s === 0 || f.s < o.minBytes) return;
        if (o.names && !o.names(f.n)) return;
        if (!inOk(pi)) return;
        o.list.push(getRec(f, pi));
      };
    } else if (o.type === 'dupFolders') {
      o.list = [];
      o.on = (f, pi) => { if (f.h && f.s > 0 && f.s >= o.minBytes) o.list.push(getRec(f, pi)); };
    } else if (o.type === 'versionSeries') {
      o.list = [];
      o.on = (f, pi) => {
        if (f.s < o.minBytes) return;
        if (o.names && !o.names(f.n)) return;
        o.list.push(getRec(f, pi));
      };
    } else if (o.type === 'derivedPairs') {
      o.pairs = [];
      for (const line of (P.pairs || [])) {
        const parts = String(line).split('|').map((s) => s.trim().toLowerCase());
        if (parts.length === 2 && parts[0] && parts[1]) o.pairs.push({ a: parts[0].replace(/^\./, ''), b: parts[1] === '<folder>' ? '<folder>' : parts[1].replace(/^\./, '') });
      }
      o.aExt = new Set(o.pairs.map((x) => x.a));
      o.bExt = new Set(o.pairs.filter((x) => x.b !== '<folder>').map((x) => x.b));
      o.aList = []; o.bSet = new Set();
      o.on = (f, pi) => {
        const [stem, ext] = splitName(f.n);
        if (!ext) return;
        if (o.aExt.has(ext) && f.s >= o.minBytes) o.aList.push(getRec(f, pi));
        if (o.bExt.has(ext)) o.bSet.add(parentKey(pi, f.p) + '\0' + stem.toLowerCase() + '\0' + ext);
      };
    }
    rules.push(o);
  }
  const trashRules = rules.filter((o) => o.type === 'trash');
  const fileRules = rules.filter((o) => o.type !== 'trash');

  /* ----- ファイルを1回だけ読んで集計 ----- */
  const own = new Float64Array(nF);
  const ownCnt = new Float64Array(nF);
  const byType = new Map(DC.CATEGORIES.map(([k]) => [k, [0, 0]]));
  let totalFiles = 0, totalBytes = 0, trashBytes = 0, trashCount = 0, otherCount = 0, seen = 0;
  let skipExclN = 0, skipExclB = 0, skipScopeN = 0, skipScopeB = 0, skipIgnN = 0, skipIgnB = 0;
  const now = Date.now();

  const handle = (f) => {
    if (opt.ownedOnly && !(f.x & 2) && !f.d) { otherCount++; return; }
    if (f.x & 1) {
      trashBytes += f.q; trashCount++;
      for (const o of trashRules) { o.total += f.q; o.count++; pushBounded(o.list, f, o.topN); }
      return;
    }
    totalFiles++; totalBytes += f.q;
    const cat = byType.get(DC.categoryOf(f.m, f.n));
    cat[0]++; cat[1] += f.q;
    const pi = f.p ? (fIdx.get(f.p) ?? -1) : -1;
    if (pi >= 0) { own[pi] += f.q; ownCnt[pi]++; }
    if (ignoreIds.size && ignoreIds.has(f.i)) { skipIgnN++; skipIgnB += f.q; return; }
    if (pi >= 0) {
      if (excl[pi]) { skipExclN++; skipExclB += f.q; return; }
      if (!inScope[pi]) { skipScopeN++; skipScopeB += f.q; return; }
    } else if (prefix) { skipScopeN++; skipScopeB += f.q; return; }
    curRec = null;
    const age = now - (f.t > f.v ? f.t : f.v);
    for (let j = 0; j < fileRules.length; j++) fileRules[j].on(f, pi, age);
  };
  await scanStore('files_' + G, 5000, handle, (n) => {
    seen += n;
    if (!quiet) post({ ev: 'progress', phase: 'analyze', count: seen, text: 'ファイルを集計中… ' + DC.fmtNum(seen) + ' 件' });
  });

  /* ----- フォルダごとの累計（容量マップ・重複フォルダ判定で使う） ----- */
  if (!quiet) post({ ev: 'progress', phase: 'analyze', text: '結果をまとめています…' });
  const cum = Float64Array.from(own);
  const cumCnt = Float64Array.from(ownCnt);
  for (let o = oc - 1; o >= 0; o--) {
    const k = order[o], p = par[k];
    if (p >= 0) { cum[p] += cum[k]; cumCnt[p] += cumCnt[k]; }
  }

  /* ----- ルールごとの結果 ----- */
  const out = [];
  for (const o of rules) {
    let items = [], totalB = 0, totalC = 0, countText = '';
    switch (o.type) {
      case 'trash': {
        o.list.sort((x, y) => y.q - x.q);
        items = o.list.slice(0, o.topN).map((f) => ({ kind: 'file', key: 'id:' + f.i, id: f.i, path: filePath(f), bytes: f.q, mtime: f.t, cnt: 1, why: 'ゴミ箱に入っている' }));
        totalB = o.total; totalC = o.count; countText = DC.fmtNum(o.count) + ' ファイル';
        break;
      }
      case 'folderPattern': {
        const arr = [];
        for (const [root, x] of o.acc) { if (x[1] >= o.minBytes) { arr.push([root, x[0], x[1]]); totalB += x[1]; totalC++; } }
        arr.sort((p, q) => q[2] - p[2]);
        items = arr.slice(0, o.topN).map(([root, c, b]) => ({
          kind: 'folder', key: 'id:' + folders[root].i, id: folders[root].i, path: folderPath(root), bytes: b, count: c, cnt: 1,
          why: 'フォルダ名「' + folders[root].n + '」が「' + (o.m ? o.m.patterns[Math.max(0, o.m.which(folders[root].n))] : '') + '」に一致 ・ 中身の合計 ' + DC.fmtBytes(b),
        }));
        countText = DC.fmtNum(totalC) + ' フォルダ';
        break;
      }
      case 'filePattern': {
        totalB = o.total; totalC = o.count;
        const gb = o.P.groupBy || 'file';
        if (gb === 'file') {
          o.list.sort((x, y) => y.q - x.q);
          items = o.list.slice(0, o.topN).map((f) => ({ kind: 'file', key: 'id:' + f.i, id: f.i, path: filePath(f), bytes: f.q, mtime: f.t, vtime: f.v, cnt: 1, why: whyFile(o, f) }));
          countText = DC.fmtNum(o.count) + ' ファイル';
        } else if (gb === 'folder') {
          const arr = [...o.fmap].sort((p, q) => q[1][1] - p[1][1]).slice(0, o.topN);
          items = arr.map(([pi, x]) => pi >= 0
            ? { kind: 'folder', key: 'id:' + folders[pi].i, id: folders[pi].i, path: folderPath(pi), bytes: x[1], count: x[0], partial: true, cnt: x[0], why: '条件に合うファイルを含むフォルダ（直下のみ）' }
            : { kind: 'label', label: '（フォルダに入っていないファイル）', bytes: x[1], count: x[0] });
          countText = DC.fmtNum(o.count) + ' ファイル（' + DC.fmtNum(o.fmap.size) + ' フォルダ）';
        } else {
          const arr = [...o.fmap].sort((p, q) => q[1][1] - p[1][1]).slice(0, o.topN);
          items = arr.map(([label, x]) => ({ kind: 'label', label, bytes: x[1], count: x[0], why: o.names ? '名前が「' + label + '」に一致するファイルの合計（個別の一覧は出しません）' : '拡張子ごとの合計（個別の一覧は出しません）' }));
          countText = DC.fmtNum(o.count) + ' ファイル';
        }
        break;
      }
      case 'duplicates': {
        const groups = new Map();
        for (const r of o.list) { let g = groups.get(r.h); if (!g) { g = []; groups.set(r.h, g); } g.push(r); }
        const arr = [];
        for (const [h, g] of groups) {
          if (g.length < 2 || ignore.has('md5:' + h)) continue;
          const wasted = g[0].s * (g.length - 1);
          totalB += wasted; totalC += g.length - 1;
          arr.push([h, g, wasted]);
        }
        arr.sort((p, q) => q[2] - p[2]);
        items = arr.slice(0, o.topN).map(([h, g, wasted]) => ({
          kind: 'dup', key: 'md5:' + h, bytes: wasted, size: g[0].s, count: g.length, cnt: g.length - 1, name: g[0].n,
          why: '内容（MD5）が完全に同じファイルが ' + g.length + ' 個。1つ残すと ' + DC.fmtBytes(wasted) + ' 空きます',
          files: g.slice().sort((x, y) => x.t - y.t).slice(0, 8).map((r) => ({ id: r.i, path: filePath(r), mtime: r.t })),
          more: Math.max(0, g.length - 8),
        }));
        countText = DC.fmtNum(totalC) + ' 個の余分なコピー（' + DC.fmtNum(arr.length) + ' グループ）';
        break;
      }
      case 'dupFolders': {
        const groups = new Map();
        for (const r of o.list) { let g = groups.get(r.h); if (!g) { g = []; groups.set(r.h, g); } g.push(r); }
        const dupOwn = new Float64Array(nF);
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          for (const r of g) if (r.pi >= 0) dupOwn[r.pi] += r.q;
        }
        const cumDup = Float64Array.from(dupOwn);
        for (let j = oc - 1; j >= 0; j--) { const k = order[j], p = par[k]; if (p >= 0) cumDup[p] += cumDup[k]; }
        const minF = (Number(o.P.minFolderMB) || 0) * 1048576;
        const ratio = (Number(o.P.minRatioPct) || 0) / 100;
        const blocked = new Uint8Array(nF);
        const picked = [];
        for (let j = 0; j < oc; j++) {
          const k = order[j], p = par[k];
          if (p >= 0 && blocked[p]) { blocked[k] = 1; continue; }
          if (!excl[k] && cum[k] > 0 && cumDup[k] >= minF && cumDup[k] / cum[k] >= ratio && cumDup[k] > 0) {
            picked.push(k); blocked[k] = 1; // 条件を満たした外側のフォルダ1つに代表させる
          }
        }
        picked.sort((p, q) => cumDup[q] - cumDup[p]);
        for (const k of picked) { totalB += cumDup[k]; totalC++; }
        items = picked.slice(0, o.topN).map((k) => ({
          kind: 'folder', key: 'id:' + folders[k].i, id: folders[k].i, path: folderPath(k),
          bytes: cumDup[k], count: cumCnt[k], ratio: cumDup[k] / cum[k], total: cum[k], cnt: 1,
          why: '配下 ' + DC.fmtBytes(cum[k]) + ' のうち ' + DC.fmtBytes(cumDup[k]) + '（' + Math.round(cumDup[k] / cum[k] * 100) + '%）が、別の場所のファイルと内容まで一致',
        }));
        countText = DC.fmtNum(totalC) + ' フォルダ';
        break;
      }
      case 'versionSeries': {
        const gm = new Map();
        for (const r of o.list) {
          const [stem, ext] = splitName(r.n);
          const norm = normStem(stem);
          if (!norm) continue; // 日付や版名だけの名前は同系列とみなさない
          const key = parentKey(r.pi, r.p) + '\0' + ext + '\0' + norm;
          let g = gm.get(key);
          if (!g) { g = []; gm.set(key, g); }
          g.push(r);
        }
        const arr = [];
        for (const g of gm.values()) {
          if (g.length < 2) continue;
          g.sort((x, y) => x.t - y.t);
          const [stem0, ext0] = splitName(g[0].n);
          const ik = 'ser:' + (g[0].p || '') + '|' + ext0 + '|' + normStem(stem0);
          if (ignore.has(ik)) continue;
          const cand = g.slice(0, -1).reduce((s, r) => s + r.q, 0);
          totalB += cand; totalC += g.length - 1;
          arr.push([ik, g, cand]);
        }
        arr.sort((p, q) => q[2] - p[2]);
        items = arr.slice(0, o.topN).map(([ik, g, cand]) => ({
          kind: 'series', key: ik, bytes: cand, count: g.length, cnt: g.length - 1,
          why: '版の目印を除くと同じ名前のファイルが ' + g.length + ' 個。いちばん新しい1つ以外が候補',
          path: (g[0].pi >= 0 ? folderPath(g[0].pi) : rootLabel(g[0])),
          files: g.slice(-8).map((r, idx, a2) => ({ id: r.i, name: r.n, bytes: r.q, mtime: r.t, newest: r === g[g.length - 1] && idx === a2.length - 1 })),
          more: Math.max(0, g.length - 8),
        }));
        countText = DC.fmtNum(totalC) + ' 個の旧版（' + DC.fmtNum(arr.length) + ' 系列）';
        break;
      }
      case 'derivedPairs': {
        let folderNames = null;
        if (o.pairs.some((x) => x.b === '<folder>')) {
          folderNames = new Set();
          for (let k = 0; k < nF; k++) folderNames.add(parentKey(par[k], folders[k].p) + '\0' + folders[k].n.toLowerCase());
        }
        const arr = [];
        for (const r of o.aList) {
          const [stem, ext] = splitName(r.n);
          const sl = stem.toLowerCase();
          for (const pr of o.pairs) {
            if (pr.a !== ext) continue;
            const pk = parentKey(r.pi, r.p);
            const hit = pr.b === '<folder>' ? folderNames.has(pk + '\0' + sl) : o.bSet.has(pk + '\0' + sl + '\0' + pr.b);
            if (hit) {
              if (!ignoreIds.has(r.i)) { arr.push([r, pr.b === '<folder>' ? '同じ名前のフォルダ' : '同じ名前の .' + pr.b]); }
              break;
            }
          }
        }
        arr.sort((p, q) => q[0].q - p[0].q);
        for (const [r] of arr) { totalB += r.q; totalC++; }
        items = arr.slice(0, o.topN).map(([r, other]) => ({ kind: 'file', key: 'id:' + r.i, id: r.i, path: filePath(r), bytes: r.q, mtime: r.t, other: '隣に' + other + 'があります', cnt: 1, why: '同じフォルダに' + other + 'がある' }));
        countText = DC.fmtNum(totalC) + ' ファイル';
        break;
      }
      default: break;
    }
    out.push({
      id: o.r.id, name: o.r.name, type: o.type, confidence: o.r.confidence || 'B', note: o.r.note || '', desc: DC.describeRule(o.r),
      totalBytes: totalB, totalCount: totalC, countText, unit: UNITS[o.type] || '件', items,
    });
    o.list = null; o.aList = null; o.bSet = null; o.acc = null; // メモリを早めに解放
  }

  const coverage = {
    cached: seen, owned: totalFiles, ownedOnly: !!opt.ownedOnly, otherCount, trashCount,
    skipExclN, skipExclB, skipScopeN, skipScopeB, skipIgnN, skipIgnB,
    excludeNames: opt.excludeFolderNames || [], scopePrefix: opt.scopePrefix || '', optionsText: DC.describeOptions(opt),
  };
  if (a.preview) {
    const r0 = out[0] || null;
    if (r0) r0.items = r0.items.slice(0, Math.max(1, a.previewN || 12));
    return { rule: r0, coverage, elapsedMs: Date.now() - t0 };
  }

  /* ----- 容量マップ（大きいフォルダだけを画面に渡す） ----- */
  const th = Math.max(50 * 1048576, totalBytes * 0.001);
  let idxs = [];
  for (let k = 0; k < nF; k++) if (cum[k] >= th) idxs.push(k);
  if (idxs.length > 6000) { idxs.sort((p, q) => cum[q] - cum[p]); idxs = idxs.slice(0, 6000); }
  const nodeOf = new Map(idxs.map((k, j) => [k, j]));
  const nodes = idxs.map((k) => ({
    id: folders[k].i, n: folders[k].n, p: par[k] >= 0 && nodeOf.has(par[k]) ? nodeOf.get(par[k]) : -1,
    own: own[k], cum: cum[k], cnt: cumCnt[k], root: par[k] < 0 ? rootLabel(folders[k]) : '',
  }));

  const data = {
    summary: {
      totalFiles, totalBytes, trashBytes, trashCount, otherCount, coverage,
      byType: DC.CATEGORIES.map(([k, label]) => ({ k, label, count: byType.get(k)[0], bytes: byType.get(k)[1] })),
    },
    rules: out,
    map: { total: totalBytes, nodes },
  };
  const res = {
    profileHash: a.profileHash || '', profileName: a.profileName || prof.name || '',
    snapshot: st.snapshot || 0, createdAt: Date.now(), elapsedMs: Date.now() - t0, data,
  };
  await put('results', { k: 'last', v: res });
  return res;
}

/* ---------- 自由検索（キャッシュ全体を、自分で決めた条件で絞り込む） ---------- */
async function doSearch(a) {
  const st = await getState();
  if (!st.active) throw new Error('キャッシュがありません。先にDriveの一覧を取得してください。');
  const G = st.active, t0 = Date.now();
  const applyEx = !!a.applyExclusions;
  const baseOpt = Object.assign({ ownedOnly: true, scopePrefix: '', excludeFolderNames: [] }, a.options || {});
  const ignoreRows = applyEx ? await rp(db.transaction('ignored').objectStore('ignored').getAll()) : [];
  const ignoreIds = new Set(ignoreRows.filter((r) => r.k.startsWith('id:')).map((r) => r.k.slice(3)));
  const T = await buildTree(G, applyEx ? baseOpt : { ownedOnly: false, scopePrefix: '', excludeFolderNames: [] }, ignoreIds, true);
  const { folders, nF, fIdx, par, order, oc, folderPath, filePath, rootArray, excl, inScope, prefix } = T;

  const folderMode = a.target === 'folder';
  const ownedOnly = a.ownedOnly !== false;
  const state = a.state || 'normal';
  const K = Math.min(2000, Math.max(20, Number(a.limit) || 300));
  const names = DC.compileNames(a.names);
  const inM = DC.compileNames(a.inFolderNames);
  const inRoot = inM ? rootArray(inM) : null;
  const pathQ = String(a.pathContains || '').trim().toLowerCase();
  const minB = (Number(a.minMB) || 0) * 1048576;
  const maxB = (Number(a.maxMB) || 0) * 1048576;
  const ageMs = (Number(a.notTouchedDays) || 0) * 86400000;
  const cats = new Set(a.categories || []);
  const sortKey = folderMode ? 'size' : (a.sort || 'size');
  const now = Date.now();

  let md5n = null;
  if (a.dupOnly && !folderMode) {
    md5n = new Map();
    await scanStore('files_' + G, 5000, (f) => {
      if (!f.h || f.s === 0 || (f.x & 1) || (ownedOnly && !(f.x & 2) && !f.d)) return;
      md5n.set(f.h, (md5n.get(f.h) || 0) + 1);
    }, () => {});
  }

  const list = [];
  let count = 0, bytes = 0;
  const own = new Float64Array(nF), ownCnt = new Float64Array(nF);
  const whyOf = (f) => {
    const b = [];
    if (names) { const w = names.which(f.n); if (w >= 0) b.push('名前が「' + names.patterns[w] + '」に一致'); }
    if (inM) b.push('「' + inM.patterns.join('」「') + '」の配下');
    if (pathQ) b.push('場所に「' + a.pathContains.trim() + '」を含む');
    if (minB || maxB) b.push(DC.fmtBytes(f.q));
    if (ageMs) b.push('更新・閲覧とも ' + Math.floor((now - (f.t > f.v ? f.t : f.v)) / 86400000) + ' 日以上前');
    if (cats.size) b.push('種類：' + (DC.CATEGORIES.find((c) => c[0] === DC.categoryOf(f.m, f.n)) || ['', ''])[1]);
    if (md5n) b.push('同じ内容のファイルが ' + md5n.get(f.h) + ' 個');
    if (f.x & 1) b.push('ゴミ箱');
    return b.join(' ・ ') || '条件なし';
  };
  const handle = (f) => {
    const trashed = f.x & 1;
    if (ownedOnly && !(f.x & 2) && !f.d) return;
    if (state === 'normal' && trashed) return;
    if (state === 'trash' && !trashed) return;
    const pi = f.p ? (fIdx.get(f.p) ?? -1) : -1;
    if (applyEx) {
      if (ignoreIds.has(f.i)) return;
      if (pi >= 0) { if (excl[pi] || !inScope[pi]) return; } else if (prefix) return;
    }
    if (folderMode) { if (pi >= 0) { own[pi] += f.q; ownCnt[pi]++; } return; }
    if (f.q < minB) return;
    if (maxB && f.q > maxB) return;
    if (ageMs && now - (f.t > f.v ? f.t : f.v) < ageMs) return;
    if (cats.size && !cats.has(DC.categoryOf(f.m, f.n))) return;
    if (names && !names(f.n)) return;
    if (inRoot && !(pi >= 0 && inRoot[pi] >= 0)) return;
    if (md5n && !(f.h && f.s > 0 && md5n.get(f.h) > 1)) return;
    if (pathQ && !filePath(f).toLowerCase().includes(pathQ)) return;
    count++; bytes += f.q;
    f.sk = sortKey === 'oldest' ? -(f.t > f.v ? f.t : f.v) : sortKey === 'newest' ? f.t : f.q;
    list.push(f);
    if (list.length > K * 2 + 200) { list.sort((x, y) => y.sk - x.sk); list.length = K; }
  };
  await scanStore('files_' + G, 5000, handle, () => {});

  let items = [];
  if (folderMode) {
    const cum = Float64Array.from(own), cc = Float64Array.from(ownCnt);
    for (let o = oc - 1; o >= 0; o--) { const k = order[o], p = par[k]; if (p >= 0) { cum[p] += cum[k]; cc[p] += cc[k]; } }
    const picked = [];
    for (let k = 0; k < nF; k++) {
      if (cum[k] <= 0 || cum[k] < minB || (maxB && cum[k] > maxB)) continue;
      if (applyEx && (excl[k] || !inScope[k] || ignoreIds.has(folders[k].i))) continue;
      if (names && !names(folders[k].n)) continue;
      if (inRoot && inRoot[k] < 0) continue;
      if (pathQ && !folderPath(k).toLowerCase().includes(pathQ)) continue;
      picked.push(k);
    }
    picked.sort((p, q) => cum[q] - cum[p]);
    for (const k of picked) { count++; bytes += cum[k]; }
    items = picked.slice(0, K).map((k) => {
      const w = names ? names.which(folders[k].n) : -1;
      return { kind: 'folder', key: 'id:' + folders[k].i, id: folders[k].i, path: folderPath(k), bytes: cum[k], count: cc[k], cnt: 1,
        why: (w >= 0 ? 'フォルダ名が「' + names.patterns[w] + '」に一致 ・ ' : '') + '中身の合計 ' + DC.fmtBytes(cum[k]) };
    });
  } else {
    list.sort((x, y) => y.sk - x.sk);
    items = list.slice(0, K).map((f) => ({ kind: 'file', key: 'id:' + f.i, id: f.i, path: filePath(f), bytes: f.q, mtime: f.t, vtime: f.v, cnt: 1, why: whyOf(f) }));
  }
  return { target: folderMode ? 'folder' : 'file', items, totalCount: count, totalBytes: bytes, elapsedMs: Date.now() - t0 };
}

/* ---------- 実行の入口 ---------- */
async function exclusive(fn) {
  if (running) throw new Error('別の処理を実行中です。');
  running = true; cancelFlag = false;
  try {
    const L = self.navigator && self.navigator.locks;
    if (!L) return await fn();
    return await L.request('drivecleaner:' + dbName, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error('別のタブで、このアカウントの処理を実行中です。終わってから実行してください。');
      return await fn();
    });
  } finally { running = false; }
}

const handlers = {
  async open(a) { API_BASE = a.apiBase || API_BASE; token = a.token || null; dbName = a.dbName; db = await openDb(dbName); return true; },
  async getState() { return getState(); },
  async scan(a) { return exclusive(() => doScan(a)); },
  async update() { return exclusive(() => doUpdate()); },
  async analyze(a) { return exclusive(() => doAnalyze(a)); },
  async search(a) { return exclusive(() => doSearch(a)); },
  async loadResults() { const r = await rp(db.transaction('results').objectStore('results').get('last')); return r ? r.v : null; },
  async saveResults(a) { await put('results', { k: 'last', v: a }); return true; },
  async 'ignore.list'() { return rp(db.transaction('ignored').objectStore('ignored').getAll()); },
  async 'ignore.add'(a) { await put('ignored', { k: a.key, label: a.label || '', path: a.path || '', at: Date.now() }); return true; },
  async 'ignore.remove'(a) { const tx = db.transaction('ignored', 'readwrite'); tx.objectStore('ignored').delete(a.key); await txDone(tx); return true; },
  async clearCache() {
    if (running) throw new Error('処理の実行中は削除できません。');
    await clearStores(['files_A', 'files_B', 'folders_A', 'folders_B', 'meta', 'results']);
    return true;
  },
};

self.onmessage = async (e) => {
  const { id, cmd, args } = e.data;
  if (cmd === 'setToken') { setToken(args.token); return; }
  if (cmd === 'cancel') { cancelFlag = true; rejectTokenWaiters(); return; }
  try {
    const result = await handlers[cmd](args || {});
    post({ id, ok: true, result });
  } catch (err) {
    // IndexedDB など、ブラウザ由来のエラーは原因の切り分けができるよう、どの処理で起きたかを末尾に付ける
    const isDom = typeof DOMException !== 'undefined' && err instanceof DOMException;
    if (isDom) console.error('[drive-space-audit] ' + cmd + ' failed:', err.name, err.message, err.stack);
    const tail = isDom ? '（' + cmd + ' / ' + err.name + '）' : '';
    post({ id, ok: false, error: { message: (err && err.message || String(err)) + tail, name: err && err.name, status: err && err.status, needFull: !!(err && err.needFull), stack: err && err.stack } });
  }
};
