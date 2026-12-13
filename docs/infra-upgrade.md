# Upgrade do Node.js 20 → 22 na Droplet

Guia para a janela de manutenção (~5 minutos de indisponibilidade da API).

**Por quê:** `@google/genai@3.7.0` exige `node >=22` (hoje roda com o warning
`EBADENGINE` no Node 20.20.2 — funciona, mas sem garantia upstream). Next 16
também recomenda Node 22. Antes e depois, confirme a versão com `node -v`.

## 1. Instalar o nvm (se ainda não existir)

```bash
# no servidor (root)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm --version
```

## 2. Instalar o Node 22 e marcar como default

```bash
nvm install 22        # instala o 22.x mais recente (LTS)
nvm alias default 22  # novas sessões já caem no 22
nvm use 22
node -v               # deve imprimir v22.x.x
```

> O npm que acompanha o Node 22 é novo — confira `npm -v` (≥10.9).

## 3. Reinstalar as dependências nativas (se houver)

O projeto não usa módulos nativos compilados (`better-sqlite3` etc.), então
não é preciso rebuild. Se aparecer erro de ABI em algum pacote:

```bash
cd /opt/bling-sync-hub
npm rebuild
```

## 4. Apontar o systemd para o Node novo

O `bling-hub-api.service` chama o `node`/`npm` do PATH do sistema (provavelmente
`/usr/bin/node` ou `/usr/local/bin/node`, instalado fora do nvm). Como o nvm
instala por usuário, o mais seguro é **fixar o binário novo na unit**:

```bash
# Descubra o caminho do node do nvm:
which node   # ex: /root/.nvm/versions/node/v22.x.x/bin/node

systemctl cat bling-hub-api | grep -i exec   # veja o ExecStart atual
```

Edite a unit (`systemctl edit bling-hub-api.service` — cria um drop-in, sem tocar
no arquivo original) e aponte para o node novo:

```ini
[Service]
ExecStart=
ExecStart=/root/.nvm/versions/node/v22.x.x/bin/node /opt/bling-sync-hub/apps/api/dist/index.js
```

> `ExecStart=` vazio antes limpa o comando original — obrigatório para sobrescrever.
> Repita para `bling-hub-web.service` se ela também invocar `node`/`npm` diretamente.
> Alternativa mais limpa: instalar o Node 22 no sistema (NodeSource) em vez do nvm,
> aí o `/usr/bin/node` já resolve sem editar units — veja a seção "Alternativa".

## 5. Restart e verificação

```bash
systemctl daemon-reload
systemctl restart bling-hub-api bling-hub-web
systemctl status bling-hub-api --no-pager | head -5
journalctl -u bling-hub-api -n 20 --no-pager        # não deve aparecer EBADENGINE
curl -s http://127.0.0.1:3001/health               # esperado: "status":"ok"
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/   # esperado: 200
curl -s -o /dev/null -w '%{http_code}\n' https://hub.jhshopping.com.br/health
```

## 6. Rollback (se algo quebrar)

```bash
# Se usou drop-in no systemd:
systemctl revert bling-hub-api bling-hub-web   # remove o drop-in
systemctl daemon-reload
systemctl restart bling-hub-api bling-hub-web

# Ou simplesmente:
nvm use 20 && nvm alias default 20
```

O Node 20 continua instalado (`nvm ls` mostra as duas versões); o rollback é
só trocar o binário e reiniciar.

## Alternativa: Node 22 no sistema (sem nvm)

Se preferir o node em `/usr/bin` (units de systemd inalteradas):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node -v   # v22.x.x — substitui o 20 no PATH do sistema
systemctl restart bling-hub-api bling-hub-web
```

É a opção mais simples para systemd, mas não deixa o 20 instalado para rollback
instantâneo (rollback = `apt-get install nodejs=20.*` reinstalando o pacote).
Como é janela de manutenção, recomendo **nvm** — rollback em segundos.
