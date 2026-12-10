/* 共通部品：画面（app.js）と ワーカー（worker.js）の両方から使います。 */
(function (g) {
  'use strict';
  const DC = (g.DC = g.DC || {});
  const pad = (x) => String(x).padStart(2, '0');

  /* ---------- 書式 ---------- */
  DC.fmtBytes = function (n) {
    n = Number(n) || 0;
    const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    if (i === 0) return Math.round(n) + ' B';
    return n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2) + ' ' + u[i];
  };
  DC.fmtNum = (n) => Number(n || 0).toLocaleString('ja-JP');
  DC.fmtDate = function (ms) {
    if (!ms) return '-';
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  };
  DC.fmtDateTime = function (ms) {
    if (!ms) return '-';
    const d = new Date(ms);
    return DC.fmtDate(ms) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  DC.driveUrl = function (kind, id) {
    return kind === 'folder'
      ? 'https://drive.google.com/drive/folders/' + encodeURIComponent(id)
      : 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view';
  };
  DC.hash = function (s) { // FNV-1a 32bit
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
  };
  DC.csvCell = function (v) {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  /* ---------- 名前パターン ----------
     * と ? が使える簡易パターン（大文字小文字は区別しない）。
     /正規表現/ の形で書くと正規表現として扱います。 */
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  DC.patternToRegExp = function (p) {
    const m = /^\/(.+)\/([a-z]*)$/.exec(p);
    if (m) {
      const flags = m[2].replace(/[gy]/g, '');
      try { return new RegExp(m[1], flags.includes('i') ? flags : flags + 'i'); }
      catch (e) { return null; }
    }
    let s = '^';
    for (const ch of p) s += ch === '*' ? '.*' : ch === '?' ? '.' : escapeRe(ch);
    return new RegExp(s + '$', 'i');
  };
  // 空のリスト → null（＝絞り込みなし）。有効なパターンが無い → 何にも一致しない関数。
  DC.compileNames = function (list) {
    const arr = (list || []).map((s) => String(s).trim()).filter(Boolean);
    if (!arr.length) return null;
    const items = arr.map((p) => ({ p, re: DC.patternToRegExp(p) })).filter((x) => x.re);
    const f = (name) => { for (let i = 0; i < items.length; i++) if (items[i].re.test(name)) return true; return false; };
    f.which = (name) => { for (let i = 0; i < items.length; i++) if (items[i].re.test(name)) return i; return -1; };
    f.patterns = items.map((x) => x.p);
    return f;
  };

  /* ---------- ルールの種類 ---------- */
  const TOPN = (def) => ({ k: 'topN', label: '表示する最大件数', type: 'number', def });
  const MIN = (def, label) => ({ k: 'minSizeMB', label: label || '最小サイズ（MB）', type: 'number', def });
  const FILES = { k: 'fileNames', label: 'ファイル名（1行に1つ。* と ? が使えます。空欄なら全ファイル）', type: 'list', def: [] };
  const INF = { k: 'inFolderNames', label: 'このフォルダ名の配下にあるものだけ（空欄なら制限なし）', type: 'list', def: [] };

  DC.RULE_TYPES = {
    trash: {
      label: 'ゴミ箱の中身',
      desc: 'ゴミ箱に入っているファイルです。ゴミ箱も容量を使っています。',
      params: [TOPN(50)],
    },
    filePattern: {
      label: 'ファイルの条件で探す',
      desc: 'ファイル名・サイズ・使われていない期間などの条件に合うファイルを探します。',
      params: [
        FILES, INF, MIN(0),
        { k: 'olderThanDays', label: '最終更新・最終閲覧のどちらからも、これ以上の日数が経過（0なら指定なし）', type: 'number', def: 0 },
        { k: 'groupBy', label: '結果のまとめ方', type: 'select', def: 'file',
          options: [['file', 'ファイルごと'], ['folder', 'フォルダごと'], ['pattern', 'パターンごと（件数と合計だけ）']] },
        TOPN(200),
      ],
    },
    folderPattern: {
      label: 'フォルダ名で探す',
      desc: '名前が一致するフォルダを、中身ごとまとめて探します（入れ子の場合は一番外側だけ）。',
      params: [
        { k: 'names', label: 'フォルダ名（1行に1つ。* と ? が使えます）', type: 'list', def: [] },
        MIN(0, 'フォルダ合計の最小サイズ（MB）'), TOPN(200),
      ],
    },
    duplicates: {
      label: '完全に同じ内容のファイル',
      desc: '内容（MD5）が完全に一致するファイルをグループにします。',
      params: [FILES, INF, MIN(1), TOPN(200)],
    },
    dupFolders: {
      label: '中身がほぼ重複しているフォルダ',
      desc: '中身の大半が、別の場所にあるファイルと完全に一致しているフォルダ（バックアップのコピー等）を探します。',
      params: [
        MIN(1, '重複の判定に使うファイルの最小サイズ（MB）'),
        { k: 'minFolderMB', label: '重複分の合計がこれ以上のフォルダだけ（MB）', type: 'number', def: 50 },
        { k: 'minRatioPct', label: '重複している割合（%）がこれ以上', type: 'number', def: 80 },
        TOPN(100),
      ],
    },
    versionSeries: {
      label: '版違いのファイル',
      desc: 'v2・_final・日付・(1) などの目印を除くと同じ名前になるファイルを、同じフォルダ内でまとめます。',
      params: [FILES, MIN(1), TOPN(150)],
    },
    derivedPairs: {
      label: '元ファイルと派生ファイルが並んでいるもの',
      desc: '同じフォルダに「同じ名前で拡張子だけ違う」ファイルや同名フォルダがあるものを探します。',
      params: [
        { k: 'pairs', label: '組み合わせ（1行に1つ。「候補にする拡張子|隣にあるもの」。隣が同名フォルダなら <folder>）', type: 'list', def: [] },
        MIN(1), TOPN(100),
      ],
    },
  };
  DC.defaultParams = function (type) {
    const o = {};
    for (const p of DC.RULE_TYPES[type].params) o[p.k] = Array.isArray(p.def) ? p.def.slice() : p.def;
    return o;
  };

  /* ---------- ルールを日本語の文章にする（画面に常に出して、中身を見える化する） ---------- */
  DC.describeRule = function (rule) {
    const P = Object.assign(DC.defaultParams(rule.type), rule.params || {});
    const q = (a) => (a || []).map((x) => '「' + x + '」').join('、');
    const has = (a) => (a || []).some((x) => String(x).trim());
    const sz = (mb) => (mb >= 1024 ? (mb / 1024).toFixed(1).replace(/\.0$/, '') + 'GB' : mb + 'MB');
    const top = '（大きい順に最大 ' + (P.topN || 100) + ' 件まで表示）';
    const where = has(P.inFolderNames) ? q(P.inFolderNames.filter((x) => String(x).trim())) + ' という名前のフォルダの配下にある、' : '';
    switch (rule.type) {
      case 'trash': return 'ゴミ箱に入っているファイルを、すべて候補にします' + top + '。';
      case 'folderPattern':
        return '名前が ' + (has(P.names) ? q(P.names) : '（未指定）') + ' のどれかに一致するフォルダを、中身ごと候補にします。入れ子になっている場合は、一番外側の1つだけです。'
          + (P.minSizeMB ? 'フォルダの中身の合計が ' + sz(P.minSizeMB) + ' 以上のものだけ。' : '') + top;
      case 'filePattern': {
        const c = [];
        if (has(P.fileNames)) c.push('名前が ' + q(P.fileNames) + ' のどれかに一致');
        if (P.minSizeMB) c.push(sz(P.minSizeMB) + ' 以上');
        if (P.olderThanDays) c.push('最終更新・最終閲覧のどちらからも ' + P.olderThanDays + ' 日以上経過');
        const how = { file: 'ファイルごとに表示', folder: 'フォルダごとにまとめて表示', pattern: 'パターンごとに件数と合計だけ表示' }[P.groupBy || 'file'];
        return where + (c.length ? c.join('、かつ ') : '条件なし（すべてのファイル）') + ' のファイルを候補にします。' + how + top;
      }
      case 'duplicates':
        return where + '内容（MD5）が完全に同じファイルが2つ以上あるとき、1つを残した「余分なコピー」を候補にします。'
          + (has(P.fileNames) ? '名前が ' + q(P.fileNames) + ' のものだけ。' : '') + (P.minSizeMB ? sz(P.minSizeMB) + ' 以上のファイルだけ。' : '') + 'どれを残すかは、あなたが決めます。';
      case 'dupFolders':
        return '配下のファイルのうち ' + (P.minRatioPct || 0) + '% 以上が、別の場所にある同じ内容のファイルと一致しているフォルダを候補にします。重複分の合計が ' + sz(P.minFolderMB || 0) + ' 以上、判定に使うのは ' + sz(P.minSizeMB || 0) + ' 以上のファイルだけ。外側の1つに代表させます。';
      case 'versionSeries':
        return '同じフォルダの中で、v2・_final・日付・(1)・「コピー」などの版の目印を除くと同じ名前になるファイルを1系列とみなし、最新以外を旧版として候補にします。'
          + (has(P.fileNames) ? '名前が ' + q(P.fileNames) + ' のものだけ。' : '') + (P.minSizeMB ? sz(P.minSizeMB) + ' 以上のファイルだけ。' : '');
      case 'derivedPairs':
        return '同じフォルダに、同じ名前で拡張子だけ違うファイル（または同名フォルダ）が並んでいる場合に、次の左側を候補にします：'
          + (has(P.pairs) ? P.pairs.filter((x) => String(x).trim()).map((x) => '「' + x + '」').join('、') : '（未指定）') + '。' + (P.minSizeMB ? sz(P.minSizeMB) + ' 以上のものだけ。' : '');
      default: return '';
    }
  };
  DC.describeOptions = function (o) {
    o = o || {};
    const bits = [o.ownedOnly === false ? '他の人が所有するファイルも含める' : '自分が所有するファイル（と、取得した共有ドライブ）だけ'];
    if (o.scopePrefix) bits.push('範囲：' + o.scopePrefix + ' の配下だけ');
    if ((o.excludeFolderNames || []).length) bits.push('調べないフォルダ：' + o.excludeFolderNames.map((x) => '「' + x + '」').join('、'));
    return bits.join(' ／ ');
  };

  /* ---------- ファイルの種類 ---------- */
  DC.CATEGORIES = [
    ['video', '動画'], ['image', '画像'], ['audio', '音声'], ['pdf', 'PDF'], ['office', 'Office・テキスト'],
    ['archive', '圧縮・ディスクイメージ'], ['gdoc', 'Googleドキュメント類'], ['other', 'その他'],
  ];
  DC.categoryOf = function (mime, name) {
    mime = mime || '';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('application/vnd.google-apps.')) return 'gdoc';
    const dot = (name || '').lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    if (!ext) return 'other';
    if (/^(zip|7z|rar|tar|gz|tgz|bz2|xz|dmg|iso)$/.test(ext)) return 'archive';
    if (/^(docx?|xlsx?|pptx?|key|numbers|pages|odt|ods|odp|csv|txt)$/.test(ext)) return 'office';
    if (/^(mp4|mov|avi|mkv|mxf|wmv|m4v|webm)$/.test(ext)) return 'video';
    if (/^(jpe?g|png|gif|heic|tiff?|psd|ai|raw|cr2|arw|svg)$/.test(ext)) return 'image';
    if (/^(wav|aif|aiff|aifc|mp3|m4a|flac)$/.test(ext)) return 'audio';
    return 'other';
  };
})(self);
