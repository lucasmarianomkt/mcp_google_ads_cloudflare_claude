#!/usr/bin/env bash
# Instala (ou atualiza) o MCP do Google Ads da Morro Alto no Cloudflare Workers.
# Uso: bash instalar.sh
set -euo pipefail
cd "$(dirname "$0")"

WORKER_NAME="google-ads-mcp"
KV_TITLE="google-ads-mcp-oauth"
GOOGLE_CLIENT_ID_PADRAO="207255401763-vlq8dlvmddklg83lvel7692uv1cnk930.apps.googleusercontent.com"
API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
export WRANGLER_SEND_METRICS=false

passo() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
erro() { printf '\n\033[1;31mERRO: %s\033[0m\n' "$*" >&2; exit 1; }

command -v node >/dev/null || erro "Node.js não encontrado."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || erro "Precisa de Node 20 ou mais novo (encontrado: $(node -v))."
command -v python3 >/dev/null || erro "python3 não encontrado."

# ---------------------------------------------------------------- Cloudflare
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
	read -rsp "Cole o token da API do Cloudflare e aperte Enter: " CLOUDFLARE_API_TOKEN
	echo
fi
CLOUDFLARE_API_TOKEN="$(printf '%s' "$CLOUDFLARE_API_TOKEN" | tr -d '[:space:]')"
export CLOUDFLARE_API_TOKEN

cf() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); $1"; }

passo "1/6 Conferindo o token do Cloudflare..."
# Token de usuário (cfut_) é conferido aqui; token de conta (cfat_) é conferido no passo 2.
TOKEN_USUARIO=0
if cf "$API/user/tokens/verify" 2>/dev/null | json 'sys.exit(0 if d.get("success") else 1)' 2>/dev/null; then
	TOKEN_USUARIO=1
fi

passo "2/6 Buscando a conta do Cloudflare..."
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
	CONTAS="$(cf "$API/accounts?per_page=50" 2>/dev/null | json 'print("\n".join(a["id"]+"\t"+a["name"] for a in d.get("result") or []))' 2>/dev/null || true)"
	if [ -z "$CONTAS" ]; then
		echo "Não consegui descobrir a conta só com o token."
		echo "No painel do Cloudflare, abra 'Workers e Pages' e copie o 'ID da conta' (Account ID) na coluna da direita."
		read -rp "Cole o ID da conta do Cloudflare e aperte Enter: " CLOUDFLARE_ACCOUNT_ID
	elif [ "$(printf '%s\n' "$CONTAS" | wc -l)" -gt 1 ]; then
		echo "O token acessa mais de uma conta:"
		printf '%s\n' "$CONTAS" | nl -w2 -s') '
		read -rp "Número da conta que vai receber o MCP: " N
		CLOUDFLARE_ACCOUNT_ID="$(printf '%s\n' "$CONTAS" | sed -n "${N}p" | cut -f1)"
	else
		CLOUDFLARE_ACCOUNT_ID="$(printf '%s\n' "$CONTAS" | cut -f1)"
	fi
fi
CLOUDFLARE_ACCOUNT_ID="$(printf '%s' "$CLOUDFLARE_ACCOUNT_ID" | tr -d '[:space:]')"
[ -n "$CLOUDFLARE_ACCOUNT_ID" ] || erro "Conta não escolhida."
if [ "$TOKEN_USUARIO" != 1 ]; then
	cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/tokens/verify" 2>/dev/null | json 'sys.exit(0 if d.get("success") else 1)' 2>/dev/null \
		|| erro "Token inválido para a conta $CLOUDFLARE_ACCOUNT_ID. Confira se copiou o token inteiro (e o ID da conta)."
fi
export CLOUDFLARE_ACCOUNT_ID
echo "Conta: $CLOUDFLARE_ACCOUNT_ID"

SUB="$(cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | json 'print((d.get("result") or {}).get("subdomain") or "")')"
[ -n "$SUB" ] || erro "A conta ainda não tem um subdomínio workers.dev. No painel do Cloudflare, abra 'Workers e Pages' uma vez para criar, e rode o script de novo."
URL="https://$WORKER_NAME.$SUB.workers.dev"
echo "Endereço do MCP: $URL"

passo "3/6 Preparando o armazenamento dos logins (KV)..."
KV_ID="$(cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces?per_page=100" \
	| json "print(next((n['id'] for n in d.get('result') or [] if n['title']=='$KV_TITLE'), ''))")"
if [ -z "$KV_ID" ]; then
	KV_ID="$(cf -X POST "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces" -d "{\"title\":\"$KV_TITLE\"}" \
		| json 'print((d.get("result") or {}).get("id") or "")')"
	[ -n "$KV_ID" ] || erro "Não foi possível criar o KV. O token precisa da permissão 'Workers KV Storage: Edit'."
	echo "KV criado: $KV_ID"
else
	echo "KV já existia: $KV_ID"
fi

python3 - "$KV_ID" "$URL/mcp" <<'PY'
import re, sys
kv_id, resource = sys.argv[1], sys.argv[2]
p = "wrangler.jsonc"
s = open(p, encoding="utf-8").read()
s = re.sub(r'("binding":\s*"OAUTH_KV",\s*"id":\s*")[^"]*(")', lambda m: m.group(1) + kv_id + m.group(2), s)
s = re.sub(r'("MCP_RESOURCE":\s*")[^"]*(")', lambda m: m.group(1) + resource + m.group(2), s)
open(p, "w", encoding="utf-8").write(s)
PY

# ---------------------------------------------------------------- Google
passo "4/6 Dados do Google"
read -rp "ID do cliente OAuth [Enter = $GOOGLE_CLIENT_ID_PADRAO]: " GOOGLE_CLIENT_ID
GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:-$GOOGLE_CLIENT_ID_PADRAO}"
read -rsp "Cole a chave secreta do cliente OAuth (não aparece na tela) e aperte Enter: " GOOGLE_CLIENT_SECRET
echo
GOOGLE_CLIENT_SECRET="$(printf '%s' "$GOOGLE_CLIENT_SECRET" | tr -d '[:space:]')"
[ -n "$GOOGLE_CLIENT_SECRET" ] || erro "Chave secreta vazia."
read -rp "E-mails que podem usar o MCP, separados por vírgula [Enter = qualquer conta Google com acesso]: " ALLOWED_EMAILS

SECRETS="$(mktemp)"
trap 'rm -f "$SECRETS"' EXIT
chmod 600 "$SECRETS"
GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET" ALLOWED_EMAILS="$ALLOWED_EMAILS" \
python3 - "$SECRETS" <<'PY'
import json, os, secrets, sys
data = {
    "GOOGLE_CLIENT_ID": os.environ["GOOGLE_CLIENT_ID"].strip(),
    "GOOGLE_CLIENT_SECRET": os.environ["GOOGLE_CLIENT_SECRET"].strip(),
    "COOKIE_ENCRYPTION_KEY": secrets.token_hex(32),
}
emails = os.environ.get("ALLOWED_EMAILS", "").strip()
if emails:
    data["ALLOWED_EMAILS"] = emails
json.dump(data, open(sys.argv[1], "w"))
PY

# ---------------------------------------------------------------- Deploy
passo "5/6 Instalando dependências (1 a 2 minutos)..."
npm ci --no-audit --no-fund --loglevel=error

passo "6/6 Publicando no Cloudflare..."
npx wrangler deploy --secrets-file "$SECRETS"

sleep 3
STATUS="$(curl -s -o /dev/null -w '%{http_code}' "$URL/.well-known/oauth-protected-resource/mcp" || true)"

printf '\n\033[1;32mPronto!\033[0m (teste do endereço: HTTP %s)\n' "$STATUS"
cat <<EOF

1) No Google Cloud, em Credenciais > cliente OAuth, adicione esta URI de redirecionamento e salve:
   $URL/callback

2) No Claude, adicione um conector personalizado com esta URL:
   $URL/mcp

EOF
