# Deploying Rental Messaging on a VPS with Coolify

Target: `https://dash.gutenbergelite.com` on an 8 GB Linux VPS, managed by Coolify, built from GitHub (`keemx1/rental-management`, branch `main`).

Keep in mind:
- **Supabase stays** for the PostgreSQL database and for Storage (agreements bucket). Nothing is moved, so no database export or file migration is needed.
- **Local folders must be carried over**: generated PDFs, WhatsApp session keys, offline uploads and the agreements inbox. These are *not* in git and are not in Supabase.
- **Only one copy of the app may run against the database at a time.** The monthly rollover (06:00), the WhatsApp gateway and the agreements inbox all run inside the app. Running the Windows copy and the VPS copy together would duplicate rollover and messages.

---

## 0. What moves and what stays

| Item | Where it lives now | After migration |
|---|---|---|
| Source code | GitHub `keemx1/rental-management` `main` | Same. Coolify pulls from it |
| Database | Supabase PostgreSQL (`DATABASE_URL`) | Same. No change |
| Agreements files | Supabase Storage bucket | Same. No change |
| Generated PDFs | `backend/storage/documents/` on disk | Copy to a Coolify volume |
| WhatsApp session keys | `backend/whatsapp/sessions/` on disk | Copy to a Coolify volume (avoids re-scanning the QR code) |
| Offline uploads | `backend/uploads/offline/` on disk | Copy to a Coolify volume |
| Agreements inbox | `agreements_inbox/` on disk | Copy to a Coolify volume |
| Secrets | local `.env` (not in git) | Entered in Coolify's environment variables |
| Logo | `img/` (tracked in git) | Comes with the image |

Before any copy, verify the counts (section 7) so nothing is lost.

---

## 1. Cloudflare DNS for the new domain

Your domain `gutenbergelite.com` is already registered in Cloudflare.

1. Cloudflare dashboard → your domain → **DNS → Records → Add record**.
2. Type `A`, Name `dash`, IPv4 address = **your VPS public IP**, Proxy status = **DNS only (grey cloud)** for now.
   - Grey cloud is needed for Coolify to get the Let's Encrypt certificate. After the first successful HTTPS load you can turn the proxy on (orange cloud) and set SSL/TLS mode to **Full (strict)**.
3. Save. Check later with `nslookup dash.gutenbergelite.com` on your PC; it should return the VPS IP.

---

## 2. Create the VPS

Recommended provider: Hetzner (Cloud, shared vCPU, 8 GB). Any provider with a 8 GB Ubuntu 24.04 LTS server works.

1. Create server: **Ubuntu 24.04 LTS**, 8 GB RAM, 2+ vCPU, 80 GB+ disk, IPv4 enabled.
2. Add your **SSH public key** during creation (the one from your PC, e.g. `~/.ssh/id_ed25519.pub`). Do not use a password.
3. Note the **public IPv4** (this is the IP for the Cloudflare A record).

First login from your PC (PowerShell or Windows Terminal):

```bash
ssh root@<VPS_IP>
```

Basic hardening (run once on the VPS):

```bash
apt-get update && apt-get -y upgrade
apt-get -y install ufw unattended-upgrades
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp     # SSH
ufw allow 80/tcp     # HTTP (Let's Encrypt + redirect)
ufw allow 443/tcp    # HTTPS (the app)
ufw allow 8000/tcp   # Coolify dashboard (close it later, see section 3)
ufw --force enable
```

Disable password logins: edit `/etc/ssh/sshd_config`, set `PasswordAuthentication no` and `PermitRootLogin prohibit-password`, then `systemctl restart ssh`. Keep your current SSH session open until you confirm you can log in with the key from a second window.

Set the timezone so cron/rollover times match Kenya:

```bash
timedatectl set-timezone Africa/Nairobi
```

---

## 3. Install Coolify

On the VPS (as root), using Coolify's official installer:

```bash
curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash
```

When it finishes it prints the dashboard address `http://<VPS_IP>:8000`.

1. Open `http://<VPS_IP>:8000` **immediately** and create the admin account. The first visitor becomes the admin, so do it right away.
2. Enable two-factor authentication for that admin account.
3. Back up the generated secrets file to a safe place (password manager):

   ```bash
   cat /data/coolify/source/.env
   ```

   This contains `APP_KEY`, which Coolify needs to restore from a backup. Keep it private.

Once the domain works (section 6), close the port-8000 dashboard to the internet and reach it through its domain instead:

```bash
ufw delete allow 8000/tcp
```

(Coolify's own setup can also add a domain for its dashboard in **Settings → Instance**; do that only after the app itself is live.)

---

## 4. Connect GitHub to Coolify

1. Coolify dashboard → **Sources → + Add → GitHub App**.
2. Follow the prompts: create the GitHub App, then **install it** on your account and select only the repository `keemx1/rental-management` (read access to code is enough).
3. Back in Coolify, confirm the source shows as connected.

Once connected, GitHub notifies Coolify on every push, so each push to `main` triggers an automatic deploy (section 6, step 7).

---

## 5. Repository files for the container

These files were added to the repo for this migration:

- `Dockerfile`: Node 20 + Chromium (needed for PDFs and the WhatsApp gateway), runs `node backend/server.js` on port 3003.
- `.dockerignore`: keeps `.env`, local data, `node_modules` and `scratch/` out of the image.

Commit and push them before creating the Coolify application (section 6). Verify with:

```bash
git status
git add Dockerfile .dockerignore docs/DEPLOY_COOLIFY.md
git commit -m "docker + coolify deployment files"
git push origin main
```

---

## 6. Create the application in Coolify

1. **Projects → + Add** → name it `rental-messaging` → open the project → **+ New → Public/Private Repository (GitHub App)**.
   - Select the GitHub App source, repository `keemx1/rental-management`, branch `main`.
2. **Build pack**: choose **Dockerfile**. Dockerfile location: `Dockerfile` (root).
3. **Ports**: set **Ports Exposes = 3003**.
4. **Domains**: set `https://dash.gutenbergelite.com`.
5. **Instances**: set replicas to **1**. Never scale this app above 1 (scheduler and WhatsApp must run once).
6. **Health check** (optional): path `/api/health`, port `3003`.
7. **Auto deploy**: keep **Auto Deploy on push** enabled for `main`. Each push to `main` now rebuilds and redeploys.
8. **Environment variables**: add them in Coolify (section 8). Do not commit `.env`.
9. **Persistent storage**: add the four volumes in section 9 *before the first deploy*.
10. Click **Deploy**. Watch the build log. The first build takes several minutes (Chromium install).

When the deploy is healthy, Coolify issues the certificate for `dash.gutenbergelite.com` automatically. If it fails, check the Cloudflare record is grey-cloud and points to the VPS IP.

---

## 7. Copy local data to the VPS (before cutover)

Do this **after the 06:00 rollover has been verified** and while the Windows server is still running. The copy is read-only on the Windows side.

### 7a. Make a manifest on Windows (verification baseline)

From `C:\apps\rental_messaging` in PowerShell:

```powershell
$folders = @('backend\storage\documents','backend\whatsapp\sessions','backend\uploads','agreements_inbox')
foreach ($f in $folders) {
  if (Test-Path $f) {
    $files = Get-ChildItem $f -Recurse -File
    "{0}  files={1}  bytes={2}" -f $f, $files.Count, ($files | Measure-Object Length -Sum).Sum
  } else { "{0}  (missing)" -f $f }
}
```

Save this output. You will compare it on the VPS.

### 7b. Archive and upload

```powershell
tar -czf rental-data.tar.gz backend/storage/documents backend/whatsapp/sessions backend/uploads agreements_inbox
scp rental-data.tar.gz root@<VPS_IP>:/root/
```

(Windows 10/11 has `tar` and `scp` built in. If `tar` is missing, zip the four folders and use `scp` on the zip.)

Also back up the database defensively, even though Supabase keeps its own backups. Use the Supabase dashboard **Database → Backups**, or run `pg_dump` against `DATABASE_URL` and save the file offline.

### 7c. Place the data in the Coolify volumes

After the first deploy (section 6), Coolify has created the named volumes. Find their host paths:

```bash
docker volume ls | grep rental
```

Stop the app in Coolify first (**Stop**), then on the VPS:

```bash
mkdir -p /root/restore && tar -xzf /root/rental-data.tar.gz -C /root/restore
# map each folder onto its volume (replace the volume names with the ones from `docker volume ls`)
cp -a /root/restore/backend/storage/documents/.   /var/lib/docker/volumes/<documents-volume>/_data/
cp -a /root/restore/backend/whatsapp/sessions/.   /var/lib/docker/volumes/<sessions-volume>/_data/
cp -a /root/restore/backend/uploads/.             /var/lib/docker/volumes/<uploads-volume>/_data/
cp -a /root/restore/agreements_inbox/.            /var/lib/docker/volumes/<inbox-volume>/_data/
```

Then **Start** the app in Coolify.

### 7d. Verify the copy

```bash
for v in <documents-volume> <sessions-volume> <uploads-volume> <inbox-volume>; do
  echo "$v files=$(find /var/lib/docker/volumes/$v/_data -type f | wc -l)"
done
```

Compare the file counts with the Windows manifest from 7a. They must match exactly. Do not start the app before this check passes.

---

## 8. Environment variables (enter in Coolify)

Names below come from the local `.env`. Copy the **values** from your local `.env` in a secure way (do not paste them into chat or git). Required values for production:

| Variable | Value / notes |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `3003` |
| `HOST` | `0.0.0.0` |
| `DATABASE_URL` | same Supabase connection string as now |
| `JWT_SECRET` | same as now (32+ characters). Keep it the same to avoid logging everyone out |
| `JWT_EXPIRES_IN` | same as now (default `8h`) |
| `CORS_ORIGIN` | `https://dash.gutenbergelite.com` (**required in production**) |
| `TRUST_PROXY` | `1` (**required behind Coolify's proxy**, so rate limits see real client IPs) |
| `CRON_TZ` | `Africa/Nairobi` |
| `SUPABASE_URL` | same as now |
| `SUPABASE_SERVICE_ROLE_KEY` | same as now |
| `BRAND_NAME` | same as now |
| `MPESA_PAYBILL` | same as now |
| `WHATSAPP_PROVIDER` | same as now |
| `WHATSAPP_SEND_DELAY_MS` | same as now |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_NUMBER`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_DOCUMENT_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_WABA_ID`, `WHATSAPP_LINKED_PROVIDER` | same as now (only if those providers are in use) |
| `AGREEMENTS_INBOX_DIR` | `/app/agreements_inbox` (already set in the Dockerfile; set here only to override) |
| `PUPPETEER_EXECUTABLE_PATH` | `/usr/bin/chromium` (already set in the Dockerfile) |
| `SEED_ADMIN_USERNAME`, `SEED_ADMIN_PASSWORD`, `SEED_DEMO_TENANTS` | **Do not set `SEED_DEMO_TENANTS=true`**. The admin seed only creates a user if none exists, so leave these unset on the VPS |

Mark `JWT_SECRET`, `DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TWILIO_AUTH_TOKEN` as **secret** in Coolify.

After saving, click **Redeploy** so the new variables take effect.

---

## 9. Persistent volumes

Add these in Coolify → application → **Storages**. Type: *Persistent Storage* (named volume). Each must be listed before the first deploy so data survives redeploys.

| Name (suggested) | Container path |
|---|---|
| `rental-documents` | `/app/backend/storage/documents` |
| `rental-whatsapp-sessions` | `/app/backend/whatsapp/sessions` |
| `rental-uploads` | `/app/backend/uploads` |
| `rental-agreements-inbox` | `/app/agreements_inbox` |

Redeploys keep volumes. Deleting the application in Coolify does **not** delete named volumes by default, but do not delete volumes manually.

---

## 10. WhatsApp session

The WhatsApp keys are in `rental-whatsapp-sessions` after section 7. Two rules:

1. **Stop the Windows server before the VPS starts** (section 11). WhatsApp allows one linked session per device. Two live copies will disconnect each other.
2. If the VPS shows *disconnected* or asks for a QR scan after start-up, open the WhatsApp page in the app and scan the QR once. The session is then saved to the volume.

---

## 11. Cutover (the actual move)

Do this in a quiet window, not during rollover (06:00 on the 1st of each month) or when staff are entering payments.

1. **Freeze**: tell staff to stop entering payments and messages for ~30 minutes.
2. **Confirm the rollover is complete** and the monthly report is closed (see the rollover verification list).
3. **Stop the Windows server**: close the `node backend/server.js` process and confirm port 3003 is free:

   ```powershell
   Get-NetTCPConnection -LocalPort 3003 -State Listen -ErrorAction SilentlyContinue
   ```

   No output = stopped.
4. **Copy data** (section 7b to 7d). Verify the file counts.
5. **Start the VPS app** in Coolify. Check the logs (section 12).
6. **Verify** (section 12).
7. **Unfreeze** staff, and tell them the new address is `https://dash.gutenbergelite.com`.
8. Keep the Windows install intact as a rollback (section 13). Do not start it again while the VPS is live.

---

## 12. Verification checklist

Run these after the VPS app starts. Replace `<domain>` with `dash.gutenbergelite.com`.

1. **HTTPS**: `https://<domain>` loads the login page with a valid certificate (padlock).
2. **Health**: `https://<domain>/api/health` returns `{"ok":true,...}`.
3. **Login** with your admin account. Dashboard numbers match the Windows figures from before cutover (tenant count, payments, outstanding totals).
4. **Database counts** (run from the VPS shell with the same `DATABASE_URL`, or read from the app): tenants, payments and `message_logs` must equal the pre-cutover counts. Record them before the move.
5. **Receipts and PDFs**: open an existing receipt from Payment History. It must download (this reads from `documents`).
6. **Agreements**: open an existing tenancy agreement (this reads from Supabase Storage).
7. **WhatsApp**: the gateway status shows connected (or scan the QR once, section 10). Send nothing unless you intend to.
8. **Scheduler**: the logs show `Monthly rollover scheduler registered (06:00 on the 1st)` and the time zone is Africa/Nairobi.
9. **Agreements inbox**: the watcher log line appears at start-up.

Logs in Coolify: application → **Logs**. Look for `[Server] Rental Messaging (production) http://0.0.0.0:3003` and no repeated error lines.

---

## 13. Rollback

If the VPS app misbehaves before anyone enters new data:

1. Stop the app in Coolify.
2. Start the Windows server: `node backend/server.js` from `C:\apps\rental_messaging`. The database is the same Supabase database, so the Windows copy sees everything.
3. Tell staff to use the old address again.

If staff already entered data on the VPS, **do not** start the Windows copy until the data is reconciled; both would write to the same database. Compare the payment and tenant counts first.

---

## 14. Working from your PC with OpenCode (day to day)

1. On your PC: `git clone https://github.com/keemx1/rental-management.git` (once), then `git pull` before each session.
2. Copy your `.env` to the project folder on the PC (it is git-ignored). Use it to run locally on port 3003 if you want.
3. Make changes with OpenCode. Run the relevant tests locally against the database, as before.
4. Commit and push to `main`:

   ```powershell
   git add -A
   git commit -m "describe the change"
   git push origin main
   ```

5. Coolify receives the push and redeploys automatically. Watch the build in Coolify → **Deployments**. The old version keeps running until the new build is healthy.

Rules for safe deploys:
- **Do not edit files on the VPS.** Coolify rebuilds from GitHub; server edits are lost.
- **Push only when the change is tested.** A push to `main` goes live.
- **Do not deploy during the 06:00 rollover on the 1st of the month.** Push before 05:30 or after 06:30.
- If a deploy breaks things, revert the commit on your PC (`git revert <commit>` then push). Coolify rebuilds the previous behaviour.

---

## 15. Backups

- **Supabase**: database and storage are backed up by Supabase (check your plan's backup retention). Also keep a periodic `pg_dump` offline.
- **Volumes** (`documents`, `sessions`, `uploads`, `agreements-inbox`): back them up nightly. A simple option on the VPS:

  ```bash
  mkdir -p /root/backups
  for v in rental-documents rental-whatsapp-sessions rental-uploads rental-agreements-inbox; do
    docker run --rm -v ${v}:/data:ro -v /root/backups:/backup alpine \
      tar -czf /backup/${v}-$(date +%F).tar.gz -C /data .
  done
  ```

  Add that as a cron job (`crontab -e`), and copy the `/root/backups` folder off the server (for example to your PC or to object storage).
- **Coolify itself**: copy `/data/coolify/source/.env` (see section 3) to your password manager.

---

## 16. Costs and capacity

- The 8 GB VPS is enough for Coolify, this app and Chromium. Watch memory in Coolify → **Server → Resources** during the month-end report and PDF runs.
- Keep only one application instance (section 6, step 5).

---

## 17. Quick reference

| Thing | Value |
|---|---|
| Domain | `https://dash.gutenbergelite.com` |
| Repo / branch | `keemx1/rental-management` / `main` |
| App port (inside container) | `3003` |
| Dockerfile | repo root |
| Coolify dashboard | `http://<VPS_IP>:8000` (close publicly after domain works) |
| Time zone | `Africa/Nairobi` (`TZ` and `CRON_TZ`) |
| Rollover | 06:00 on the 1st (scheduler inside the app) |
| Health check | `/api/health` |
