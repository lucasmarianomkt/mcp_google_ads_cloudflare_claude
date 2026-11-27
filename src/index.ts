import { env } from "cloudflare:workers";
import OAuthProvider, { GrantType, OAuthError } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { GoogleHandler } from "./google-handler";
import { createServer } from "./mcp-server";
import { refreshGoogleToken, type Props } from "./utils";

const mcpHandler = createMcpHandler(createServer);

export default new OAuthProvider<Env>({
	apiHandler: {
		fetch(request: Request, env: Env, ctx: ExecutionContext) {
			return mcpHandler(request, env, ctx);
		},
	},
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GoogleHandler as any,
	tokenEndpoint: "/token",
	resourceMetadata: { resource: env.MCP_RESOURCE, resource_name: "Google Ads — Morro Alto" },
	// Mantém o token do Google em dia sempre que o Claude renova o token do MCP.
	tokenExchangeCallback: async ({ grantType, props }) => {
		const p = props as Props;
		if (grantType === GrantType.AUTHORIZATION_CODE) {
			const secondsLeft = Math.floor((p.googleExpiresAt - Date.now()) / 1000) - 120;
			return { accessTokenTTL: Math.max(300, secondsLeft) };
		}
		if (grantType === GrantType.REFRESH_TOKEN) {
			try {
				const fresh = await refreshGoogleToken({
					clientId: env.GOOGLE_CLIENT_ID,
					clientSecret: env.GOOGLE_CLIENT_SECRET,
					refreshToken: p.googleRefreshToken,
				});
				const newProps: Props = {
					...p,
					googleAccessToken: fresh.accessToken,
					googleExpiresAt: fresh.expiresAt,
				};
				return { newProps, accessTokenTTL: Math.max(300, fresh.expiresIn - 120) };
			} catch (e: any) {
				if (/invalid_grant/.test(String(e?.message))) {
					throw new OAuthError("invalid_grant", {
						description: "O acesso ao Google foi revogado ou expirou. Conecte de novo.",
					});
				}
				// Falha temporária: mantém os dados; as ferramentas tentam renovar sozinhas.
				return;
			}
		}
	},
});
