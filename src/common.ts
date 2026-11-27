import { env } from "cloudflare:workers";
import { getMcpAuthContext } from "agents/mcp/server";
import { AdsApiError, type AdsContext, getGoogleAccessToken, search } from "./google-ads";
import type { Props } from "./utils";

// ---------------------------------------------------------------------------
// Formatação
// ---------------------------------------------------------------------------

export type ColType = "text" | "int" | "money" | "pct" | "dec";
export type Col = { label: string; path: string; type: ColType };

export function num(v: unknown): number {
	const n = Number(v ?? 0);
	return Number.isFinite(n) ? n : 0;
}

export function fmt(v: unknown, type: ColType): string {
	if (v === "") return "";
	switch (type) {
		case "int":
			return Math.round(num(v)).toLocaleString("pt-BR");
		case "money":
			return (num(v) / 1_000_000).toLocaleString("pt-BR", {
				minimumFractionDigits: 2,
				maximumFractionDigits: 2,
			});
		case "pct":
			return `${(num(v) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`;
		case "dec":
			return num(v).toLocaleString("pt-BR", { maximumFractionDigits: 2 });
		default: {
			const s = v === undefined || v === null ? "" : String(v);
			return s.replace(/\s+/g, " ").slice(0, 300).replace(/\|/g, "\\|");
		}
	}
}

export function table(cols: Col[], rows: Record<string, unknown>[]): string {
	const head = `| ${cols.map((c) => c.label).join(" | ")} |`;
	const sep = `| ${cols.map(() => "---").join(" | ")} |`;
	const body = rows.map((r) => `| ${cols.map((c) => fmt(r[c.path], c.type)).join(" | ")} |`);
	return [head, sep, ...body].join("\n");
}

export function text(t: string) {
	return { content: [{ type: "text" as const, text: t }] };
}

export function errorResult(e: unknown) {
	const msg = e instanceof Error ? e.message : String(e);
	return { content: [{ type: "text" as const, text: msg }], isError: true };
}

// ---------------------------------------------------------------------------
// Contexto de cada chamada (quem está logado + token do Google)
// ---------------------------------------------------------------------------

export async function adsContext(): Promise<AdsContext> {
	const props = getMcpAuthContext()?.props as Props | undefined;
	if (!props?.googleRefreshToken) {
		throw new AdsApiError("Sem login do Google. Desconecte e conecte o MCP de novo no Claude.");
	}
	const accessToken = await getGoogleAccessToken(props, env);
	return { accessToken, env, loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID };
}

/** Consulta pela MCC; se a conta não estiver nela, tenta direto. */
export async function searchWithFallback(ctx: AdsContext, customerId: string, query: string, limit: number) {
	try {
		return await search(ctx, customerId, query, limit);
	} catch (e) {
		if (
			ctx.loginCustomerId &&
			e instanceof AdsApiError &&
			/USER_PERMISSION_DENIED/.test(e.message)
		) {
			return await search({ ...ctx, loginCustomerId: undefined }, customerId, query, limit);
		}
		throw e;
	}
}

/**
 * Executa uma chamada pela MCC; se a conta não estiver nela, tenta direto.
 */
export async function withMccFallback<T>(ctx: AdsContext, fn: (c: AdsContext) => Promise<T>): Promise<T> {
	try {
		return await fn(ctx);
	} catch (e) {
		if (ctx.loginCustomerId && e instanceof AdsApiError && /USER_PERMISSION_DENIED/.test(e.message)) {
			return await fn({ ...ctx, loginCustomerId: undefined });
		}
		throw e;
	}
}
