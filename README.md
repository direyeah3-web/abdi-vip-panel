# ABDI VIP PANEL

Modern clean panel: users, licenses, referrals, Telegram status, Gemini AI, and Cloudflare Worker status.

Removed: APK analyzer/patcher, loader helper, loader config, Obsidian auth, and legacy backup scripts.

## Run

```bash
npm install
cp .env.example .env
npm start
```

Set `JWT_SECRET` and `ADMIN_PASSWORD` in the hosting provider environment. Never commit real secrets.
