/* 職種別のプリセット。社内で調整したいときは、このファイルを書き換えてください。
   画面の「対象の設定」からは、プリセットを複製して各自が自由に変更できます。

   confidence: 'A' = ほぼ確実に不要（再生成できる等） / 'B' = 根拠つきの候補 / 'C' = 内容を見て判断 */
(function (g) {
  'use strict';
  const DC = (g.DC = g.DC || {});

  function R(id, name, type, confidence, params, note) {
    return { id, name, type, confidence, enabled: true, note: note || '', params };
  }

  /* ===== 全職種共通 ===== */
  const trash = R('trash', 'ゴミ箱の中身', 'trash', 'A', { topN: 50 },
    'ゴミ箱を空にするまで、容量は戻りません。中身を確認してから空にしてください。');

  const dup = R('dup', '完全に同じ内容のファイル', 'duplicates', 'B',
    { fileNames: [], inFolderNames: [], minSizeMB: 1, topN: 200 },
    '内容が完全に一致しています。どれを残すかは用途しだいなので、残す1つを決めて、ほかを整理します。');

  const dupFolders = R('dupFolders', '中身がほぼ重複しているフォルダ', 'dupFolders', 'B',
    { minSizeMB: 1, minFolderMB: 50, minRatioPct: 80, topN: 100 },
    'フォルダごとコピーしたバックアップなどが見つかります。2つのフォルダが互いに重複と表示されたら、片方だけを整理します。');

  const backupNames = R('backupNames', 'バックアップ・コピーっぽい名前のフォルダ', 'folderPattern', 'C',
    {
      names: ['*backup*', '*bakup*', '*バックアップ*', '*コピー*', '*アーカイブ*', '*archive*',
        '/(^|[\\s_\\-.(])(bak|old|copy)([\\s_\\-.)]|$)/i', '/\\(\\d+\\)$/'],
      minSizeMB: 100, topN: 150,
    },
    '名前だけで拾っているので、現役のデータも含まれます。中身と更新日を見て判断してください。');

  const versions = R('versions', '版違いのファイル（v1 / v2 / _final / 日付 など）', 'versionSeries', 'B',
    { fileNames: [], minSizeMB: 1, topN: 150 },
    '最新以外が候補です。ただし最新版が正しいとは限りません。日付だけが違う連番ファイル（録音や日報など）は別物のことがあります。');

  const osJunk = R('osJunk', 'OS・アプリが作る一時ファイル', 'filePattern', 'A',
    {
      fileNames: ['.DS_Store', 'Thumbs.db', 'desktop.ini', '~$*', '.~lock.*', '*.tmp', '*.temp', '*.swp'],
      inFolderNames: [], minSizeMB: 0, olderThanDays: 0, groupBy: 'pattern', topN: 30,
    });

  const bigOld = R('bigOld', '長く使われていない大きなファイル', 'filePattern', 'C',
    { fileNames: [], inFolderNames: [], minSizeMB: 200, olderThanDays: 365, groupBy: 'file', topN: 200 },
    '最終更新・最終閲覧のどちらからも1年以上たっている大きなファイルです。ローカルや外付けディスクへ退避する手もあります。');

  const bigTop = R('bigTop', '容量の大きいファイル（上位）', 'filePattern', 'C',
    { fileNames: [], inFolderNames: [], minSizeMB: 100, olderThanDays: 0, groupBy: 'file', topN: 100 });

  const zipExtracted = R('zipExtracted', '展開済みらしいzip', 'derivedPairs', 'C',
    { pairs: ['zip|<folder>'], minSizeMB: 10, topN: 100 },
    '同じ名前のフォルダが隣にあるzipです。展開済みなら、zipか展開後のどちらかが不要かもしれません。');

  const common = [trash, dup, dupFolders, backupNames, versions, osJunk, bigOld, bigTop, zipExtracted];

  /* ===== エンジニア ===== */
  const regen = R('regen', '再生成できるフォルダ（node_modules など）', 'folderPattern', 'A',
    {
      names: ['node_modules', '__pycache__', '.venv', 'venv', '.gradle', 'DerivedData', 'Pods', '.next', '.nuxt',
        '.cache', '.pytest_cache', '.mypy_cache', '.tox', '.parcel-cache', '.turbo', '.dart_tool', 'site-packages'],
      minSizeMB: 0, topN: 200,
    },
    'インストールやビルドで作り直せるフォルダです。');

  const engineBuild = R('engineBuild', 'Unity / Unreal の再生成フォルダ', 'folderPattern', 'B',
    { names: ['Library', 'Intermediate', 'DerivedDataCache', 'Temp'], minSizeMB: 50, topN: 100 },
    'Library・Intermediate などはエンジンが再生成します。ただし同じ名前で別の用途のフォルダ（ライブラリ置き場など）もあるので、中身を確認してください。');

  const buildMaybe = R('buildMaybe', 'ビルド成果物かもしれないフォルダ（build / bin / dist など）', 'folderPattern', 'C',
    { names: ['build', 'dist', 'target', 'out', 'bin', 'obj', 'Debug', 'Release', 'Binaries'], minSizeMB: 100, topN: 200 },
    '注意：bin や Release は、納品したアプリ本体や素材データが入っていることがあります。消す前に必ず中身を確認してください。');

  const logs = R('logs', 'ログファイル', 'filePattern', 'B',
    { fileNames: ['*.log'], inFolderNames: [], minSizeMB: 1, olderThanDays: 0, groupBy: 'file', topN: 100 });

  const compiled = R('compiled', 'コンパイルの中間ファイル', 'filePattern', 'A',
    { fileNames: ['*.o', '*.obj', '*.pyc', '*.pyo', '*.class', '*.ilk', '*.idb'], inFolderNames: [], minSizeMB: 0, olderThanDays: 0, groupBy: 'pattern', topN: 30 });

  /* ===== デザイナー ===== */
  const adobeCache = R('adobeCache', 'Adobeの自動保存・キャッシュのフォルダ', 'folderPattern', 'B',
    {
      names: ['*Auto-Save*', '*AutoSave*', '*Auto-Recovery*', '*Media Cache*', 'Adobe Premiere Pro Video Previews',
        'Adobe Premiere Pro Audio Previews', '*Preview Files*'],
      minSizeMB: 10, topN: 100,
    },
    '最新の自動保存だけ残して、古いものは不要なことが多いです。');

  const adobeCacheFiles = R('adobeCacheFiles', 'Adobeのキャッシュファイル', 'filePattern', 'B',
    { fileNames: ['*.cfa', '*.pek', '*.ims'], inFolderNames: [], minSizeMB: 0, olderThanDays: 0, groupBy: 'pattern', topN: 30 },
    'Premiere Pro などが自動で作り直す音声・プレビューのキャッシュです。');

  const designBigOld = R('designBigOld', '古い大きな制作データ', 'filePattern', 'C',
    {
      fileNames: ['*.psd', '*.psb', '*.ai', '*.indd', '*.aep', '*.prproj', '*.blend', '*.c4d', '*.fig'],
      inFolderNames: [], minSizeMB: 100, olderThanDays: 365, groupBy: 'file', topN: 150,
    },
    '1年以上使われていない大きな制作データです。納品済み案件のものは、アーカイブへ移す候補です。');

  const videoBigOld = R('videoBigOld', '古い大きな動画', 'filePattern', 'C',
    {
      fileNames: ['*.mp4', '*.mov', '*.mxf', '*.avi', '*.mkv', '*.wmv', '*.m4v'],
      inFolderNames: [], minSizeMB: 500, olderThanDays: 365, groupBy: 'file', topN: 150,
    },
    '書き出し済みの動画が複数あるときは、最終版だけ残す手もあります。');

  /* ===== 企画・営業・事務 ===== */
  const meetingRec = R('meetingRec', 'ミーティングの録画・録音', 'filePattern', 'C',
    {
      fileNames: ['*.mp4', '*.m4a', '*.m4v', '*.mov', '*.webm'],
      inFolderNames: ['*Zoom*', '*Recording*', '*録画*', '*録音*', '*Meet Recordings*'],
      minSizeMB: 50, olderThanDays: 180, groupBy: 'file', topN: 150,
    },
    '半年以上たった録画です。議事録がある会議なら、録画は不要かもしれません。');

  const bigDecks = R('bigDecks', '大きな資料（PowerPoint・PDF）', 'filePattern', 'C',
    { fileNames: ['*.pptx', '*.ppt', '*.pdf', '*.key'], inFolderNames: [], minSizeMB: 50, olderThanDays: 0, groupBy: 'file', topN: 150 },
    '画像を貼り込んだ資料は、画像の圧縮やPDFの最適化で小さくできることがあります。');

  const docPdfPairs = R('docPdfPairs', 'Office文書と同名のPDF', 'derivedPairs', 'C',
    { pairs: ['pdf|docx', 'pdf|pptx', 'pdf|xlsx'], minSizeMB: 1, topN: 100 },
    'PDFを共有用に残してOffice側を消す、あるいは逆に、PDFは書き出しなので不要、など運用しだいです。');

  const gitExclude = ['.git'];
  const opt = (extra) => Object.assign({ ownedOnly: true, scopePrefix: '', excludeFolderNames: [] }, extra || {});

  DC.PRESETS = [
    { id: 'preset-common', name: '共通（全職種向け）', desc: 'ゴミ箱・重複・バックアップ・版違い・大きく古いファイル',
      options: opt(), rules: common },
    { id: 'preset-engineer', name: 'エンジニア', desc: '共通 ＋ node_modules・ビルド成果物・ログなど',
      options: opt({ excludeFolderNames: gitExclude }), rules: common.concat([regen, engineBuild, buildMaybe, logs, compiled]) },
    { id: 'preset-designer', name: 'デザイナー', desc: '共通 ＋ Adobeのキャッシュ・古い制作データ・古い動画',
      options: opt(), rules: common.concat([adobeCache, adobeCacheFiles, designBigOld, videoBigOld]) },
    { id: 'preset-planner', name: '企画・営業・事務', desc: '共通 ＋ 会議の録画・大きな資料・PDFの書き出し',
      options: opt(), rules: common.concat([meetingRec, bigDecks, docPdfPairs]) },
    { id: 'preset-all', name: 'すべて', desc: '用意されたルールをすべて有効にします',
      options: opt({ excludeFolderNames: gitExclude }),
      rules: common.concat([regen, engineBuild, buildMaybe, logs, compiled, adobeCache, adobeCacheFiles, designBigOld, videoBigOld, meetingRec, bigDecks, docPdfPairs]) },
  ];
})(self);
