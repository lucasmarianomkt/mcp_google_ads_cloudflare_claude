/**
 * Cliente mínimo da API REST do Google Ads (somente leitura).
 */
import { refreshGoogleToken, type Props } from "./utils";

export class AdsApiError extends Error {}

/** Remove traços e espaços de um ID de conta ("123-456-7890" -> "1234567890"). */
export function cleanCustomerId(id: string | number | undefined | null): string {
	return String(id ?? "").replace(/\D/g, "");
}

// Cache do access token por pessoa, para não renovar a cada chamada.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Devolve um access token do Google válido, renovando se estiver vencido. */
export async function getGoogleAccessToken(props: Props, env: Env): Promise<string> {
	const margin = 2 * 60 * 1000;
	if (props.googleAccessToken && props.googleExpiresAt - margin > Date.now()) {
		return props.googleAccessToken;
	}
	const cacheKey = props.email || props.googleRefreshToken.slice(-16);
	const cached = tokenCache.get(cacheKey);
	if (cached && cached.expiresAt - margin > Date.now()) {
		return cached.token;
	}
	if (!props.googleRefreshToken) {
		throw new AdsApiError("Login expirado. Desconecte e conecte o MCP de novo no Claude.");
	}
	try {
		const fresh = await refreshGoogleToken({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: props.googleRefreshToken,
		});
		tokenCache.set(cacheKey, { token: fresh.accessToken, expiresAt: fresh.expiresAt });
		return fresh.accessToken;
	} catch (e: any) {
		throw new AdsApiError(
			`Não foi possível renovar o acesso ao Google (${e?.message ?? e}). Desconecte e conecte o MCP de novo no Claude.`,
		);
	}
}

export type AdsContext = {
	accessToken: string;
	env: Env;
	/** MCC usada como conta de acesso. Vazio = sem login-customer-id. */
	loginCustomerId?: string;
};

function apiBase(env: Env) {
	const version = (env.GOOGLE_ADS_API_VERSION || "v25").trim();
	return `https://googleads.googleapis.com/${version}`;
}

function headers(ctx: AdsContext): Record<string, string> {
	const h: Record<string, string> = {
		Authorization: `Bearer ${ctx.accessToken}`,
		"Content-Type": "application/json",
	};
	const login = cleanCustomerId(ctx.loginCustomerId);
	if (login) h["login-customer-id"] = login;
	if (ctx.env.GOOGLE_ADS_DEVELOPER_TOKEN) h["developer-token"] = ctx.env.GOOGLE_ADS_DEVELOPER_TOKEN;
	return h;
}

/** Transforma o erro da API em uma mensagem curta e acionável. */
function explainError(status: number, bodyText: string): string {
	let parts: string[] = [];
	let requestId = "";
	try {
		const body = JSON.parse(bodyText);
		const err = body?.error ?? body?.[0]?.error;
		if (err?.message) parts.push(err.message);
		for (const d of err?.details ?? []) {
			if (d?.requestId) requestId = d.requestId;
			for (const e of d?.errors ?? []) {
				const code = e?.errorCode ? Object.values(e.errorCode).join(", ") : "";
				parts.push(`${code ? code + ": " : ""}${e?.message ?? ""}`.trim());
			}
		}
	} catch {
		parts.push(bodyText.slice(0, 800));
	}
	parts = [...new Set(parts.filter(Boolean))];
	const text = parts.join(" | ");
	const hints: string[] = [];
	if (/CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION|ACTION_NOT_PERMITTED/i.test(text)) {
		hints.push(
			"O projeto do Google Cloud só tem acesso de teste. Peça o acesso Explorer na página da Google Ads API no Console do Google Cloud.",
		);
	}
	if (/USER_PERMISSION_DENIED|CUSTOMER_NOT_FOUND/i.test(text)) {
		hints.push(
			"A conta Google conectada não acessa essa conta de anúncios pela MCC. Confira o ID da conta ou use listar_contas.",
		);
	}
	if (status === 401 || /UNAUTHENTICATED|invalid authentication/i.test(text)) {
		hints.push("O login com o Google venceu. Desconecte e conecte o MCP de novo no Claude.");
	}
	return [
		`Erro da API do Google Ads (HTTP ${status}): ${text || "sem detalhes"}`,
		...hints,
		requestId ? `request-id: ${requestId}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

async function call(ctx: AdsContext, path: string, init: RequestInit): Promise<any> {
	const resp = await fetch(`${apiBase(ctx.env)}${path}`, {
		...init,
		headers: { ...headers(ctx), ...(init.headers as Record<string, string> | undefined) },
	});
	const text = await resp.text();
	if (!resp.ok) {
		throw new AdsApiError(explainError(resp.status, text));
	}
	return text ? JSON.parse(text) : {};
}

/**
 * Alteração em um serviço da API (campaigns, adGroups, adGroupAds, ads,
 * adGroupCriteria, campaignCriteria, campaignBudgets, sharedCriteria).
 * Com validateOnly=true o Google confere tudo e não grava nada.
 */
export async function mutate(
	ctx: AdsContext,
	customerId: string,
	service: string,
	operations: unknown[],
	validateOnly: boolean,
): Promise<string[]> {
	const cid = cleanCustomerId(customerId);
	if (!cid) throw new AdsApiError("ID da conta inválido.");
	if (operations.length === 0) throw new AdsApiError("Nenhuma alteração para fazer.");
	const body = await call(ctx, `/customers/${cid}/${service}:mutate`, {
		method: "POST",
		body: JSON.stringify({ operations, validateOnly, partialFailure: false }),
	});
	return (body.results ?? []).map((r: any) => r?.resourceName).filter(Boolean);
}

/** Várias alterações de tipos diferentes numa só chamada (tudo ou nada). */
export async function mutateMany(
	ctx: AdsContext,
	customerId: string,
	mutateOperations: unknown[],
	validateOnly: boolean,
): Promise<string[]> {
	const cid = cleanCustomerId(customerId);
	if (!cid) throw new AdsApiError("ID da conta inválido.");
	const body = await call(ctx, `/customers/${cid}/googleAds:mutate`, {
		method: "POST",
		body: JSON.stringify({ mutateOperations, validateOnly, partialFailure: false }),
	});
	return (body.mutateOperationResponses ?? [])
		.map((r: any) => Object.values(r ?? {})[0] as any)
		.map((r: any) => r?.resourceName)
		.filter(Boolean);
}

/** Sugere localizações (cidades, condados, estados) pelo nome. */
export async function suggestGeoTargets(
	ctx: AdsContext,
	names: string[],
	countryCode: string,
): Promise<any[]> {
	const body = await call({ ...ctx, loginCustomerId: undefined }, "/geoTargetConstants:suggest", {
		method: "POST",
		body: JSON.stringify({ locale: "en", countryCode, locationNames: { names } }),
	});
	return body.geoTargetConstantSuggestions ?? [];
}

/** Contas que a pessoa conectada acessa diretamente. */
export async function listAccessibleCustomers(ctx: AdsContext): Promise<string[]> {
	const body = await call({ ...ctx, loginCustomerId: undefined }, "/customers:listAccessibleCustomers", {
		method: "GET",
	});
	return (body.resourceNames ?? []).map((r: string) => r.replace("customers/", ""));
}

/** Executa uma consulta GAQL, paginando até `limit` linhas. */
export async function search(
	ctx: AdsContext,
	customerId: string,
	query: string,
	limit = 500,
): Promise<{ rows: any[]; truncated: boolean }> {
	const cid = cleanCustomerId(customerId);
	if (!cid) throw new AdsApiError("ID da conta inválido.");
	const rows: any[] = [];
	let pageToken: string | undefined;
	let truncated = false;
	for (let page = 0; page < 20; page++) {
		const body = await call(ctx, `/customers/${cid}/googleAds:search`, {
			method: "POST",
			body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
		});
		for (const r of body.results ?? []) {
			if (rows.length >= limit) {
				truncated = true;
				break;
			}
			rows.push(r);
		}
		pageToken = body.nextPageToken;
		if (truncated || !pageToken) break;
	}
	if (pageToken && !truncated) truncated = true;
	return { rows, truncated };
}

/** Busca metadados de campos GAQL (GoogleAdsFieldService). */
export async function searchFields(ctx: AdsContext, query: string): Promise<any[]> {
	const body = await call({ ...ctx, loginCustomerId: undefined }, "/googleAdsFields:search", {
		method: "POST",
		body: JSON.stringify({ query, pageSize: 1000 }),
	});
	return body.results ?? [];
}

/** Achata um resultado da API: {campaign:{name}} -> {"campaign.name": ...}. */
export function flatten(obj: any, prefix = "", out: Record<string, any> = {}): Record<string, any> {
	if (obj === null || obj === undefined) return out;
	if (Array.isArray(obj)) {
		out[prefix] = obj
			.map((v) => (typeof v === "object" && v !== null ? (v.text ?? JSON.stringify(v)) : v))
			.join(" | ");
		return out;
	}
	if (typeof obj !== "object") {
		out[prefix] = obj;
		return out;
	}
	for (const [k, v] of Object.entries(obj)) {
		if (k === "resourceName" && prefix) continue;
		flatten(v, prefix ? `${prefix}.${k}` : k, out);
	}
	return out;
}

/** Converte camelCase da resposta REST para snake_case do GAQL. */
export function toSnake(path: string): string {
	return path
		.split(".")
		.map((p) => p.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`))
		.join(".");
}
