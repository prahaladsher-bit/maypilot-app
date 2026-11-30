# Windows 11 quick start

Open PowerShell in the extracted project folder.

```powershell
# 1) Start local PostgreSQL and Redis (Docker Desktop must be running)
docker compose up -d

# 2) Create the environment file
Copy-Item server/.env.example server/.env

# 3) Generate secret values locally (copy these into server/.env)
node -e "console.log('SESSION_SECRET=' + require('crypto').randomBytes(48).toString('hex')); console.log('TOKEN_ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"

# 4) Edit server/.env: DATABASE_URL=postgres://postgres:local_dev_only_change_me@localhost:5432/maypilot_socialpilot
#    REDIS_URL=redis://127.0.0.1:6379, ADMIN_EMAIL, strong ADMIN_PASSWORD, GEMINI_API_KEY

# 5) API terminal
Set-Location server
npm install
npm run migrate
npm run seed-admin
npm run dev

# 6) In a second PowerShell terminal, from the project folder
Set-Location server
npm run worker

# 7) In a third PowerShell terminal, from the project folder
Set-Location client
npm install
npm run dev
```

Then open the local URL Vite prints (normally `http://localhost:5173`). Keep the API and worker terminals running. The Telegram bot token should only be entered into the local app's secure connection form; never put it in this file or send it in chat.
