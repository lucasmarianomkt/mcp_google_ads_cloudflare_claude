import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { exchangeCodeForTokens, getUpstreamAuthorizeUrl, type Props } from "./utils";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	renderApprovalDialog,
	validateCSRFToken,
	validateOAuthState,
} from "./workers-oauth-utils";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

app.get("/", (c) =>
	c.text("MCP do Google Ads da Morro Alto. Conecte no Claude usando esta URL terminada em /mcp."),
);

app.get("/authorize", async (c) => {
	const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	const { clientId } = oauthReqInfo;
	if (!clientId) {
		return c.text("Pedido inválido", 400);
	}

	// Cliente já aprovado neste navegador: vai direto para o login do Google.
	if (await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)) {
		const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);
		return redirectToGoogle(c.req.raw, c.env, stateToken, {
			"Set-Cookie": sessionBindingCookie,
		});
	}

	const { token: csrfToken, setCookie } = generateCSRFProtection();

	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
		csrfToken,
		server: {
			description:
				"Acesso de leitura às contas do Google Ads da MCC da Morro Alto: campanhas, anúncios e indicadores.",
			name: "Google Ads — Morro Alto",
		},
		setCookie,
		state: { oauthReqInfo },
	});
});

app.post("/authorize", async (c) => {
	try {
		const formData = await c.req.raw.formData();
		validateCSRFToken(formData, c.req.raw);

		const encodedState = formData.get("state");
		if (!encodedState || typeof encodedState !== "string") {
			return c.text("Estado ausente no formulário", 400);
		}

		let state: { oauthReqInfo?: AuthRequest };
		try {
			state = JSON.parse(atob(encodedState));
		} catch (_e) {
			return c.text("Estado inválido", 400);
		}

		if (!state.oauthReqInfo || !state.oauthReqInfo.clientId) {
			return c.text("Pedido inválido", 400);
		}

		const approvedClientCookie = await addApprovedClient(
			c.req.raw,
			state.oauthReqInfo.clientId,
			c.env.COOKIE_ENCRYPTION_KEY,
		);

		const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);

		const headers = new Headers();
		headers.append("Set-Cookie", approvedClientCookie);
		headers.append("Set-Cookie", sessionBindingCookie);

		return redirectToGoogle(c.req.raw, c.env, stateToken, Object.fromEntries(headers));
	} catch (error: any) {
		console.error("POST /authorize error:", error);
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		return c.text(`Erro interno: ${error.message}`, 500);
	}
});

async function redirectToGoogle(
	request: Request,
	env: Env,
	stateToken: string,
	headers: Record<string, string> = {},
) {
	return new Response(null, {
		headers: {
			...headers,
			location: getUpstreamAuthorizeUrl({
				clientId: env.GOOGLE_CLIENT_ID,
				hostedDomain: env.HOSTED_DOMAIN || undefined,
				redirectUri: new URL("/callback", request.url).href,
				state: stateToken,
			}),
		},
		status: 302,
	});
}

function parseAllowedEmails(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(/[,;\s]+/)
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * Volta do login do Google: troca o código pelos tokens, confere quem entrou
 * e devolve ao Claude um token próprio do MCP (com os tokens do Google
 * guardados de forma criptografada).
 */
app.get("/callback", async (c) => {
	let oauthReqInfo: AuthRequest;
	let clearSessionCookie: string;

	try {
		const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
		oauthReqInfo = result.oauthReqInfo;
		clearSessionCookie = result.clearCookie;
	} catch (error: any) {
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		return c.text("Erro interno", 500);
	}

	if (!oauthReqInfo.clientId) {
		return c.text("Dados do pedido OAuth inválidos", 400);
	}

	const googleError = c.req.query("error");
	if (googleError) {
		return c.text(`O Google não autorizou o acesso: ${googleError}`, 400);
	}

	const code = c.req.query("code");
	if (!code) {
		return c.text("Código ausente", 400);
	}

	let tokens;
	try {
		tokens = await exchangeCodeForTokens({
			clientId: c.env.GOOGLE_CLIENT_ID,
			clientSecret: c.env.GOOGLE_CLIENT_SECRET,
			code,
			redirectUri: new URL("/callback", c.req.url).href,
		});
	} catch (e: any) {
		console.error("Falha ao trocar o código:", e?.message);
		return c.text("Não foi possível concluir o login com o Google. Tente de novo.", 500);
	}

	if (!tokens.scope?.includes("https://www.googleapis.com/auth/adwords")) {
		return c.text(
			"O acesso ao Google Ads não foi liberado. Refaça a conexão e marque a permissão do Google Ads na tela do Google.",
			400,
		);
	}
	if (!tokens.refreshToken) {
		return c.text(
			"O Google não devolveu o refresh token. Remova o acesso do app em myaccount.google.com/permissions e conecte de novo.",
			400,
		);
	}

	const userResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
		headers: { Authorization: `Bearer ${tokens.accessToken}` },
	});
	if (!userResponse.ok) {
		return c.text("Não foi possível ler os dados da conta Google.", 500);
	}
	const { id, name, email } = (await userResponse.json()) as {
		id: string;
		name: string;
		email: string;
	};

	const allowed = parseAllowedEmails(c.env.ALLOWED_EMAILS);
	if (allowed.length > 0 && !allowed.includes((email ?? "").toLowerCase())) {
		return c.text(`A conta ${email} não tem permissão para usar este MCP.`, 403);
	}

	const props: Props = {
		email,
		name,
		googleAccessToken: tokens.accessToken,
		googleRefreshToken: tokens.refreshToken,
		googleExpiresAt: tokens.expiresAt,
	};

	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		metadata: { label: name || email },
		props,
		request: oauthReqInfo,
		scope: oauthReqInfo.scope,
		userId: id,
	});

	const headers = new Headers({ Location: redirectTo });
	if (clearSessionCookie) {
		headers.set("Set-Cookie", clearSessionCookie);
	}
	return new Response(null, { status: 302, headers });
});

export { app as GoogleHandler };
