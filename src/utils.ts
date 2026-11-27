/**
 * Login com o Google (OAuth 2.0) e renovação do token de acesso.
 */

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

// Escopos pedidos ao Google: identificação da pessoa + leitura do Google Ads.
export const GOOGLE_SCOPES = [
	"openid",
	"email",
	"profile",
	"https://www.googleapis.com/auth/adwords",
].join(" ");

// Dados guardados (criptografados) junto com o token que o Claude recebe.
export type Props = {
	name: string;
	email: string;
	googleAccessToken: string;
	googleRefreshToken: string;
	/** Momento (ms desde 1970) em que o googleAccessToken expira. */
	googleExpiresAt: number;
};

export function getUpstreamAuthorizeUrl({
	clientId,
	redirectUri,
	state,
	hostedDomain,
}: {
	clientId: string;
	redirectUri: string;
	state: string;
	hostedDomain?: string;
}) {
	const upstream = new URL(GOOGLE_AUTHORIZE_URL);
	upstream.searchParams.set("client_id", clientId);
	upstream.searchParams.set("redirect_uri", redirectUri);
	upstream.searchParams.set("scope", GOOGLE_SCOPES);
	upstream.searchParams.set("response_type", "code");
	// offline + consent: garante que o Google devolva um refresh token,
	// para o acesso continuar funcionando depois da primeira hora.
	upstream.searchParams.set("access_type", "offline");
	upstream.searchParams.set("prompt", "consent");
	upstream.searchParams.set("include_granted_scopes", "true");
	upstream.searchParams.set("state", state);
	if (hostedDomain) upstream.searchParams.set("hd", hostedDomain);
	return upstream.href;
}

export type GoogleTokens = {
	accessToken: string;
	refreshToken?: string;
	expiresAt: number;
	expiresIn: number;
	scope?: string;
};

async function postToken(params: Record<string, string>): Promise<GoogleTokens> {
	const resp = await fetch(GOOGLE_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(params).toString(),
	});
	const text = await resp.text();
	if (!resp.ok) {
		throw new Error(`Google recusou o token (${resp.status}): ${text.slice(0, 500)}`);
	}
	const body = JSON.parse(text) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
	};
	if (!body.access_token) {
		throw new Error("Google não devolveu access_token.");
	}
	const expiresIn = Number(body.expires_in ?? 3600);
	return {
		accessToken: body.access_token,
		refreshToken: body.refresh_token,
		expiresIn,
		expiresAt: Date.now() + expiresIn * 1000,
		scope: body.scope,
	};
}

/** Troca o código recebido no /callback pelos tokens do Google. */
export function exchangeCodeForTokens(opts: {
	clientId: string;
	clientSecret: string;
	code: string;
	redirectUri: string;
}) {
	return postToken({
		client_id: opts.clientId,
		client_secret: opts.clientSecret,
		code: opts.code,
		grant_type: "authorization_code",
		redirect_uri: opts.redirectUri,
	});
}

/** Gera um access token novo a partir do refresh token. */
export function refreshGoogleToken(opts: {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}) {
	return postToken({
		client_id: opts.clientId,
		client_secret: opts.clientSecret,
		refresh_token: opts.refreshToken,
		grant_type: "refresh_token",
	});
}
