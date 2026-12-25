# Staging deploy hook (OPS-03)

**Status: guide and templates. Not yet installed on the staging server.** Deploying needs the owner's approval
(AGENTS.md rule 7). There are no GitHub Actions: the hook is called by a person (or a script they run) with one commit
SHA.

What it gives you: `POST https://milagros-api.staging.lguids.com.ph/hooks/deploy-staging` with a secret header and
`{"commit": "<sha>"}` unpacks that commit of `main` on the VM, swaps the API container, checks that
`GET /api/v1/health/live` reports that commit (BE-07, `build.commit`), and starts the previous container again if it
does not.

The pieces:

- `scripts/staging/deploy.sh`: the deploy itself (one SHA in; release folder, install, backup, swap, health check,
  rollback, log). `scripts/staging/deploy.test.sh` runs it against a fake Docker.
- `scripts/staging/hooks.json`: the [adnanh/webhook](https://github.com/adnanh/webhook) listener's config.
- This guide, for whoever has a shell on the staging VM: the Linode **LGUIDS-SHARED-LINODE** (`docs/production.md` §8).

**The VM is shared with Taytay, Esperanza and eBPCO.** Everything here touches only Milagros containers, Milagros
folders and one new listener service:

- Never restart Caddy, Docker or any other service. Caddy is **eBPCO's container** (`ebpco-caddy-1`); it gets a
  `caddy reload` after `caddy validate`, and only with the eBPCO owner's agreement, because its config is their file.
- Never run a global prune (`docker system prune` or `docker image prune`): it would delete other projects' images.
- Linode backups are off for this VM. `deploy.sh` archives the Milagros data and uploads before every deploy and keeps
  the last 5 (`/srv/milagros-support-staging/backups/milagros-data-<time>-before-<commit>.tgz`). Those are the only
  backups, so check that they appear.

## 1. How the API runs (recorded 12 Nov 2026, read-only checks)

| | On the server |
|---|---|
| Container | `milagros-staging-bbebb24`, one plain `docker run` (no Compose), `restart=unless-stopped`, as root |
| Image | stock `node` image (`sha256:9f0dde62d10e…`, 28 Oct 2026), not a Milagros build; no ffmpeg |
| Command | `node --import tsx /app/start.mjs` (`start.mjs` is not in the repo; it lives in the release folder) |
| Code | `/srv/milagros-support-staging/main-bbebb24-20261110-063926` → `/app` (a source tree with `node_modules`) |
| Data | `/srv/milagros-support-staging/support-20261030-r1/{data,uploads}` → `/var/lib/milagros/{data,uploads}` (11 MB, file adapter) |
| Secret | `…/support-20261030-r1/secrets/firebase-runtime-r1.json` → `/run/secrets/firebase.json` (read-only) |
| Settings | the container's environment (`ENV_FILE=/nonexistent`, so no `.env` file is read) |
| Networks | default `bridge`, and `milagros-support-staging` (gateway `172.20.0.1`) with the alias `milagros-food-20261102-r1` |
| Port | `127.0.0.1:3401` |
| Caddy | `ebpco-caddy-1`, config `/opt/ebpco/Caddyfile` (built from `sites/*.caddy` by their `caddy-assemble.sh`, see 4; mounted read-only at `/etc/caddy/Caddyfile`); the Milagros block is `reverse_proxy milagros-food-20261102-r1:3401` |

`deploy.sh` reproduces the live container from what it reads with `docker inspect` (image, command, environment,
mounts): only `/app` changes, to the new release folder, plus `BUILD_COMMIT` and `BUILT_AT`. The network alias must
stay `milagros-food-20261102-r1`, or Caddy loses the API. Earlier hand-made scripts are in `/root/deploy-milagros.sh`
and `/root/fix-milagros.sh`.

If any of this has changed, run the checks again before installing:

```sh
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}' | grep milagros
docker inspect milagros-staging-bbebb24 --format '{{json .Mounts}}'
docker inspect milagros-staging-bbebb24 --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{$v.Aliases}} {{$v.Gateway}}{{println}}{{end}}'
```

## 2. A read-only deploy key for the repo

```sh
sudo mkdir -p /opt/milagros
sudo ssh-keygen -t ed25519 -N '' -C 'milagros-staging-deploy (read-only)' -f /root/.ssh/milagros_deploy
sudo cat /root/.ssh/milagros_deploy.pub
```

In GitHub: **Upupapp/Milagros-Backend → Settings → Deploy keys → Add deploy key**. Paste the public key, and leave
"Allow write access" **off**. Then:

```sh
sudo tee -a /root/.ssh/config >/dev/null <<'EOF'
Host github-milagros
  HostName github.com
  User git
  IdentityFile /root/.ssh/milagros_deploy
  IdentitiesOnly yes
EOF
sudo git clone github-milagros:Upupapp/Milagros-Backend.git /opt/milagros/Milagros-Backend
```

## 3. Install the deploy script and the webhook listener

```sh
sudo cp /opt/milagros/Milagros-Backend/scripts/staging/deploy.sh /opt/milagros/deploy.sh
sudo chmod 750 /opt/milagros/deploy.sh                   # its defaults match §1; change them only if §1 changed
sudo touch /var/log/milagros-deploy.log
sudo apt-get install -y webhook                          # adnanh/webhook (Ubuntu package)
sudo mkdir -p /etc/webhook
sudo cp /opt/milagros/Milagros-Backend/scripts/staging/hooks.json /etc/webhook/milagros-hooks.json
sudo chmod 600 /etc/webhook/milagros-hooks.json          # it will hold the token
```

The listener must be reachable by the Caddy **container**, so it cannot listen on `127.0.0.1` (inside a container that
is the container itself). It listens on the `milagros-support-staging` network's gateway, `172.20.0.1`, which only
the containers on that network (Milagros and eBPCO's Caddy) and the server itself can reach:

```sh
sudo tee /etc/systemd/system/milagros-webhook.service >/dev/null <<'EOF'
[Unit]
Description=Milagros staging deploy hook
After=network-online.target docker.service
Wants=docker.service
[Service]
ExecStart=/usr/bin/webhook -hooks /etc/webhook/milagros-hooks.json -ip 172.20.0.1 -port 9000 -verbose
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now milagros-webhook
sudo systemctl status milagros-webhook --no-pager | head -5
```

If `sudo ufw status` says `active`, let the Caddy container reach it (and nothing else):
`sudo ufw allow from 172.20.0.0/16 to 172.20.0.1 port 9000 proto tcp`.

## 4. The Caddy route (eBPCO's Caddy: agree it with the eBPCO owner first)

eBPCO's deploys build the live `/opt/ebpco/Caddyfile` again from `Caddyfile.ebpco` and every `/opt/ebpco/sites/*.caddy`
(their `deploy/README.md`). **Never edit the live file by hand: the change is lost at their next deploy.** Milagros has
its own site file there. See what is in it, keep a copy, and change only that file:

```sh
ls -l /opt/ebpco/sites/ && cat /opt/ebpco/sites/milagros.caddy
sudo cp -p /opt/ebpco/sites/milagros.caddy /root/milagros.caddy.bak-$(date +%Y%m%d)   # outside sites/, or it is loaded too
sudo nano /opt/ebpco/sites/milagros.caddy
```

If that file does not exist, stop and ask the eBPCO owner: the Milagros block is then still in another file, and a second
one with the same address would be refused. Change only the Milagros block, from

```
milagros-api.staging.lguids.com.ph {
    reverse_proxy milagros-food-20261102-r1:3401
}
```

to

```
milagros-api.staging.lguids.com.ph {
    handle /hooks/* {
        reverse_proxy 172.20.0.1:9000
    }
    handle {
        reverse_proxy milagros-food-20261102-r1:3401
    }
}
```

(keep the name in the second `reverse_proxy` as you found it). Then build the live file with their script, which checks it
with the running Caddy and installs it only when it is valid, and reload (a reload keeps every site up; never restart it):

```sh
cd /opt/ebpco && sudo ./caddy-assemble.sh
sudo docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
sudo docker exec ebpco-caddy-1 grep -n -A8 milagros-api.staging /etc/caddy/Caddyfile
```

Right after, check that eBPCO's own site and `https://milagros-api.staging.lguids.com.ph/api/v1/health/live` still
answer. If the script refuses the file or a site does not answer, put the copy back, run the two commands again and stop.

## 5. The token

```sh
openssl rand -hex 32
```

Put it in `/etc/webhook/milagros-hooks.json` in place of `REPLACE_WITH_THE_LONG_RANDOM_TOKEN`, then
`sudo systemctl restart milagros-webhook` (only this service). Keep it in the team's password manager. **Never commit
it**: the repo copy keeps the placeholder. The listener checks it on the `X-Deploy-Token` header and passes only
`payload.commit` to the script. The script refuses anything that is not a hex SHA of a commit on `origin/main`.

## 6. Test

From your own computer (the token in an environment variable, not typed into a shared shell history):

```sh
SHA=$(git rev-parse --short origin/main)
curl -sS -X POST https://milagros-api.staging.lguids.com.ph/hooks/deploy-staging \
  -H "X-Deploy-Token: $MILAGROS_DEPLOY_TOKEN" -H 'Content-Type: application/json' -d "{\"commit\":\"$SHA\"}"
curl -sS https://milagros-api.staging.lguids.com.ph/api/v1/health/live      # build.commit should be $SHA
```

The first call waits for the whole deploy (a few minutes: `npm ci`, then start-up). Check that a backup appeared in
`/srv/milagros-support-staging/backups`, and that `docker ps` shows `milagros-staging-<sha>` running and the old one
stopped. Also check the refusals: a wrong token gets `Hook rules were not satisfied.`, `{"commit":"main"}` is refused
as not a SHA, and a SHA from another branch is refused as not on `origin/main`. `tail -f /var/log/milagros-deploy.log`
on the VM shows every run.

## Adding or changing a setting (22 Dec 2026)

`deploy.sh` copies the live container's environment, so a new setting goes in `/opt/milagros/staging-settings.env`
(mode 600, `NAME=value` lines), which every deploy applies on top of the copied settings. Install the helper once
(`sudo install -m 750 scripts/staging/set-setting.sh /opt/milagros/set-setting.sh`), then set a secret without it
appearing on screen, in the shell history or in a log:

```sh
ssh -t root@<staging> /opt/milagros/set-setting.sh BREVO_API_KEY      # paste the value at the prompt; it is not shown
echo brevo | ssh root@<staging> /opt/milagros/set-setting.sh MAIL_PROVIDER
```

The change takes effect at the next deploy of a new commit; the deploy log lists the setting names it applied, never
the values. A setting the new code rejects (say `MAIL_PROVIDER=brevo` without `BREVO_API_KEY`) fails the health
check, and the previous container comes back with its old settings.

## Rolling back by hand

The previous container is kept, stopped, after every deploy:

```sh
docker ps -a --filter name=milagros-staging- --format '{{.Names}}\t{{.Status}}'
sudo docker stop milagros-staging-<new> && sudo docker start milagros-staging-<previous>
```

Its release folder is still in `/srv/milagros-support-staging`, so it starts with its own code and settings. **The data
stays as the newer version left it.** Right after a failed start that makes no difference (this is what the script does by
itself). After people have worked on the newer version it can: records it saved in a new form may not be accepted by the
older one (going back past 25 Dec 2026 to `409c87c` or earlier: relief requests matched to a program since then can no
longer be handed out). So after a day of use, fix forward. If going back can't be avoided, restore the backup made before
that deploy too, and tell people that what they entered since is gone.

To restore data, stop
the Milagros container, extract a backup over the data folders (`sudo tar -xzf <backup>.tgz -C /`), then start it.

## What it does not do

- It never deploys on its own. Nothing calls it on a push, and there is no GitHub Actions workflow.
- It does not migrate data. Staging uses the file store, which the new container reuses as is.
- It does not remove old release folders or stopped Milagros containers. Remove them by name when no longer needed
  (never the running one, never another project's): `docker rm milagros-staging-<old>` and
  `sudo rm -rf /srv/milagros-support-staging/main-<old>-<time>`.
- It does not change the image. The stock Node image has no ffmpeg, so MP4 evidence checks
  (`src/adapters/media/local-ffmpeg.ts`) cannot run on staging until the image does.
- Cost: it runs on the existing VM, with no new service. `npm ci` uses the VM's own CPU for a few minutes.
