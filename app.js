/* 画面。ログイン（Google Identity Services）、ワーカーとの通信、各タブの描画を担当します。 */
(function () {
  'use strict';
  const cfg = Object.assign({
    CLIENT_ID: '',
    SCOPE: 'https://www.googleapis.com/auth/drive.readonly',
    API_BASE: 'https://www.googleapis.com/drive/v3/',
    GIS_URL: 'https://accounts.google.com/gsi/client',
  }, window.APP_CONFIG || {});
  const { fmtBytes, fmtNum, fmtDate, fmtDateTime } = DC;
  const $ = (s) => document.querySelector(s);

  /* ---------- 小道具 ---------- */
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (v === true) e.setAttribute(k, '');
        else e.setAttribute(k, v);
      }
    }
    for (const c of kids.flat(Infinity)) {
      if (c == null || c === false) continue;
      e.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return e;
  }
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 保存できなくても動く */ } },
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));

  /* ---------- 状態 ---------- */
  const S = {
    user: null, about: null, token: null, tokenClient: null, tokenPending: null, gisReady: false, gisError: '',
    worker: null, rpcId: 0, pending: new Map(),
    state: null, results: null, ignored: [],
    busy: '', progress: null, note: '', error: '', notice: '', needRelogin: false,
    tab: 'home', sel: new Map(), openRules: new Set(),
    search: null,
    custom: [], activeId: '', includeShared: !!ls.get('dc.includeShared', false), storageEst: null,
  };

  /* ---------- 認証（Google Identity Services） ---------- */
  const getClientId = () => cfg.CLIENT_ID || ls.get('dc.clientId', '');

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = resolve; s.onerror = () => reject(new Error('スクリプトを読み込めませんでした: ' + src));
      document.head.append(s);
    });
  }
  function ensureTokenClient() {
    if (S.tokenClient) return;
    S.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: getClientId(),
      scope: cfg.SCOPE,
      callback: (resp) => {
        const p = S.tokenPending; S.tokenPending = null;
        if (!p) return;
        if (resp.error) p.reject(new Error(resp.error_description || resp.error));
        else { S.token = resp.access_token; p.resolve(resp.access_token); }
      },
      error_callback: (err) => {
        const p = S.tokenPending; S.tokenPending = null;
        if (p) p.reject(new Error((err && (err.message || err.type)) || '認証がキャンセルされました'));
      },
    });
  }
  function requestToken(prompt) {
    return new Promise((resolve, reject) => {
      ensureTokenClient();
      S.tokenPending = { resolve, reject };
      const o = { prompt: prompt == null ? '' : prompt };
      if (S.user && S.user.emailAddress) o.hint = S.user.emailAddress;
      S.tokenClient.requestAccessToken(o);
    });
  }
  async function mainApi(path, params) {
    const url = new URL(cfg.API_BASE + path);
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + S.token } });
    if (!r.ok) throw new Error('Google API エラー（' + r.status + '）');
    return r.json();
  }

  async function login(prompt) {
    S.error = '';
    try {
      await requestToken(prompt);
      S.about = await mainApi('about', { fields: 'user(displayName,emailAddress,permissionId),storageQuota' });
      S.user = S.about.user;
      await startWorker();
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_) { /* 任意 */ }
      S.tab = 'home';
      renderChrome(); renderTab();
      // 保存済みのキャッシュがあれば、開いた直後に差分だけ更新する（数秒で終わる）
      if (S.state && S.state.active && !S.state.scan) actUpdate(true);
    } catch (e) {
      S.error = 'ログインできませんでした：' + e.message;
      renderTab();
    }
  }
  function logout() {
    try { if (S.worker) S.worker.terminate(); } catch (_) { /* */ }
    try { if (S.token && window.google) google.accounts.oauth2.revoke(S.token, () => {}); } catch (_) { /* */ }
    if (S.search) S.search.res = null;
    Object.assign(S, { user: null, about: null, token: null, worker: null, state: null, results: null, ignored: [], busy: '', progress: null, sel: new Map() });
    renderChrome(); renderTab(); renderSelBar();
  }

  /* ---------- ワーカーとの通信 ---------- */
  async function startWorker() {
    if (S.worker) S.worker.terminate();
    S.pending.clear();
    const w = new Worker('worker.js');
    S.worker = w;
    w.onmessage = (e) => onWorkerMessage(e.data);
    w.onerror = (e) => { S.error = 'ワーカーでエラーが発生しました：' + (e.message || ''); renderTab(); };
    await call('open', { dbName: 'drivecleaner:' + (S.user.permissionId || S.user.emailAddress), apiBase: cfg.API_BASE, token: S.token });
    S.state = await call('getState');
    S.results = await call('loadResults');
    S.ignored = await call('ignore.list');
    refreshStorageEstimate();
  }
  function call(cmd, args) {
    return new Promise((resolve, reject) => {
      const id = ++S.rpcId;
      S.pending.set(id, { resolve, reject });
      S.worker.postMessage({ id, cmd, args });
    });
  }
  function onWorkerMessage(m) {
    if (m.id) {
      const p = S.pending.get(m.id);
      if (!p) return;
      S.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(Object.assign(new Error(m.error.message), m.error));
    } else if (m.ev === 'progress') {
      S.progress = m; S.note = '';
      updateProgress();
    } else if (m.ev === 'note') {
      S.note = m.text; updateProgress();
    } else if (m.ev === 'needToken') {
      onNeedToken();
    }
  }
  let refreshing = false;
  async function onNeedToken() {
    if (refreshing) return;
    refreshing = true;
    try {
      const t = await requestToken('');
      S.needRelogin = false;
      S.worker.postMessage({ cmd: 'setToken', args: { token: t } });
    } catch (e) {
      // ポップアップが開けない等。ボタンを押してもらう（取得済みの分は保存済みなので安全）
      S.needRelogin = true; renderTab();
      notify('再ログインが必要です', '取得が止まっています。このタブを開いて「再ログインして続ける」を押してください。');
    } finally { refreshing = false; }
  }
  async function relogin() {
    try {
      const t = await requestToken('');
      S.needRelogin = false;
      S.worker.postMessage({ cmd: 'setToken', args: { token: t } });
      renderTab();
    } catch (e) { S.error = 'ログインできませんでした：' + e.message; renderTab(); }
  }

  /* ---------- 処理の実行（取得・更新・分析） ---------- */
  /* ---------- ブラウザ通知（タブが裏にあるときだけ。通知を許可した人のみ） ---------- */
  function notify(title, body) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
      const n = new Notification(title, { body, tag: 'drive-space-audit' });
      n.onclick = () => { window.focus(); n.close(); };
    } catch (_) { /* 通知が使えない環境では何もしない */ }
  }
  function askNotifyPermission() {
    try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (_) { /* */ }
  }

  async function runTask(label, fn) {
    if (S.busy) return null;
    S.busy = label; S.progress = { text: '開始しています…' }; S.note = ''; S.error = ''; S.notice = '';
    renderTab();
    let result = null, failed = false;
    askNotifyPermission();
    try { result = await fn(); }
    catch (e) {
      failed = true;
      if (e.name === 'Cancelled') S.notice = '中断しました。ここまでの取得内容は保存されています。';
      else { S.error = e.message; S.errNeedFull = !!e.needFull; notify('処理が止まりました', e.message); }
    } finally {
      S.busy = ''; S.progress = null; S.note = ''; S.needRelogin = false;
      if (S.search) S.search.res = null; // キャッシュが変わったので、古い検索結果は消す
      try { S.state = await call('getState'); } catch (_) { /* */ }
      refreshStorageEstimate();
      renderChrome(); renderTab();
      if (!failed) notify('処理が完了しました', label.replace('しています', 'しました') + '。結果を確認してください。');
    }
    return result;
  }
  const cancelTask = () => { if (S.worker) S.worker.postMessage({ cmd: 'cancel' }); };

  async function actScan(fresh) {
    if (fresh && S.state && S.state.active && !confirm('すべて取り直します。完了するまでは、いまのキャッシュが残ります。よろしいですか？')) return;
    const st = await runTask('Driveの一覧を取得しています', () => call('scan', { fresh: !!fresh, includeShared: S.includeShared, expectedBytes: Number(S.about && S.about.storageQuota && S.about.storageQuota.usageInDrive) || 0 }));
    if (st && st.active && !st.scan) await actAnalyze();
  }
  async function actUpdate(quiet) {
    const st = await runTask('変更分を反映しています', () => call('update'));
    if (st) S.notice = st.lastChangeCount ? fmtNum(st.lastChangeCount) + ' 件の変更を反映しました。' : (quiet ? '' : '変更はありませんでした。');
    renderTab();
  }
  async function actAnalyze() {
    const prof = currentProfile();
    const hash = DC.hash(JSON.stringify({ r: prof.rules, o: prof.options }));
    const res = await runTask('分析しています', () => call('analyze', { profile: prof, profileHash: hash, profileName: prof.name }));
    if (res) { S.results = res; S.sel = new Map(); S.openRules = new Set(); setTab('results'); renderSelBar(); }
  }
  async function actClear() {
    if (!confirm('このブラウザに保存した一覧データと分析結果を削除します（「対象外にした項目」は残ります）。Drive上のファイルには何も起きません。')) return;
    try { await call('clearCache'); S.results = null; S.state = await call('getState'); S.notice = 'キャッシュを削除しました。'; }
    catch (e) { S.error = e.message; }
    refreshStorageEstimate(); renderChrome(); renderTab();
  }
  async function refreshStorageEstimate() {
    try { if (navigator.storage && navigator.storage.estimate) { S.storageEst = await navigator.storage.estimate(); } } catch (_) { /* */ }
    const el = $('#est'); if (el) el.textContent = estimateText();
  }
  const estimateText = () => (S.storageEst && S.storageEst.usage != null ? 'このブラウザでの保存量：約 ' + fmtBytes(S.storageEst.usage) : '');

  /* ---------- プロファイル（対象の設定） ---------- */
  function loadProfiles() {
    const c = ls.get('dc.profiles', []);
    S.custom = Array.isArray(c) ? c : [];
    S.activeId = ls.get('dc.activeProfile', '');
  }
  const allProfiles = () => DC.PRESETS.map((p) => Object.assign(clone(p), { locked: true })).concat(S.custom);
  function currentProfile() { const a = allProfiles(); return a.find((p) => p.id === S.activeId) || a[0]; }
  function saveProfiles() { ls.set('dc.profiles', S.custom); ls.set('dc.activeProfile', S.activeId); }
  function editableProfile() {
    const p = currentProfile();
    if (!p.locked) return S.custom.find((x) => x.id === p.id);
    const copy = clone(p); delete copy.locked;
    copy.id = 'c' + Date.now().toString(36); copy.name = p.name + '（カスタム）';
    S.custom.push(copy); S.activeId = copy.id; saveProfiles();
    S.notice = 'プリセットは直接変更できないため、コピーを作って編集しています。';
    return copy;
  }
  function validProfile(p) {
    return p && typeof p.name === 'string' && Array.isArray(p.rules) && p.rules.every((r) => r && DC.RULE_TYPES[r.type]);
  }

  /* ---------- 画面の骨組み ---------- */
  function setTab(t) { S.tab = t; renderChrome(); renderTab(); }
  function renderChrome() {
    const who = $('#who'); who.replaceChildren();
    if (S.user) who.append(h('span', {}, S.user.emailAddress), h('button', { class: 'ghost small', onclick: logout }, 'ログアウト'));
    const tabs = $('#tabs'); tabs.hidden = !S.user;
    for (const b of tabs.querySelectorAll('button')) {
      b.setAttribute('aria-current', String(b.dataset.tab === S.tab));
      b.onclick = () => setTab(b.dataset.tab);
    }
    for (const t of ['home', 'results', 'search', 'map', 'settings']) $('#tab-' + t).hidden = t !== S.tab;
  }
  function renderTab() {
    if (!S.user && S.tab !== 'home') S.tab = 'home';
    ({ home: renderHome, results: renderResults, search: renderSearch, map: renderMap, settings: renderSettings })[S.tab]();
    renderSelBar();
  }

  /* ---------- ホーム ---------- */
  function renderHome() {
    const el = $('#tab-home'); el.replaceChildren();
    if (S.error) el.append(h('div', { class: 'notice err' }, S.error, S.errNeedFull ? ' ' : '',
      S.errNeedFull ? h('button', { class: 'ghost small', onclick: () => actScan(true) }, '全件取り直し') : null));
    if (S.notice) el.append(h('div', { class: 'notice' }, S.notice));
    if (!S.user) { el.append(loginCard()); return; }
    if (S.busy) el.append(progressCard());
    el.append(storageCard(), cacheCard(), analyzeCard());
  }

  function loginCard() {
    const id = getClientId();
    const c = h('section', { class: 'card' },
      h('h2', {}, 'Googleドライブの整理候補を見つけます'),
      h('p', {}, 'ログインすると、ドライブ内のファイル名・サイズ・場所・更新日などの情報（メタデータ）を読み取って、削除や整理の候補を提案します。'),
      h('ul', {},
        h('li', {}, 'ファイルの中身は読みません。変更・削除もしません（読み取り専用）。'),
        h('li', {}, '取得した情報は、このブラウザの中だけに保存されます。外部のサーバーには送りません。'),
        h('li', {}, '最初の取得には時間がかかりますが、2回目以降は保存した内容を使うので数秒で始まります。')));
    if (!id) {
      const inp = h('input', { type: 'text', placeholder: '1234567890-xxxxxxxx.apps.googleusercontent.com', style: 'width:100%' });
      c.append(h('div', { class: 'notice warn' }, 'OAuthクライアントIDが設定されていません。管理者から受け取ったIDを入力してください（このブラウザに保存されます）。'),
        inp, h('p', {}, h('button', { class: 'primary', onclick: () => { const v = inp.value.trim(); if (v) { ls.set('dc.clientId', v); renderTab(); } } }, '保存')));
      return c;
    }
    if (S.gisError) c.append(h('div', { class: 'notice err' }, S.gisError));
    c.append(h('p', {}, h('button', { class: 'primary', disabled: !S.gisReady, onclick: () => login('') }, S.gisReady ? 'Googleでログイン' : '読み込み中…'),
      ' ', h('button', { class: 'ghost', disabled: !S.gisReady, onclick: () => login('select_account') }, '別のアカウントで')));
    if (!cfg.CLIENT_ID) c.append(h('p', { class: 'small muted' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); ls.set('dc.clientId', ''); renderTab(); } }, 'クライアントIDを入力し直す')));
    return c;
  }

  function progressCard() {
    return h('section', { class: 'card', 'aria-live': 'polite' },
      h('div', { class: 'row' }, h('strong', {}, S.busy), h('span', { class: 'spacer' }), h('button', { class: 'ghost', onclick: cancelTask }, '中断')),
      h('div', { id: 'pg-text' }, (S.progress && S.progress.text) || ''),
      h('div', { id: 'pg-bar', class: 'bar indeterminate' }, h('i')),
      h('div', { id: 'pg-est', class: 'small' }),
      h('div', { id: 'pg-drives', class: 'small' }),
      h('div', { id: 'pg-note', class: 'small muted' }, S.note || ''),
      notifyHint(),
      S.needRelogin ? h('div', { class: 'notice warn' }, 'ログインの有効期限が切れました。続けるには、もう一度ログインしてください。 ',
        h('button', { class: 'primary small', onclick: relogin }, '再ログインして続ける')) : null,
      h('p', { class: 'small muted' }, 'このタブは開いたままにしてください。閉じても、取得済みの分は保存されていて、あとで続きから再開できます。'));
  }
  function notifyHint() {
    if (!('Notification' in window)) return null;
    if (Notification.permission === 'granted') return h('p', { class: 'small muted' }, 'このタブが裏にあるときは、再ログインが必要になったときと完了したときに、ブラウザの通知でお知らせします。');
    if (Notification.permission === 'default') return h('p', { class: 'small' }, h('button', { class: 'ghost small', onclick: () => {
      S.notifyAsked = true;
      Promise.resolve(Notification.requestPermission()).then(() => renderTab(), () => renderTab());
      renderTab();
    } }, '通知を許可する'), ' 再ログインが必要になったときと完了したときに、お知らせします。',
    S.notifyAsked ? h('span', { class: 'muted' }, ' ブラウザの許可の表示は、ポップアップではなく、アドレスバーの小さな通知アイコン（鐘のマーク）に出ることがあります。そこで「許可」を選んでください。') : null);
    return h('p', { class: 'small muted' }, 'ブラウザの通知がブロックされています。通知を受け取るには、サイトの設定で許可してください。');
  }
  function updateProgress() {
    const t = $('#pg-text'), n = $('#pg-note');
    if (!t) return;
    const p = S.progress || {};
    let s = p.text || '';
    if (p.phase === 'scan' && p.rate) s += '（今回の経過 ' + Math.floor(p.elapsed / 60) + '分' + Math.floor(p.elapsed % 60) + '秒 ・ 毎秒約 ' + fmtNum(Math.round(p.rate)) + ' 件）';
    t.textContent = s; n.textContent = S.note || '';
    // 総ファイル数はDriveから取れないので、「使用容量のうち、どこまで取得したか」から進み具合を推定する
    const est = $('#pg-est'), bar = $('#pg-bar');
    if (est && p.phase === 'scan' && S.includeShared && p.userDone && p.perDrive) {
      est.textContent = '自分のファイル分の取得は終わりました。残りは共有ドライブです（総量が分からないため、割合は出せません）。';
    } else if (est && p.phase === 'scan' && p.expected > 0) {
      const frac = Math.min(0.99, p.bytes / p.expected);
      const left = p.bytesRate > 0 && p.elapsed >= 15 ? (p.expected - p.bytes) / p.bytesRate : 0;
      const own = S.includeShared; // 共有ドライブを含める取得では、使用容量が自分の分だけなので、「自分のファイル分」の目安になる
      est.textContent = (own ? '自分のファイル分の進み具合の目安：約 ' : '進み具合の目安：約 ') + Math.round(frac * 100) + '%'
        + (left > 0 ? '　' + (own ? '自分の分の残り約 ' : '残り約 ') + (left < 90 ? '1分未満' : Math.round(left / 60) + ' 分') : '')
        + '（Driveの使用容量 ' + fmtBytes(p.expected) + ' のうち ' + fmtBytes(p.bytes) + ' を取得。ファイルの総数は取得できないため、あくまで目安です）'
        + (own ? ' 共有ドライブの分は総量が分からないため、この割合には含まれません。' : '');
      if (bar && !own) { bar.classList.remove('indeterminate'); bar.firstChild.style.width = Math.round(frac * 100) + '%'; }
    } else if (est && p.phase === 'scan' && S.includeShared) {
      est.textContent = '共有ドライブを含めた取得では、全体の進み具合と終了時刻の目安は出せません。';
    }
    const dv = $('#pg-drives');
    if (dv) {
      const ds = (p.phase === 'scan' && p.drives) || [];
      const label = (d) => {
        const nm = d.name || '（名前を取得できていません）';
        const n = fmtNum(d.count) + ' 件';
        if (d.state === 'done') return nm + '：' + n + '　完了';
        if (d.state === 'error') return nm + '：取得できませんでした（' + (d.err || '理由不明') + '）';
        if (d.state === 'wait') return nm + '：待機中';
        if (d.state === 'active') return nm + '：' + n + '　取得中';
        return nm + '：' + n;
      };
      const order = { active: 0, error: 1, wait: 2, done: 3, '': 0 };
      const sorted = ds.slice().sort((x, y) => (order[x.state] - order[y.state]) || (y.count - x.count));
      const head = p.perDrive
        ? '共有ドライブ ' + p.drivesTotal + ' 件のうち、' + p.drivesDone + ' 件の取得が終わりました（自分のファイル' + (p.userDone ? 'は取得済み' : 'を先に取得します') + '）'
        : '共有ドライブごとの取得済み件数（この取得方法では、ドライブごとの完了は判定できません。全体が終わるまで増えます）';
      dv.replaceChildren(...(ds.length ? [h('div', { class: 'muted' }, head),
        ...sorted.slice(0, 12).map((d) => h('div', {}, label(d))),
        ds.length > 12 ? h('div', { class: 'muted' }, 'ほか ' + (ds.length - 12) + ' 件の共有ドライブ') : null,
        ds.some((d) => !d.name) ? h('div', { class: 'muted' }, '名前が出ないときは、ログインし直して、新しい権限（Driveの閲覧）に同意してください。') : null].filter(Boolean) : []));
    }
  }

  function storageCard() {
    const q = S.about && S.about.storageQuota;
    const c = h('section', { class: 'card' }, h('h2', {}, 'ストレージの使用状況'));
    if (!q) return c;
    const usage = Number(q.usage || 0), limit = Number(q.limit || 0), trash = Number(q.usageInDriveTrash || 0);
    if (limit) {
      c.append(h('div', { class: 'gauge', role: 'img', 'aria-label': '使用率 ' + Math.round(usage / limit * 100) + '%' },
        h('i', { style: 'width:' + Math.min(100, (usage - trash) / limit * 100) + '%' }),
        h('i', { class: 'trash', style: 'width:' + Math.min(100, trash / limit * 100) + '%' })),
        h('p', {}, fmtBytes(usage) + ' / ' + fmtBytes(limit) + '（' + Math.round(usage / limit * 100) + '%）を使用中'));
    } else c.append(h('p', {}, fmtBytes(usage) + ' を使用中（容量の上限なし）'));
    c.append(h('p', { class: 'small muted' }, 'このうち、ゴミ箱：' + fmtBytes(trash) + '。Gmail・Googleフォトの分も含まれます。'));
    return c;
  }

  function cacheCard() {
    const st = S.state || {};
    const c = h('section', { class: 'card' }, h('h2', {}, 'Driveの一覧データ（このブラウザに保存）'));
    const dis = !!S.busy;
    if (st.scan) {
      c.append(h('p', {}, '前回の取得が途中で止まっています。', fmtNum(st.scan.count), ' 件まで取得済み（', fmtDateTime(st.scan.startedAt), ' 開始）。'),
        h('div', { class: 'row' },
          h('button', { class: 'primary', disabled: dis, onclick: () => actScan(false) }, '続きから再開'),
          h('button', { class: 'ghost', disabled: dis, onclick: () => actScan(true) }, '最初からやり直す')));
    } else if (st.active) {
      c.append(h('dl', { class: 'kv' },
        h('dt', {}, '保存済み'), h('dd', {}, fmtNum(st.fileCount) + ' ファイル / ' + fmtNum(st.folderCount) + ' フォルダ'),
        h('dt', {}, '最終更新'), h('dd', {}, fmtDateTime(st.lastUpdateAt) + '（全件取得：' + fmtDateTime(st.lastFullScanAt) + '）'),
        h('dt', {}, '範囲'), h('dd', {}, st.includeShared ? 'マイドライブ ＋ 共有ドライブ' : 'マイドライブ（共有されたものを含む）'),
        ...(st.includeShared && st.sharedDrives && st.sharedDrives.length ? [h('dt', {}, '共有ドライブ'),
          h('dd', {}, ...st.sharedDrives.flatMap((d, i) => [i ? h('br') : null, (d.name || '（名前を取得できていません）') + '：' + (d.err ? '取得できませんでした（' + d.err + '）' : fmtNum(d.count) + ' 件')]).filter(Boolean), h('div', { class: 'small muted' }, '全件取得が終わった時点の件数です（フォルダを含む）'))] : [])),
        h('div', { class: 'row' },
          h('button', { class: 'primary', disabled: dis, onclick: () => actUpdate(false) }, '変更分だけ更新（速い）'),
          h('button', { class: 'ghost', disabled: dis, onclick: () => actScan(true) }, '全件取り直し')),
        h('p', { class: 'small muted' }, '開くたびに自動で変更分だけ反映します。全件取り直しは、変更履歴の期限が切れたときなどに使います。'));
    } else {
      c.append(h('p', {}, 'まだ取得していません。最初の1回だけ全件を取得します。共有ドライブも対象にしたい場合は、あとから足せないので、始める前に「共有ドライブも含める」にチェックを入れてください。'),
        h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: S.includeShared, disabled: dis,
          onchange: (e) => { S.includeShared = e.target.checked; ls.set('dc.includeShared', S.includeShared); } }), '共有ドライブも含める'),
        h('p', {}, h('button', { class: 'primary', disabled: dis, onclick: () => actScan(true) }, '取得を始める')));
    }
    c.append(h('div', { class: 'row small muted' },
      h('span', { id: 'est' }, estimateText()), h('span', { class: 'spacer' }),
      S.ignored.length ? h('span', {}, '対象外にした項目：' + S.ignored.length + ' 件') : null,
      h('button', { class: 'ghost small danger', disabled: dis || !(st.active || st.scan), onclick: actClear }, 'キャッシュを削除')));
    return c;
  }

  function analyzeCard() {
    const st = S.state || {};
    const profs = allProfiles();
    const cur = currentProfile();
    const sel = h('select', { onchange: (e) => { S.activeId = e.target.value; saveProfiles(); renderTab(); }, 'aria-label': '対象の設定' },
      profs.map((p) => h('option', { value: p.id, selected: p.id === cur.id }, p.name + (p.locked ? '' : '（カスタム）'))));
    const on = cur.rules.filter((r) => r.enabled !== false).length;
    const c = h('section', { class: 'card' }, h('h2', {}, '分析'),
      h('div', { class: 'row' }, h('span', {}, '探す対象：'), sel,
        h('button', { class: 'ghost small', onclick: () => setTab('settings') }, '設定を変える')),
      h('p', { class: 'small muted' }, (cur.desc || '') + '（有効なルール ' + on + ' 個）'));
    const R = S.results;
    if (R) c.append(h('p', { class: 'small' }, '前回の分析：', fmtDateTime(R.createdAt), '（', R.profileName, '）',
      ' ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); setTab('results'); } }, '結果を見る')));
    c.append(h('p', {}, h('button', { class: 'primary', disabled: !st.active || !!S.busy || !!st.scan, onclick: actAnalyze }, '分析する'),
      !st.active ? h('span', { class: 'small muted' }, '  先に一覧を取得してください') : null));
    return c;
  }

  /* ---------- 結果 ---------- */
  function emptyState(title, text) { return h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text)); }

  function currentHash() { const p = currentProfile(); return DC.hash(JSON.stringify({ r: p.rules, o: p.options })); }

  function renderResults() {
    const el = $('#tab-results'); el.replaceChildren();
    const R = S.results;
    if (!R) { el.append(emptyState('まだ分析していません', '「取得・分析」タブで一覧を取得して、「分析する」を押してください。')); return; }
    const d = R.data, sm = d.summary;
    if (S.state && S.state.snapshot !== R.snapshot) el.append(h('div', { class: 'notice warn' }, 'この結果のあとに、Driveの内容が更新されています。最新の状態で見るには、もう一度分析してください。 ',
      h('button', { class: 'ghost small', onclick: actAnalyze }, '再分析')));
    else if (R.profileHash !== currentHash()) el.append(h('div', { class: 'notice warn' }, '対象の設定が変わっています。反映するには、もう一度分析してください。 ',
      h('button', { class: 'ghost small', onclick: actAnalyze }, '再分析')));

    const maxB = Math.max(1, ...sm.byType.map((t) => t.bytes));
    el.append(h('section', { class: 'card' },
      h('h2', {}, '概要　', h('span', { class: 'small muted' }, R.profileName + ' ・ ' + fmtDateTime(R.createdAt) + ' に分析')),
      h('p', {}, '自分が所有するファイル ', h('b', {}, fmtNum(sm.totalFiles)), ' 件 ・ ', h('b', {}, fmtBytes(sm.totalBytes)),
        '　／　ゴミ箱 ', h('b', {}, fmtBytes(sm.trashBytes)), '（', fmtNum(sm.trashCount), ' 件）'),
      h('div', { class: 'types' }, sm.byType.filter((t) => t.count).map((t) => h('div', { class: 't' },
        h('span', {}, t.label), h('span', { class: 'mono' }, fmtBytes(t.bytes)),
        h('div', { class: 'bar' }, h('i', { style: '--w:' + (t.bytes / maxB * 100) + '%' }))))),
      h('p', { class: 'small muted' }, 'ここに出るのは「候補」です。消してよいかどうかは、中身を知っている人にしか決められません。「Driveで開く」で確認してから、Drive上で整理してください（このツールは削除しません）。')));

    if (sm.coverage) el.append(coverageCard(sm.coverage));
    for (const rule of d.rules) el.append(ruleSection(rule));
    if (!d.rules.length) el.append(emptyState('有効なルールがありません', '「対象の設定」タブで、ルールを有効にしてください。'));
  }

  function coverageCard(cv) {
    const rows = [
      ['保存している一覧', fmtNum(cv.cached) + ' 件（ファイル・ゴミ箱・他の人のファイルを含む）'],
      ['候補の判定に使った', '自分が所有するファイル ' + fmtNum(cv.owned) + ' 件（ゴミ箱を除く）'],
    ];
    if (cv.ownedOnly) rows.push(['他の人が所有するファイル', fmtNum(cv.otherCount) + ' 件 → 調べていません（設定「自分が所有するファイルだけ」）']);
    if (cv.skipExclN) rows.push(['「調べないフォルダ」の中', fmtNum(cv.skipExclN) + ' 件・' + fmtBytes(cv.skipExclB) + ' → 調べていません（' + cv.excludeNames.join('、') + ' など）']);
    if (cv.skipScopeN) rows.push(['調べる範囲の外', fmtNum(cv.skipScopeN) + ' 件・' + fmtBytes(cv.skipScopeB) + ' → 調べていません（範囲：' + cv.scopePrefix + '）']);
    if (cv.skipIgnN) rows.push(['個別に「対象外」にしたファイル', fmtNum(cv.skipIgnN) + ' 件・' + fmtBytes(cv.skipIgnB)]);
    return h('details', { class: 'card coverage' }, h('summary', {}, h('b', {}, '調べた範囲'), h('span', { class: 'small muted' }, '　何を対象にして、何を見ていないか')),
      h('dl', {}, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('p', { class: 'small muted' }, '条件：' + cv.optionsText + '　', h('button', { class: 'ghost small', onclick: () => setTab('settings') }, '設定を変える')));
  }

  const confLabel = { A: '確実', B: '根拠あり', C: '要判断' };
  function ruleSection(rule) {
    const none = !rule.items.length;
    const det = h('details', { class: 'rule' + (none ? ' none' : '') });
    if (S.openRules.has(rule.id)) det.open = true;
    det.append(h('summary', {},
      h('span', { class: 'badge ' + rule.confidence }, confLabel[rule.confidence] || rule.confidence),
      h('span', { class: 'name' }, rule.name),
      h('span', { class: 'tot' }, none ? '該当なし' : fmtBytes(rule.totalBytes) + '　' + rule.countText)));
    const body = h('div', { class: 'body' });
    det.append(body);
    const fill = () => {
      body.replaceChildren();
      if (rule.desc) body.append(h('div', { class: 'ruledesc' }, h('b', {}, '拾う条件：'), rule.desc,
        h('button', { class: 'ghost small ed', onclick: () => { setTab('settings'); editRule(rule.id); } }, 'この条件を編集')));
      if (rule.note) body.append(h('p', { class: 'small muted' }, rule.note));
      if (!rule.items.length) return;
      const selectable = rule.items.filter((i) => i.key);
      body.append(h('div', { class: 'tools' },
        selectable.length ? h('button', { class: 'ghost small', onclick: () => { for (const it of selectable) S.sel.set(rule.id + '|' + it.key, { rule, it }); fill(); renderSelBar(); } }, 'この一覧をすべて選択') : null,
        h('button', { class: 'ghost small', onclick: () => exportCsv(rule.items.map((it) => ({ rule, it })), rule.name + '.csv') }, 'この一覧をCSVに書き出す'),
        rule.items.length < rule.totalCount && rule.type !== 'dupFolders' ? h('span', { class: 'small muted' }, '上位 ' + fmtNum(rule.items.length) + ' 件を表示') : null));
      for (const it of rule.items) body.append(itemRow(rule, it, fill));
    };
    det.addEventListener('toggle', () => {
      if (det.open) { S.openRules.add(rule.id); if (!body.childElementCount) fill(); } else S.openRules.delete(rule.id);
    });
    if (det.open) fill();
    return det;
  }

  function pathEl(p) {
    const i = p.lastIndexOf('/');
    return h('span', { class: 'path' }, h('span', { class: 'dir' }, p.slice(0, i + 1)), h('b', {}, p.slice(i + 1)));
  }
  const link = (kind, id, text) => h('a', { href: DC.driveUrl(kind, id), target: '_blank', rel: 'noopener noreferrer' }, text || 'Driveで開く');

  function itemRow(rule, it, refill) {
    const k = it.key ? rule.id + '|' + it.key : null;
    const cb = k ? h('input', { type: 'checkbox', 'aria-label': '選択', checked: S.sel.has(k),
      onchange: (e) => { if (e.target.checked) S.sel.set(k, { rule, it }); else S.sel.delete(k); renderSelBar(); } }) : null;
    const ign = it.key && !rule.noIgnore ? h('button', { class: 'ghost small', title: '今後の候補から外します（設定の「対象外にした項目」で戻せます）', onclick: () => ignoreItem(rule, it) }, '対象外にする') : null;
    const row = h('div', { class: 'item' });
    row.append(h('div', { class: 'cb' }, cb));
    if (it.kind === 'dup') {
      row.append(h('div', {}, h('b', {}, '同じ内容 × ' + it.count + ' 個'), ' ', h('span', { class: 'muted' }, fmtBytes(it.size) + ' ずつ'), it.why ? h('div', { class: 'why' }, it.why) : null),
        h('div', { class: 'size' }, fmtBytes(it.bytes)),
        h('ul', { class: 'files' },
          it.files.map((f) => h('li', {}, h('span', { class: 'p' }, pathEl(f.path)), h('span', { class: 'muted' }, fmtDate(f.mtime)), link('file', f.id, '開く'))),
          it.more ? h('li', { class: 'muted' }, 'ほか ' + it.more + ' 個') : null),
        h('div', {}), h('div', { class: 'sub' }, '余分なコピーの合計が右の容量です。', ign), h('div', {}));
    } else if (it.kind === 'series') {
      row.append(h('div', {}, h('span', { class: 'path' }, h('span', { class: 'dir' }, it.path + '/')), h('span', { class: 'muted' }, '　' + it.count + ' 個の版'), it.why ? h('div', { class: 'why' }, it.why) : null),
        h('div', { class: 'size' }, fmtBytes(it.bytes)),
        h('ul', { class: 'files' },
          it.files.map((f) => h('li', {}, h('span', { class: 'p' }, f.name, ' ', f.newest ? h('span', { class: 'tagnew' }, '最新') : null),
            h('span', { class: 'muted' }, fmtDate(f.mtime) + ' ・ ' + fmtBytes(f.bytes)), link('file', f.id, '開く'))),
          it.more ? h('li', { class: 'muted' }, '古い版がほか ' + it.more + ' 個') : null),
        h('div', {}), h('div', { class: 'sub' }, '最新以外の合計が右の容量です。', ign), h('div', {}));
    } else if (it.kind === 'label') {
      row.append(h('div', {}, h('b', {}, it.label), ' ', h('span', { class: 'muted' }, fmtNum(it.count) + ' ファイル'), it.why ? h('div', { class: 'why' }, it.why) : null), h('div', { class: 'size' }, fmtBytes(it.bytes)));
    } else {
      const sub = [];
      if (it.kind === 'folder') {
        sub.push(link('folder', it.id));
        if (it.count != null) sub.push(h('span', {}, fmtNum(it.count) + ' ファイル' + (it.partial ? '（条件に合うもの）' : '')));
        if (it.ratio != null) sub.push(h('span', {}, '重複 ' + Math.round(it.ratio * 100) + '%（フォルダ全体 ' + fmtBytes(it.total) + '）'));
      } else {
        sub.push(link('file', it.id));
        if (it.mtime) sub.push(h('span', {}, '更新 ' + fmtDate(it.mtime)));
        if (it.vtime) sub.push(h('span', {}, '最終閲覧 ' + fmtDate(it.vtime)));
        if (it.other) sub.push(h('span', {}, it.other));
      }
      sub.push(ign);
      row.append(h('div', {}, pathEl(it.path), it.why ? h('div', { class: 'why' }, it.why) : null, h('div', { class: 'sub' }, sub)), h('div', { class: 'size' }, fmtBytes(it.bytes)));
    }
    return row;
  }

  async function ignoreItem(rule, it) {
    const label = it.path || (it.files && it.files[0] && it.files[0].path) || it.name || it.key;
    try { await call('ignore.add', { key: it.key, label: rule.name, path: label }); S.ignored = await call('ignore.list'); }
    catch (e) { S.error = e.message; renderTab(); return; }
    // 画面の結果からも取り除く（再分析しなくても消える）。次回の分析からも除外される。
    for (const r of S.results.data.rules) {
      const gone = r.items.filter((x) => x.key === it.key);
      if (!gone.length) continue;
      r.items = r.items.filter((x) => x.key !== it.key);
      for (const g of gone) { r.totalBytes = Math.max(0, r.totalBytes - g.bytes); r.totalCount = Math.max(0, r.totalCount - (g.cnt || 1)); }
      r.countText = fmtNum(r.totalCount) + ' ' + (r.unit || '件');
    }
    S.sel.delete(rule.id + '|' + it.key);
    call('saveResults', S.results).catch(() => {});
    renderTab();
  }

  /* ---------- 選択バーとCSV ---------- */
  function renderSelBar() {
    const bar = $('#selbar');
    if (!S.sel.size || !S.user) { bar.hidden = true; return; }
    let b = 0; for (const { it } of S.sel.values()) b += it.bytes || 0;
    bar.hidden = false; bar.replaceChildren(h('div', {},
      h('span', {}, h('b', {}, fmtNum(S.sel.size)), ' 件を選択 ・ 合計 ', h('b', {}, fmtBytes(b))),
      h('span', { class: 'small muted' }, '（ルール間で重なる項目は二重に数えられます）'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: () => exportCsv([...S.sel.values()], 'drive-cleanup-selected.csv') }, 'CSVに書き出す'),
      h('button', { class: 'ghost', onclick: () => { S.sel = new Map(); renderTab(); } }, '選択を解除')));
  }
  function exportCsv(entries, filename) {
    const rows = [['ルール', '種類', 'パス', 'サイズ(バイト)', '件数', 'リンク']];
    for (const { rule, it } of entries) {
      if (it.kind === 'dup') for (const f of it.files) rows.push([rule.name, '同一内容(' + it.count + '個)', f.path, it.size, 1, DC.driveUrl('file', f.id)]);
      else if (it.kind === 'series') for (const f of it.files) rows.push([rule.name, f.newest ? '版違い(最新)' : '版違い(旧版)', it.path + '/' + f.name, f.bytes, 1, DC.driveUrl('file', f.id)]);
      else if (it.kind === 'label') rows.push([rule.name, 'まとめ', it.label, it.bytes, it.count, '']);
      else rows.push([rule.name, it.kind === 'folder' ? 'フォルダ' : 'ファイル', it.path, it.bytes, it.count == null ? 1 : it.count, DC.driveUrl(it.kind, it.id)]);
    }
    const csv = '﻿' + rows.map((r) => r.map(DC.csvCell).join(',')).join('\r\n');
    const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: filename.replace(/[\\/:*?"<>|]/g, '_') });
    document.body.append(a); a.click(); a.remove();
  }

  /* ---------- さがす（自由条件の絞り込み） ---------- */
  const SEARCH_DEFAULT = { target: 'file', names: [], inFolderNames: [], pathContains: '', minMB: 100, maxMB: 0, notTouchedDays: 0, categories: [],
    state: 'normal', ownedOnly: true, dupOnly: false, applyExclusions: false, sort: 'size', limit: 300 };
  const SEARCH_RULE = { id: 'search', name: 'さがす', noIgnore: true };
  function searchState() {
    if (!S.search) S.search = { form: Object.assign({}, SEARCH_DEFAULT, ls.get('dc.search', {})), res: null, busy: false, err: '' };
    return S.search;
  }
  function describeSearch(f) {
    const q = (a) => a.map((x) => '「' + x + '」').join('、');
    const sz = (mb) => (mb >= 1024 ? (mb / 1024).toFixed(1).replace(/\.0$/, '') + 'GB' : mb + 'MB');
    const folder = f.target === 'folder';
    const c = [];
    c.push({ normal: '通常の（ゴミ箱に入っていない）', trash: 'ゴミ箱に入っている', both: 'ゴミ箱の中も外も含めた' }[f.state] + (f.ownedOnly ? '、自分が所有する' : '、所有者を問わない') + (folder ? 'フォルダ' : 'ファイル'));
    const w = [];
    if (f.names.length) w.push('名前が ' + q(f.names) + ' のどれかに一致');
    if (f.inFolderNames.length) w.push(q(f.inFolderNames) + ' という名前のフォルダの配下');
    if (f.pathContains.trim()) w.push('場所に「' + f.pathContains.trim() + '」を含む');
    if (f.minMB) w.push((folder ? '中身の合計が ' : '') + sz(f.minMB) + ' 以上');
    if (f.maxMB) w.push((folder ? '中身の合計が ' : '') + sz(f.maxMB) + ' 以下');
    if (!folder) {
      if (f.notTouchedDays) w.push('最終更新・最終閲覧のどちらからも ' + f.notTouchedDays + ' 日以上経過');
      if (f.categories.length) w.push('種類が ' + q(f.categories.map((k) => (DC.CATEGORIES.find((x) => x[0] === k) || [k, k])[1])) + ' のどれか');
      if (f.dupOnly) w.push('同じ内容のファイルが他にもある');
    }
    return c[0] + ' のうち、' + (w.length ? w.join('、かつ ') : '条件なし（すべて）') + '。' + (f.applyExclusions ? '設定の「調べないフォルダ」と「対象外にした項目」は除きます。' : '設定の除外は適用しません（すべてが対象）。')
      + ({ size: '大きい順', oldest: '最後に使った日が古い順', newest: '更新が新しい順' }[folder ? 'size' : f.sort]) + 'に、最大 ' + f.limit + ' 件を表示。';
  }

  function renderSearch() {
    const el = $('#tab-search'); el.replaceChildren();
    const ss = searchState(), f = ss.form;
    if (!S.state || !S.state.active) { el.append(emptyState('まだ一覧がありません', '「取得・分析」タブで、Driveの一覧を取得してください。取得したあとは、ここで自由に条件を指定して探せます。')); return; }
    const save = () => ls.set('dc.search', f);
    const desc = h('div', { class: 'ruledesc' });
    const upd = () => { desc.replaceChildren(h('b', {}, 'いまの条件：'), describeSearch(f)); save(); };
    const list = (k) => (e) => { f[k] = e.target.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); upd(); };
    const num = (k) => (e) => { f[k] = Math.max(0, Number(e.target.value) || 0); upd(); };
    const folder = f.target === 'folder';
    const fld = (label, input, cls) => h('label', { class: 'field ' + (cls || '') }, h('span', {}, label), input);
    const chk = (label, k) => h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: !!f[k], onchange: (e) => { f[k] = e.target.checked; upd(); } }), label);
    const sel = (k, opts, cb) => h('select', { onchange: (e) => { f[k] = isNaN(Number(opts[0][0])) ? e.target.value : Number(e.target.value); upd(); if (cb) cb(); } }, opts.map(([v, t]) => h('option', { value: v, selected: String(v) === String(f[k]) }, t)));

    const form = h('div', { class: 'sform' },
      fld('探すもの', sel('target', [['file', 'ファイル'], ['folder', 'フォルダ（中身の合計サイズで探す）']], renderSearch)),
      fld('状態', sel('state', [['normal', 'ゴミ箱に入っていないもの'], ['trash', 'ゴミ箱の中'], ['both', '両方']])),
      fld('名前（1行に1つ。* ? や /正規表現/ が使えます。空欄なら指定なし）', h('textarea', { rows: 3, placeholder: folder ? '例：backup*\nnode_modules' : '例：*.mov\n*.psd', onchange: list('names') }, f.names.join('\n')), 'wide'),
      fld('このフォルダ名の配下だけ（1行に1つ）', h('textarea', { rows: 2, placeholder: '例：Works', onchange: list('inFolderNames') }, f.inFolderNames.join('\n'))),
      fld('場所に含まれる文字（例：2023）', h('input', { type: 'text', value: f.pathContains, onchange: (e) => { f.pathContains = e.target.value; upd(); } })),
      fld(folder ? '中身の合計がこれ以上（MB）' : 'サイズがこれ以上（MB）', h('input', { type: 'number', min: 0, step: 'any', value: f.minMB, onchange: num('minMB') })),
      fld(folder ? '中身の合計がこれ以下（MB。0なら指定なし）' : 'サイズがこれ以下（MB。0なら指定なし）', h('input', { type: 'number', min: 0, step: 'any', value: f.maxMB, onchange: num('maxMB') })),
      !folder ? fld('更新・閲覧とも、これ以上の日数が経過（0なら指定なし）', h('input', { type: 'number', min: 0, step: 1, value: f.notTouchedDays, onchange: num('notTouchedDays') })) : null,
      !folder ? fld('種類（選ばなければ指定なし）', h('div', { class: 'chips' }, DC.CATEGORIES.map(([k, label]) => h('label', {},
        h('input', { type: 'checkbox', checked: f.categories.includes(k), onchange: (e) => { f.categories = e.target.checked ? f.categories.concat(k) : f.categories.filter((x) => x !== k); upd(); } }), label))), 'wide') : null,
      !folder ? fld('並び順', sel('sort', [['size', 'サイズが大きい順'], ['oldest', '最後に使った日が古い順'], ['newest', '更新が新しい順']])) : null,
      fld('表示する件数', sel('limit', [[100, '100'], [300, '300'], [1000, '1000'], [2000, '2000']])),
      h('div', { class: 'wide' },
        chk('自分が所有するもの（取得した共有ドライブを含む）だけ', 'ownedOnly'),
        !folder ? chk('同じ内容（MD5）のファイルが他にもあるものだけ', 'dupOnly') : null,
        chk('設定の「調べないフォルダ」と「対象外にした項目」を除く（オフなら、すべてを対象に探す）', 'applyExclusions')));

    const out = h('div');
    const run = async () => {
      ss.busy = true; ss.err = ''; btn.disabled = true; out.replaceChildren(h('p', { class: 'small muted' }, '探しています…（保存済みの一覧に対して実行します。通信はしません）'));
      try { ss.res = await call('search', Object.assign({}, f, { options: currentProfile().options })); ss.sel = null; }
      catch (e) { ss.err = e.message; ss.res = null; }
      ss.busy = false; btn.disabled = false; renderResultsArea();
    };
    const btn = h('button', { class: 'primary', onclick: run }, 'さがす');
    const toRule = () => {
      const unsupported = [];
      if (f.pathContains.trim()) unsupported.push('場所に含まれる文字');
      if (f.maxMB) unsupported.push('サイズの上限');
      if (!folder && f.categories.length) unsupported.push('種類');
      if (!folder && f.dupOnly) unsupported.push('同じ内容のものだけ');
      if (f.state !== 'normal') unsupported.push('ゴミ箱の指定');
      const base = { id: 'r' + Date.now().toString(36), confidence: 'C', enabled: true, note: '「さがす」の条件から作成したルールです。' };
      const rule = folder
        ? Object.assign(base, { name: '検索から：フォルダ ' + (f.names[0] || '') , type: 'folderPattern', params: { names: f.names, minSizeMB: f.minMB, topN: f.limit } })
        : Object.assign(base, { name: '検索から：' + (f.names.join('、') || 'ファイル'), type: 'filePattern', params: { fileNames: f.names, inFolderNames: f.inFolderNames, minSizeMB: f.minMB, olderThanDays: f.notTouchedDays, groupBy: 'file', topN: f.limit } });
      const p = editableProfile(); p.rules.push(rule); saveProfiles();
      S.notice = '「' + rule.name + '」を設定に追加しました。' + (unsupported.length ? '※ ルールでは使えない条件（' + unsupported.join('、') + '）は含まれていません。' : '') + ' 次回の分析から、結果に出ます。';
      setTab('settings');
    };

    const renderResultsArea = () => {
      out.replaceChildren();
      if (ss.err) { out.append(h('div', { class: 'notice err' }, ss.err)); return; }
      const r = ss.res; if (!r) return;
      const body = h('div');
      const fill = () => {
        body.replaceChildren();
        const sel = r.items.filter((i) => i.key);
        body.append(h('div', { class: 'tools' },
          h('button', { class: 'ghost small', onclick: () => { for (const it of sel) S.sel.set('search|' + it.key, { rule: SEARCH_RULE, it }); fill(); renderSelBar(); } }, '表示中をすべて選択'),
          h('button', { class: 'ghost small', onclick: () => exportCsv(r.items.map((it) => ({ rule: SEARCH_RULE, it })), 'search.csv') }, '表示中をCSVに書き出す'),
          r.items.length < r.totalCount ? h('span', { class: 'small muted' }, '上位 ' + fmtNum(r.items.length) + ' 件を表示（条件を絞ると、残りも見られます）') : null));
        for (const it of r.items) body.append(itemRow(SEARCH_RULE, it, fill));
      };
      out.append(h('p', {}, r.totalCount ? [h('b', {}, fmtNum(r.totalCount)), ' 件が該当 ・ 合計 ', h('b', {}, fmtBytes(r.totalBytes)), h('span', { class: 'small muted' }, '　' + (r.elapsedMs / 1000).toFixed(1) + ' 秒')] : '該当するものはありませんでした。条件をゆるめてみてください。'), body);
      if (r.totalCount) fill();
    };

    el.append(h('section', { class: 'card' }, h('h2', {}, 'さがす'),
      h('p', { class: 'small muted' }, 'ルールとは別に、保存済みの一覧に対して自由に条件を指定して探せます。見つけたものは、そのまま選択してCSVに書き出せます。このツールは削除しません。'),
      form, desc,
      h('div', { class: 'row' }, btn,
        h('button', { class: 'ghost', onclick: toRule }, 'この条件をルールとして設定に追加'),
        h('button', { class: 'ghost', onclick: () => { Object.assign(f, SEARCH_DEFAULT, { names: [], inFolderNames: [], categories: [] }); save(); ss.res = null; renderSearch(); } }, '条件をリセット'))));
    el.append(h('section', { class: 'card' }, out));
    upd(); renderResultsArea();
  }

  /* ---------- 容量マップ ---------- */
  function renderMap() {
    const el = $('#tab-map'); el.replaceChildren();
    const m = S.results && S.results.data.map;
    if (!m) { el.append(emptyState('まだ分析していません', '分析すると、フォルダごとの容量がここに出ます。')); return; }
    const nodes = m.nodes;
    const kids = nodes.map(() => []);
    const roots = [];
    nodes.forEach((n, i) => (n.p >= 0 ? kids[n.p].push(i) : roots.push(i)));
    const byCum = (a, b) => nodes[b].cum - nodes[a].cum;
    roots.sort(byCum); kids.forEach((k) => k.sort(byCum));
    const build = (idxs) => h('ul', {}, idxs.map((i) => {
      const n = nodes[i];
      const li = h('li');
      const sub = kids[i];
      const tg = h('button', { class: 'tg', 'aria-expanded': 'false', 'aria-label': '開く', disabled: !sub.length }, sub.length ? '▸' : '');
      li.append(h('div', { class: 'r' },
        h('span', { class: 'fill', style: '--w:calc((100% - 22px) * ' + Math.min(1, n.cum / Math.max(1, m.total)) + ')' }),
        tg, h('span', { class: 'nm' }, (n.root ? n.root + ' / ' : '') + n.n, ' ', link('folder', n.id, '↗')),
        h('span', { class: 'sz' }, fmtBytes(n.cum)), h('span', { class: 'pc' }, (n.cum / Math.max(1, m.total) * 100).toFixed(1) + '%')));
      let child = null;
      tg.onclick = () => {
        if (!child) { child = build(sub); li.append(child); }
        const open = !child.hidden && tg.getAttribute('aria-expanded') === 'true';
        child.hidden = open; tg.setAttribute('aria-expanded', String(!open)); tg.textContent = open ? '▸' : '▾';
      };
      return li;
    }));
    el.append(h('section', { class: 'card' }, h('h2', {}, '容量マップ'),
      h('p', { class: 'small muted' }, '自分が所有するファイルの容量です（ゴミ箱を除く）。大きいフォルダだけを表示しています。▸ で中を開けます。'),
      h('div', { class: 'tree' }, build(roots))));
  }

  /* ---------- 設定 ---------- */
  function renderSettings() {
    const el = $('#tab-settings'); el.replaceChildren();
    if (S.notice) el.append(h('div', { class: 'notice' }, S.notice));
    const cur = currentProfile();
    const profs = allProfiles();
    const sel = h('select', { 'aria-label': 'プロファイル', onchange: (e) => { S.activeId = e.target.value; S.notice = ''; saveProfiles(); renderSettings(); } },
      profs.map((p) => h('option', { value: p.id, selected: p.id === cur.id }, (p.locked ? '🔒 ' : '') + p.name)));
    el.append(h('section', { class: 'card' }, h('h2', {}, '何を整理の候補にするか'),
      h('p', { class: 'small muted' }, '職種に近いプリセットを選び、複製して自分用に調整できます。ルールは「どんなファイル・フォルダを候補に出すか」の条件です。'),
      h('div', { class: 'row' }, sel,
        h('button', { class: 'ghost small', onclick: dupProfile }, '複製'),
        !cur.locked ? h('button', { class: 'ghost small', onclick: renameProfile }, '名前を変更') : null,
        !cur.locked ? h('button', { class: 'ghost small danger', onclick: delProfile }, '削除') : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'ghost small', onclick: exportProfile }, '書き出し'),
        h('button', { class: 'ghost small', onclick: importProfile }, '読み込み')),
      h('p', { class: 'small muted' }, cur.desc || ''),
      cur.locked ? h('p', { class: 'small muted' }, 'プリセットは変更できません。変更すると自動でコピーが作られます。') : null));

    const o = cur.options || {};
    el.append(h('section', { class: 'card' }, h('h2', {}, '全体の条件'),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: o.ownedOnly !== false,
        onchange: (e) => { editableProfile().options.ownedOnly = e.target.checked; saveProfiles(); renderSettings(); } }), '自分が所有するファイルだけを対象にする（他の人のファイルは自分の容量に数えられません。取得した共有ドライブのファイルは、この設定にかかわらず対象に含まれます）'),
      h('label', { class: 'field' }, h('span', {}, '調べる範囲を限定（結果に表示されるパスの先頭部分。空欄なら全体）'),
        h('input', { type: 'text', value: o.scopePrefix || '', placeholder: '例：マイドライブ/Works', style: 'width:100%',
          onchange: (e) => { editableProfile().options.scopePrefix = e.target.value; saveProfiles(); renderSettings(); } })),
      h('label', { class: 'field' }, h('span', {}, '中身を調べないフォルダ名（1行に1つ。例：.git）。その配下はすべての結果から除外されます'),
        h('textarea', { rows: 3, onchange: (e) => { editableProfile().options.excludeFolderNames = e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean); saveProfiles(); renderSettings(); } },
          (o.excludeFolderNames || []).join('\n')))));

    const rulesCard = h('section', { class: 'card rules' }, h('h2', {}, 'ルール（' + cur.rules.length + '）'));
    cur.rules.forEach((r, i) => {
      rulesCard.append(h('div', { class: 'rrow' },
        h('input', { type: 'checkbox', checked: r.enabled !== false, 'aria-label': r.name + ' を有効にする',
          onchange: (e) => { const p = editableProfile(); const t = p.rules.find((x) => x.id === r.id); if (t) t.enabled = e.target.checked; saveProfiles(); renderSettings(); } }),
        h('div', {}, h('div', { class: 'nm' }, r.name, ' ', h('span', { class: 'badge ' + (r.confidence || 'B') }, confLabel[r.confidence] || 'B')),
          h('div', { class: 'small muted' }, DC.RULE_TYPES[r.type].label + '：' + DC.describeRule(r))),
        h('div', { class: 'ops' },
          h('button', { class: 'ghost small', onclick: () => editRule(r.id) }, '編集'),
          h('button', { class: 'ghost small', 'aria-label': '上へ', disabled: i === 0, onclick: () => moveRule(r.id, -1) }, '↑'),
          h('button', { class: 'ghost small', 'aria-label': '下へ', disabled: i === cur.rules.length - 1, onclick: () => moveRule(r.id, 1) }, '↓'),
          h('button', { class: 'ghost small danger', onclick: () => removeRule(r.id) }, '削除'))));
    });
    rulesCard.append(h('p', {}, h('button', { class: 'ghost', onclick: addRuleDialog }, '＋ ルールを追加')));
    el.append(rulesCard);

    const ig = h('section', { class: 'card' }, h('h2', {}, '対象外にした項目（' + S.ignored.length + '）'),
      h('p', { class: 'small muted' }, '結果で「対象外にする」を押した項目です。今後の分析から除外されます（フォルダなら、その配下も除外）。戻すと、次の分析から再び候補に出ます。'));
    if (S.ignored.length) {
      ig.append(h('table', { class: 'plain' }, h('thead', {}, h('tr', {}, h('th', {}, 'ルール'), h('th', {}, '場所'), h('th', {}, ''))),
        h('tbody', {}, S.ignored.map((r) => h('tr', {}, h('td', {}, r.label), h('td', { style: 'overflow-wrap:anywhere' }, r.path),
          h('td', {}, h('button', { class: 'ghost small', onclick: async () => { await call('ignore.remove', { key: r.k }); S.ignored = await call('ignore.list'); renderSettings(); } }, '戻す')))))));
    }
    if (S.user) el.append(ig);
  }

  function ruleSummary(r) {
    const P = r.params || {}; const bits = [];
    const list = (a) => (a || []).slice(0, 3).join('、') + ((a || []).length > 3 ? ' ほか' : '');
    if (P.names && P.names.length) bits.push('フォルダ名：' + list(P.names));
    if (P.fileNames && P.fileNames.length) bits.push('ファイル：' + list(P.fileNames));
    if (P.inFolderNames && P.inFolderNames.length) bits.push('場所：' + list(P.inFolderNames));
    if (P.pairs && P.pairs.length) bits.push(list(P.pairs));
    if (P.minSizeMB) bits.push(P.minSizeMB + 'MB以上');
    if (P.olderThanDays) bits.push(P.olderThanDays + '日以上使われていない');
    return bits.join(' ／ ');
  }

  /* ----- プロファイル操作 ----- */
  function dupProfile() {
    const p = clone(currentProfile()); delete p.locked;
    p.id = 'c' + Date.now().toString(36); p.name = prompt('新しい設定の名前', p.name + '（コピー）') || p.name;
    S.custom.push(p); S.activeId = p.id; saveProfiles(); S.notice = ''; renderSettings();
  }
  function renameProfile() { const p = editableProfile(); const n = prompt('設定の名前', p.name); if (n) { p.name = n; saveProfiles(); renderSettings(); } }
  function delProfile() {
    const p = currentProfile();
    if (!confirm('「' + p.name + '」を削除します。よろしいですか？')) return;
    S.custom = S.custom.filter((x) => x.id !== p.id); S.activeId = ''; saveProfiles(); renderSettings();
  }
  function exportProfile() {
    const p = clone(currentProfile()); delete p.locked;
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(p, null, 2)], { type: 'application/json' })), download: (p.name || 'profile').replace(/[\\/:*?"<>|]/g, '_') + '.json' });
    document.body.append(a); a.click(); a.remove();
  }
  function importProfile() {
    const inp = h('input', { type: 'file', accept: '.json,application/json' });
    inp.onchange = async () => {
      try {
        const p = JSON.parse(await inp.files[0].text());
        if (!validProfile(p)) throw new Error('設定ファイルの形式が正しくありません');
        p.id = 'c' + Date.now().toString(36); p.options = Object.assign({ ownedOnly: true, scopePrefix: '', excludeFolderNames: [] }, p.options || {});
        S.custom.push(p); S.activeId = p.id; saveProfiles(); S.notice = '「' + p.name + '」を読み込みました。'; renderSettings();
      } catch (e) { S.notice = '読み込めませんでした：' + e.message; renderSettings(); }
    };
    inp.click();
  }
  function moveRule(id, d) {
    const p = editableProfile(); const i = p.rules.findIndex((r) => r.id === id); const j = i + d;
    if (i < 0 || j < 0 || j >= p.rules.length) return;
    [p.rules[i], p.rules[j]] = [p.rules[j], p.rules[i]]; saveProfiles(); renderSettings();
  }
  function removeRule(id) { const p = editableProfile(); p.rules = p.rules.filter((r) => r.id !== id); saveProfiles(); renderSettings(); }

  /* ----- ダイアログ ----- */
  const dlg = () => $('#dlg');
  function openDialog(children) { const d = dlg(); d.oninput = d.onchange = null; d.replaceChildren(...children); if (!d.open) d.showModal(); }
  function closeDialog() { const d = dlg(); d.oninput = d.onchange = null; if (d.open) d.close(); }

  function paramField(def, val) {
    if (def.type === 'list') return { el: h('label', { class: 'field' }, h('span', {}, def.label), h('textarea', { rows: 4, 'data-k': def.k }, (val || []).join('\n'))), get: (e) => e.querySelector('textarea').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
    if (def.type === 'select') return { el: h('label', { class: 'field' }, h('span', {}, def.label), h('select', { 'data-k': def.k }, def.options.map(([v, t]) => h('option', { value: v, selected: v === val }, t)))), get: (e) => e.querySelector('select').value };
    return { el: h('label', { class: 'field' }, h('span', {}, def.label), h('input', { type: 'number', min: 0, step: 'any', value: val == null ? def.def : val, 'data-k': def.k })), get: (e) => Number(e.querySelector('input').value) || 0 };
  }
  function ruleForm(rule, onSave) {
    const T = DC.RULE_TYPES[rule.type];
    const name = h('input', { type: 'text', value: rule.name, style: 'width:100%' });
    const conf = h('select', {}, ['A', 'B', 'C'].map((c) => h('option', { value: c, selected: c === (rule.confidence || 'B') }, c + '：' + { A: '確実（再生成できる等）', B: '根拠あり', C: '要判断' }[c])));
    const note = h('textarea', { rows: 2 }, rule.note || '');
    const fields = T.params.map((def) => paramField(def, (rule.params || {})[def.k]));
    const collect = () => { const params = {}; T.params.forEach((def, i) => { params[def.k] = fields[i].get(fields[i].el); }); return params; };
    const desc = h('div', { class: 'ruledesc' });
    const upd = () => { desc.replaceChildren(h('b', {}, 'この設定で拾うもの：'), DC.describeRule({ type: rule.type, params: collect() })); };
    const pv = h('div', { class: 'preview' });
    const pvBody = h('div');
    const pvBtn = h('button', { class: 'primary small', onclick: async () => {
      pvBtn.disabled = true; pvBody.replaceChildren(h('p', { class: 'small muted' }, '試しています…（保存済みの一覧に対して実行します。通信はしません）'));
      try {
        const r = Object.assign({}, rule, { params: collect(), enabled: true });
        const res = await call('analyze', { preview: true, previewN: 12, profile: { name: 'preview', rules: [r], options: currentProfile().options } });
        const x = res.rule;
        pvBody.replaceChildren(
          h('p', {}, x && x.items.length ? [h('b', {}, fmtBytes(x.totalBytes)), '　' + x.countText + ' が該当（上位 ' + x.items.length + ' 件を下に表示）'] : '該当するものはありませんでした。'),
          h('p', { class: 'small muted' }, '全体の条件：' + res.coverage.optionsText + '　／　' + (res.elapsedMs / 1000).toFixed(1) + ' 秒'),
          ...(x ? x.items.map((it) => itemRow({ id: 'pv', name: '試し', noIgnore: true }, it)) : []));
      } catch (e) { pvBody.replaceChildren(h('div', { class: 'notice err' }, e.message)); }
      pvBtn.disabled = false;
    } }, 'この条件で試す');
    pv.append(h('div', { class: 'row' }, pvBtn, h('span', { class: 'small muted' }, '保存する前に、何が出てくるか確認できます')), pvBody);
    openDialog([
      h('h2', {}, rule.name || '新しいルール'), h('p', { class: 'small muted' }, T.label + '：' + T.desc),
      h('label', { class: 'field' }, h('span', {}, 'ルールの名前'), name),
      h('label', { class: 'field' }, h('span', {}, '確からしさ（結果での表示）'), conf),
      ...fields.map((f) => f.el),
      h('label', { class: 'field' }, h('span', {}, '結果に表示する注意書き'), note),
      h('p', { class: 'small muted' }, '名前のパターン：* は任意の文字列、? は1文字。/…/ で囲むと正規表現になります。大文字小文字は区別しません。'),
      desc, pv,
      h('div', { class: 'actions' }, h('button', { class: 'ghost', onclick: closeDialog }, 'キャンセル'),
        h('button', { class: 'primary', onclick: () => {
          onSave(Object.assign({}, rule, { name: name.value.trim() || T.label, confidence: conf.value, note: note.value.trim(), params: collect() }));
          closeDialog();
        } }, '保存'))]);
    upd();
    const d = dlg(); d.oninput = upd; d.onchange = upd;
  }
  function editRule(id) {
    const cur = currentProfile(); const r = cur.rules.find((x) => x.id === id);
    ruleForm(r, (nr) => { const p = editableProfile(); const i = p.rules.findIndex((x) => x.id === id); p.rules[i] = nr; saveProfiles(); renderSettings(); });
  }
  function addRuleDialog() {
    const cur = currentProfile();
    const have = new Set(cur.rules.map((r) => r.id));
    const seen = new Set(); const cat = [];
    for (const p of DC.PRESETS) for (const r of p.rules) if (!have.has(r.id) && !seen.has(r.id)) { seen.add(r.id); cat.push(r); }
    const list = h('div', { class: 'catalog' }, cat.length ? cat.map((r) => h('div', { class: 'c' },
      h('div', {}, h('b', {}, r.name), ' ', h('span', { class: 'badge ' + r.confidence }, confLabel[r.confidence]), h('div', { class: 'small muted' }, DC.RULE_TYPES[r.type].label + '：' + DC.describeRule(r))),
      h('button', { class: 'ghost small', onclick: () => { const p = editableProfile(); p.rules.push(clone(r)); saveProfiles(); closeDialog(); renderSettings(); } }, '追加'))) : h('p', { class: 'muted' }, '追加できる用意済みのルールは、すべて入っています。'));
    const typeSel = h('select', {}, Object.entries(DC.RULE_TYPES).map(([k, v]) => h('option', { value: k }, v.label)));
    openDialog([h('h2', {}, 'ルールを追加'), h('h3', {}, '用意されたルールから'), list,
      h('h3', {}, '自分で作る'), h('div', { class: 'row' }, typeSel, h('button', { class: 'primary small', onclick: () => {
        const type = typeSel.value;
        ruleForm({ id: 'r' + Date.now().toString(36), name: DC.RULE_TYPES[type].label, type, confidence: 'B', enabled: true, note: '', params: DC.defaultParams(type) },
          (nr) => { const p = editableProfile(); p.rules.push(nr); saveProfiles(); renderSettings(); });
      } }, '作る')),
      h('div', { class: 'actions' }, h('button', { class: 'ghost', onclick: closeDialog }, '閉じる'))]);
  }

  /* ---------- 起動 ---------- */
  async function boot() {
    loadProfiles();
    renderChrome(); renderTab();
    try { await loadScript(cfg.GIS_URL); S.gisReady = true; }
    catch (e) { S.gisError = 'Googleのログイン用スクリプトを読み込めませんでした。ネットワークを確認してください。'; }
    if (!S.user) renderTab();
  }
  boot();
})();
