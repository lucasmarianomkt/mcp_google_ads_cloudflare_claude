#!/usr/bin/env bash
# Atualiza o código do MCP do Google Ads já instalado no Cloudflare.
# Mantém os dados do Google e os logins existentes (não pergunta nada do Google).
# Uso: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... bash atualizar.sh
set -euo pipefail
cd "$(dirname "$0")"

WORKER_NAME="google-ads-mcp"
KV_TITLE="google-ads-mcp-oauth"
API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
export WRANGLER_SEND_METRICS=false

passo() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
erro() { printf '\n\033[1;31mERRO: %s\033[0m\n' "$*" >&2; exit 1; }

command -v node >/dev/null || erro "Node.js não encontrado."

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
	read -rsp "Cole o token da API do Cloudflare e aperte Enter: " CLOUDFLARE_API_TOKEN
	echo
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
	read -rp "Cole o ID da conta do Cloudflare e aperte Enter: " CLOUDFLARE_ACCOUNT_ID
fi
CLOUDFLARE_API_TOKEN="$(printf '%s' "$CLOUDFLARE_API_TOKEN" | tr -d '[:space:]')"
CLOUDFLARE_ACCOUNT_ID="$(printf '%s' "$CLOUDFLARE_ACCOUNT_ID" | tr -d '[:space:]')"
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

cf() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); $1"; }

passo "1/4 Conferindo o token..."
if ! cf "$API/user/tokens/verify" 2>/dev/null | json 'sys.exit(0 if d.get("success") else 1)' 2>/dev/null; then
	cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/tokens/verify" 2>/dev/null | json 'sys.exit(0 if d.get("success") else 1)' 2>/dev/null \
		|| erro "Token inválido para a conta $CLOUDFLARE_ACCOUNT_ID."
fi

passo "2/4 Buscando endereço e armazenamento já existentes..."
SUB="$(cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | json 'print((d.get("result") or {}).get("subdomain") or "")')"
[ -n "$SUB" ] || erro "Não achei o subdomínio workers.dev da conta."
URL="https://$WORKER_NAME.$SUB.workers.dev"
KV_ID="$(cf "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces?per_page=100" \
	| json "print(next((n['id'] for n in d.get('result') or [] if n['title']=='$KV_TITLE'), ''))")"
[ -n "$KV_ID" ] || erro "Não achei o KV '$KV_TITLE'. Esta conta ainda não tem o MCP instalado: use instalar.sh."
echo "Endereço: $URL"
echo "KV: $KV_ID"

python3 - "$KV_ID" "$URL/mcp" <<'PY'
import re, sys
kv_id, resource = sys.argv[1], sys.argv[2]
p = "wrangler.jsonc"
s = open(p, encoding="utf-8").read()
s = re.sub(r'("binding":\s*"OAUTH_KV",\s*"id":\s*")[^"]*(")', lambda m: m.group(1) + kv_id + m.group(2), s)
s = re.sub(r'("MCP_RESOURCE":\s*")[^"]*(")', lambda m: m.group(1) + resource + m.group(2), s)
open(p, "w", encoding="utf-8").write(s)
PY

passo "3/4 Instalando dependências (1 a 2 minutos)..."
npm ci --no-audit --no-fund --loglevel=error

passo "4/4 Publicando a nova versão..."
npx wrangler deploy

sleep 3
STATUS="$(curl -s -o /dev/null -w '%{http_code}' "$URL/.well-known/oauth-protected-resource/mcp" || true)"
printf '\n\033[1;32mAtualizado!\033[0m (teste do endereço: HTTP %s)\n' "$STATUS"
echo "Se as ferramentas novas não aparecerem no Claude, desconecte e conecte o conector de novo."
