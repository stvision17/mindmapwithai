# Mindmap DB

Deployed at `~/mindmap-db/` on an internal DB server. `.env` there holds `POSTGRES_PASSWORD` and `DB_BIND_ADDRESS` (the DB server's LAN IP to listen on) — chmod 600, not in git.
Before the first start, put your app host's IP in `pg_hba.conf` (the `192.0.2.51` line is an example).

```
cd ~/mindmap-db && docker compose up -d
```

Backups: `~/mindmap-db/backups/mindmap-YYYYMMDD.dump` daily 03:00 KST, 14 days. Restore: `pg_restore -d mindmap <file>`.
