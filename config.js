/* 設定ファイル。通常は CLIENT_ID だけ設定すれば動きます。 */
window.APP_CONFIG = {
  // Google Cloud で作った OAuth クライアントID（種類: ウェブ アプリケーション）。
  // 空のままでも、画面から入力して各自のブラウザに保存できます。
  CLIENT_ID: '291220545940-j0hc2ihth1gbs5tms0ml5snh4gnoh3jq.apps.googleusercontent.com',

  // 以下は通常は変更不要です。
  SCOPE: 'https://www.googleapis.com/auth/drive.metadata.readonly',
  API_BASE: 'https://www.googleapis.com/drive/v3/',
  GIS_URL: 'https://accounts.google.com/gsi/client',
};
