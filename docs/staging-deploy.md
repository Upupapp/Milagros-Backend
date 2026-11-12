# Staging deploy hook (OPS-03)

**Status: guide and templates only. Nothing here has been run against the staging server, and nothing is deployed by
this repo.** Deploying needs the owner's approval (AGENTS.md rule 7). There are no GitHub Actions: the hook is called
by a person (or a script they run) with one commit SHA.

What it gives you: `POST https://milagros-api.staging.lguids.com.ph/hooks/deploy-staging` with a secret header and
`{"commit": "<sha>"}` builds that commit of `main` on the VM, swaps the API container, checks that
`GET /api/v1/health/live` reports that commit (BE-07, `build.commit`), and puts the previous container back if it does
not.

The pieces:

- `scripts/staging/deploy.sh`: the deploy itself (one SHA in; build, swap, health check, rollback, log).
- `scripts/staging/hooks.json`: the [adnanh/webhook](https://github.com/adnanh/webhook) listener's config.
- This guide, for whoever has SSH access to the staging VM: the Linode **LGUIDS-SHARED-LINODE** behind Caddy
  (`docs/production.md` §8).

**The VM is shared with other LGUIDS services.** Everything here touches only the Milagros container, image, env file,
data volume and backup folder:

- Never restart Caddy, Docker or any other service. Caddy gets `systemctl reload caddy` after `caddy validate`.
- Never run a global prune (`docker system prune` or `docker image prune`): it would delete other projects' images.
- Only the new `milagros-webhook` service is added. Nothing else changes.
- Linode backups are off for this VM. `deploy.sh` copies the Milagros data to a dated folder before every deploy and
  keeps the last 5 (`/opt/milagros/backups/data-<time>-<commit>`). Those copies are the only backups, so check that
  they appear.

Placeholders used below and in the templates (change them to match the VM): `/opt/milagros` (install folder),
`/opt/milagros/backups` (data backups),
`/opt/milagros/staging.env` (the API's settings), `milagros-data` (data volume), `milagros-api` (container name),
`127.0.0.1:3401` (where the API listens for Caddy), `REPLACE_WITH_THE_LONG_RANDOM_TOKEN` (the hook token).

## 1. See how the API runs today

Before changing anything, write down what is there, so the deploy script can reproduce it.

```sh
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}'
docker inspect milagros-api --format '{{json .Config.Env}}' | head -c 2000   # settings: do not paste secrets anywhere
docker inspect milagros-api --format '{{json .Mounts}}'                      # the data volume or host folder
systemctl list-units --type=service | grep -i -E 'milagros|node|caddy'      # if it runs as a service instead
cat /etc/caddy/Caddyfile
```

- If the API runs in Docker: keep its settings in `/opt/milagros/staging.env` (one `KEY=value` per line, mode 600,
  owner root), and note its data volume or folder and its port. Set `ENV_FILE`, `DATA_VOLUME`, `CONTAINER` and
  `PORT_BIND` in `deploy.sh` to match. The script reuses them on every deploy.
- If it runs under systemd (not Docker): stop here and tell the backend developer. `deploy.sh` assumes Docker, and it
  needs adapting first.
- Record the commit it runs today, if anyone knows it. From BE-07 on, `curl -s 127.0.0.1:3401/api/v1/health/live`
  shows it once a build sets `BUILD_COMMIT`.

## 2. A read-only deploy key for the repo

```sh
sudo mkdir -p /opt/milagros && cd /opt/milagros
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
sudo chmod 750 /opt/milagros/deploy.sh                   # then edit the placeholders at the top
sudo touch /var/log/milagros-deploy.log
sudo apt-get install -y webhook                          # adnanh/webhook (Debian/Ubuntu package)
sudo cp /opt/milagros/Milagros-Backend/scripts/staging/hooks.json /etc/webhook/hooks.json
sudo chmod 600 /etc/webhook/hooks.json                   # it will hold the token
```

Run the listener on localhost only. Caddy is the only way in:

```sh
sudo tee /etc/systemd/system/milagros-webhook.service >/dev/null <<'EOF'
[Unit]
Description=Milagros staging deploy hook
After=network.target docker.service
[Service]
ExecStart=/usr/bin/webhook -hooks /etc/webhook/hooks.json -ip 127.0.0.1 -port 9000 -verbose
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now milagros-webhook
```

## 4. The Caddy route

In the staging site block of `/etc/caddy/Caddyfile`, put this **above** the API's own `reverse_proxy` line:

```
handle /hooks/* {
	reverse_proxy 127.0.0.1:9000
}
```

Then `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

## 5. The token

```sh
openssl rand -hex 32
```

Put it in `/etc/webhook/hooks.json` in place of `REPLACE_WITH_THE_LONG_RANDOM_TOKEN`, then
`sudo systemctl restart milagros-webhook`. Keep it in the team's password manager. **Never commit it**: the repo copy
keeps the placeholder. To change it later, edit the file and restart the listener the same way. The listener checks it
on the `X-Deploy-Token` header and passes only `payload.commit` to the script. The script refuses anything that is not
a hex SHA of a commit on `origin/main`.

## 6. Test

From your own computer (the token in an environment variable, not typed into a shared shell history):

```sh
SHA=$(git rev-parse --short origin/main)
curl -sS -X POST https://milagros-api.staging.lguids.com.ph/hooks/deploy-staging \
  -H "X-Deploy-Token: $MILAGROS_DEPLOY_TOKEN" -H 'Content-Type: application/json' -d "{\"commit\":\"$SHA\"}"
curl -sS https://milagros-api.staging.lguids.com.ph/api/v1/health/live      # build.commit should be $SHA
```

Check that a backup folder appeared under `/opt/milagros/backups`. Also check the refusals: a wrong token gets `Hook rules were not satisfied.`, `{"commit":"main"}` is refused as not a
SHA, and a SHA from another branch is refused as not on `origin/main`. On the VM, `tail -f /var/log/milagros-deploy.log`
shows every run.

## What it does not do

- It never deploys on its own. Nothing calls it on a push, and there is no GitHub Actions workflow.
- It does not migrate data. Staging uses the file store (`/var/lib/milagros`), which the new container reuses as is.
- It keeps one previous container for rollback, for the length of a deploy only. Older Milagros images stay in
  `docker images milagros-api-staging`. Remove those by name only, never with a global prune (the VM is shared):
  `docker images milagros-api-staging --format '{{.Repository}}:{{.Tag}}' | tail -n +4 | xargs -r docker rmi`
  keeps the newest three.
- To restore data: stop the Milagros container, copy a backup folder's contents back into the data volume (the same
  way `deploy.sh` copies it out, in reverse), then start the container. Only the Milagros container is stopped.
- Cost: it runs on the existing VM, with no new service. The build uses the VM's own CPU for a few minutes.
