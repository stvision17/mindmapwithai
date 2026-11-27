# Mindmap DB (server 192.168.0.38)

Deployed at `~/mindmap-db/` on the internal server. `.env` there holds `POSTGRES_PASSWORD` (chmod 600, not in git).

```
cd ~/mindmap-db && docker compose up -d
```

Backups: `~/mindmap-db/backups/mindmap-YYYYMMDD.dump` daily 03:00 KST, 14 days. Restore: `pg_restore -d mindmap <file>`.
