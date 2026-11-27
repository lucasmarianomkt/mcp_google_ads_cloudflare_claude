// Variáveis e segredos do Worker (definidos no wrangler.jsonc e com `wrangler secret put`).

declare namespace Cloudflare {
	interface Env {
		/** KV que guarda os logins e clientes OAuth. */
		OAUTH_KV: KVNamespace;
		/** URL pública do MCP, terminando em /mcp. */
		MCP_RESOURCE: string;
		/** ID da MCC usada como conta de acesso (login-customer-id). */
		GOOGLE_ADS_LOGIN_CUSTOMER_ID: string;
		/** Versão da API do Google Ads, ex.: v25. */
		GOOGLE_ADS_API_VERSION: string;

		// Segredos
		GOOGLE_CLIENT_ID: string;
		GOOGLE_CLIENT_SECRET: string;
		COOKIE_ENCRYPTION_KEY: string;
		/** Opcional: e-mails autorizados a entrar, separados por vírgula. */
		ALLOWED_EMAILS?: string;
		/** Opcional: restringe o login a um domínio do Google Workspace. */
		HOSTED_DOMAIN?: string;
		/** Opcional: só necessário em versões antigas da API. */
		GOOGLE_ADS_DEVELOPER_TOKEN?: string;
	}
}

interface Env extends Cloudflare.Env {}
