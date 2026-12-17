# rcloneのlsjsonでメタデータJSONを取得する例

```bash
rclone lsjson -R --checkers 8 --tpslimit 10 gdrive: --drive-root-folder-id XXXXXXX > result.json
```

- 実際には、`rclone config` で、gdriveという名前でdriveを設定する必要があり、Google CloudコンソールからGoogle Drive APIのOAuthもしくはサービスプリンシパルの設定が必要です。
    - rcloneに許可する権限については、`scope = drive.metadata.readonly` でOKです。
