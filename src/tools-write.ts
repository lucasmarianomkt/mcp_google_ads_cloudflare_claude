/**
 * Ferramentas de edição do Google Ads.
 *
 * Regras de segurança:
 * - Toda ferramenta roda primeiro em modo PRÉVIA (confirmar=false): o Google
 *   valida a alteração (validateOnly) e nada é gravado.
 * - Só com confirmar=true a alteração é aplicada.
 * - Campanhas, grupos e anúncios só são pausados, nunca excluídos (no Google Ads
 *   não dá para reativar o que foi excluído). Palavras-chave e negativas podem ser removidas.
 * - Campanhas novas nascem sempre pausadas; anúncios novos, pausados por padrão.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Col, adsContext, errorResult, table, text, withMccFallback } from "./common";
import {
	AdsApiError,
	type AdsContext,
	cleanCustomerId,
	flatten,
	mutate,
	mutateMany,
	search,
	suggestGeoTargets,
} from "./google-ads";

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const id = cleanCustomerId;

const MATCH = { EXATA: "EXACT", FRASE: "PHRASE", AMPLA: "BROAD" } as const;
const MATCH_PT: Record<string, string> = { EXACT: "exata", PHRASE: "frase", BROAD: "ampla" };
const correspondencia = z.enum(["EXATA", "FRASE", "AMPLA"]);

const LANGUAGES = { ingles: "1000", espanhol: "1003", portugues: "1014" } as const;

const confirmar = z
	.boolean()
	.optional()
	.describe(
		"false (padrão): só mostra a PRÉVIA validada pelo Google, sem alterar nada. " +
			"true: aplica a alteração. Só use true depois que o usuário aprovar a prévia nesta conversa.",
	);

const WRITE = { readOnlyHint: false, idempotentHint: false, openWorldHint: true } as const;

function toMicros(valor: number): string {
	// O Google exige múltiplos de 0,01 da moeda (10.000 micros).
	return String(Math.round(valor * 100) * 10_000);
}

function money(micros: unknown): string {
	return (Number(micros ?? 0) / 1_000_000).toLocaleString("pt-BR", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
}

function len(s: string): number {
	return [...s].length;
}

function checkTexts(label: string, items: string[], max: number) {
	const bad = items.filter((t) => len(t.trim()) === 0 || len(t.trim()) > max);
	if (bad.length) {
		throw new AdsApiError(
			`${label} acima de ${max} caracteres (ou vazios): ${bad.map((t) => `"${t}" (${len(t.trim())})`).join(", ")}`,
		);
	}
	const seen = new Set<string>();
	const dup = items.filter((t) => {
		const k = t.trim().toLowerCase();
		if (seen.has(k)) return true;
		seen.add(k);
		return false;
	});
	if (dup.length) throw new AdsApiError(`${label} repetidos: ${dup.join(", ")}`);
}

function checkUrl(url: string) {
	if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(url.trim())) {
		throw new AdsApiError(`URL final inválida: ${url}`);
	}
}

function inList(ids: string[]): string {
	return ids.map((i) => id(i)).filter(Boolean).join(", ");
}

const PREVIEW_FOOTER =
	"\n\n✅ Validado pelo Google Ads, mas NADA foi alterado ainda.\n" +
	"Para aplicar, mostre esta prévia ao usuário, peça a confirmação e chame de novo com confirmar=true.";

/**
 * Roda a alteração em modo prévia (validateOnly) ou aplica de verdade.
 * Usa a MCC e, se a conta não estiver nela, tenta direto.
 */
async function execute(
	ctx: AdsContext,
	confirmar: boolean | undefined,
	resumo: string,
	run: (c: AdsContext, validateOnly: boolean) => Promise<string[]>,
) {
	if (!confirmar) {
		await withMccFallback(ctx, (c) => run(c, true));
		return text(`PRÉVIA\n\n${resumo}${PREVIEW_FOOTER}`);
	}
	const results = await withMccFallback(ctx, (c) => run(c, false));
	return text(`✅ APLICADO\n\n${resumo}\n\n${results.length} item(ns) gravado(s) no Google Ads.`);
}

async function query(ctx: AdsContext, contaId: string, gaql: string, limit = 500) {
	const { rows } = await withMccFallback(ctx, (c) => search(c, contaId, gaql, limit));
	return rows.map((r) => flatten(r));
}

// ---------------------------------------------------------------------------
// Registro das ferramentas
// ---------------------------------------------------------------------------

export function registerWriteTools(server: McpServer) {
	// ------------------------------------------------------------ status
	server.registerTool(
		"alterar_status",
		{
			title: "Pausar ou ativar",
			description:
				"Pausa ou ativa campanhas, grupos de anúncios, anúncios ou palavras-chave. Nunca exclui nada. " +
				"Para anúncio e palavra-chave, informe também o grupo_id de cada item (aparece no relatório desempenho). " +
				"Sempre rode primeiro sem confirmar para gerar a prévia.",
			inputSchema: z.object({
				conta_id: z.string().describe("ID da conta de anúncios."),
				tipo: z.enum(["campanha", "grupo_anuncios", "anuncio", "palavra_chave"]),
				itens: z
					.array(
						z.object({
							id: z.string().describe("ID do item (campanha, grupo, anúncio ou palavra-chave)."),
							grupo_id: z
								.string()
								.optional()
								.describe("ID do grupo de anúncios. Necessário para anúncio e palavra-chave."),
						}),
					)
					.min(1)
					.max(50),
				novo_status: z.enum(["ATIVAR", "PAUSAR"]),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ conta_id, tipo, itens, novo_status, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const status = novo_status === "ATIVAR" ? "ENABLED" : "PAUSED";
				const ids = inList(itens.map((i) => i.id));
				if (!ids) throw new AdsApiError("Nenhum ID válido.");

				type Found = { name: string; status: string; resource: string; extra: string };
				const found: Found[] = [];
				const missing: string[] = [];

				if (tipo === "campanha") {
					const rows = await query(
						ctx,
						cid,
						`SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.id IN (${ids})`,
					);
					for (const it of itens) {
						const r = rows.find((x) => String(x["campaign.id"]) === id(it.id));
						if (!r) missing.push(it.id);
						else
							found.push({
								name: String(r["campaign.name"]),
								status: String(r["campaign.status"]),
								resource: `customers/${cid}/campaigns/${id(it.id)}`,
								extra: "",
							});
					}
				} else if (tipo === "grupo_anuncios") {
					const rows = await query(
						ctx,
						cid,
						`SELECT campaign.name, ad_group.id, ad_group.name, ad_group.status FROM ad_group WHERE ad_group.id IN (${ids})`,
					);
					for (const it of itens) {
						const r = rows.find((x) => String(x["adGroup.id"]) === id(it.id));
						if (!r) missing.push(it.id);
						else
							found.push({
								name: String(r["adGroup.name"]),
								status: String(r["adGroup.status"]),
								resource: `customers/${cid}/adGroups/${id(it.id)}`,
								extra: String(r["campaign.name"]),
							});
					}
				} else if (tipo === "anuncio") {
					const rows = await query(
						ctx,
						cid,
						"SELECT campaign.name, ad_group.id, ad_group.name, ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.status " +
							`FROM ad_group_ad WHERE ad_group_ad.ad.id IN (${ids})`,
					);
					for (const it of itens) {
						const matches = rows.filter(
							(x) =>
								String(x["adGroupAd.ad.id"]) === id(it.id) &&
								(!it.grupo_id || String(x["adGroup.id"]) === id(it.grupo_id)),
						);
						if (matches.length === 0) missing.push(it.id);
						else if (matches.length > 1)
							throw new AdsApiError(`O anúncio ${it.id} aparece em mais de um grupo. Informe o grupo_id.`);
						else {
							const r = matches[0];
							found.push({
								name: `Anúncio ${it.id} (${r["adGroupAd.ad.type"]})`,
								status: String(r["adGroupAd.status"]),
								resource: `customers/${cid}/adGroupAds/${r["adGroup.id"]}~${id(it.id)}`,
								extra: `${r["campaign.name"]} › ${r["adGroup.name"]}`,
							});
						}
					}
				} else {
					const rows = await query(
						ctx,
						cid,
						"SELECT campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, " +
							"ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status " +
							`FROM ad_group_criterion WHERE ad_group_criterion.criterion_id IN (${ids}) ` +
							"AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE",
					);
					for (const it of itens) {
						const matches = rows.filter(
							(x) =>
								String(x["adGroupCriterion.criterionId"]) === id(it.id) &&
								(!it.grupo_id || String(x["adGroup.id"]) === id(it.grupo_id)),
						);
						if (matches.length === 0) missing.push(it.id);
						else if (matches.length > 1)
							throw new AdsApiError(
								`A palavra-chave ${it.id} existe em ${matches.length} grupos. Informe o grupo_id de cada uma.`,
							);
						else {
							const r = matches[0];
							found.push({
								name: `"${r["adGroupCriterion.keyword.text"]}" (${MATCH_PT[String(r["adGroupCriterion.keyword.matchType"])] ?? r["adGroupCriterion.keyword.matchType"]})`,
								status: String(r["adGroupCriterion.status"]),
								resource: `customers/${cid}/adGroupCriteria/${r["adGroup.id"]}~${id(it.id)}`,
								extra: `${r["campaign.name"]} › ${r["adGroup.name"]}`,
							});
						}
					}
				}

				if (missing.length) throw new AdsApiError(`Não encontrei na conta ${cid}: ${missing.join(", ")}`);
				const removed = found.filter((f) => f.status === "REMOVED");
				if (removed.length)
					throw new AdsApiError(`Itens excluídos não podem ser reativados: ${removed.map((f) => f.name).join(", ")}`);

				const service = {
					campanha: "campaigns",
					grupo_anuncios: "adGroups",
					anuncio: "adGroupAds",
					palavra_chave: "adGroupCriteria",
				}[tipo];
				const changing = found.filter((f) => f.status !== status);
				const unchanged = found.filter((f) => f.status === status);
				if (changing.length === 0) {
					return text(`Nada a fazer: todos já estão ${status === "ENABLED" ? "ativos" : "pausados"}.`);
				}
				const cols: Col[] = [
					{ label: "Item", path: "name", type: "text" },
					{ label: "Onde", path: "extra", type: "text" },
					{ label: "Status atual", path: "status", type: "text" },
					{ label: "Novo status", path: "novo", type: "text" },
				];
				const resumo =
					`Conta ${cid} · ${novo_status === "ATIVAR" ? "ativar" : "pausar"} ${changing.length} ` +
					`${{ campanha: "campanha(s)", grupo_anuncios: "grupo(s) de anúncios", anuncio: "anúncio(s)", palavra_chave: "palavra(s)-chave" }[tipo]}:\n\n` +
					table(
						cols,
						changing.map((f) => ({ ...f, novo: status })),
					) +
					(unchanged.length ? `\n\nJá estavam assim (ignorados): ${unchanged.map((f) => f.name).join(", ")}` : "");
				const ops = changing.map((f) => ({ update: { resourceName: f.resource, status }, updateMask: "status" }));
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, service, ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ orçamento
	server.registerTool(
		"alterar_orcamento",
		{
			title: "Alterar orçamento diário",
			description:
				"Altera o orçamento diário de uma campanha (valor na moeda da conta, ex.: 35 = 35,00). " +
				"Avisa se o orçamento for compartilhado com outras campanhas. Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				campanha_id: z.string(),
				novo_valor_diario: z.number().positive().describe("Novo orçamento por dia, na moeda da conta."),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ conta_id, campanha_id, novo_valor_diario, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const rows = await query(
					ctx,
					cid,
					"SELECT campaign.id, campaign.name, campaign.campaign_budget, campaign_budget.amount_micros, " +
						"campaign_budget.explicitly_shared, campaign_budget.reference_count, customer.currency_code " +
						`FROM campaign WHERE campaign.id = ${id(campanha_id)}`,
				);
				const r = rows[0];
				if (!r) throw new AdsApiError(`Campanha ${campanha_id} não encontrada na conta ${cid}.`);
				const budget = String(r["campaign.campaignBudget"]);
				const atual = Number(r["campaignBudget.amountMicros"] ?? 0);
				const novo = Number(toMicros(novo_valor_diario));
				const moeda = String(r["customer.currencyCode"] ?? "");
				if (novo === atual) return text("Nada a fazer: o orçamento já é esse valor.");
				const avisos: string[] = [];
				const refs = Number(r["campaignBudget.referenceCount"] ?? 1);
				if (r["campaignBudget.explicitlyShared"] || refs > 1) {
					avisos.push(`⚠️ Orçamento compartilhado: a mudança vale para ${refs} campanha(s).`);
				}
				if (atual > 0 && (novo > atual * 2 || novo < atual / 2)) {
					avisos.push(`⚠️ Mudança grande: ${((novo / atual - 1) * 100).toFixed(0)}% em relação ao valor atual.`);
				}
				const resumo =
					`Conta ${cid} · campanha "${r["campaign.name"]}"\n` +
					`Orçamento diário: ${moeda} ${money(atual)} → ${moeda} ${money(novo)}` +
					(avisos.length ? `\n${avisos.join("\n")}` : "");
				const ops = [{ update: { resourceName: budget, amountMicros: String(novo) }, updateMask: "amountMicros" }];
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, "campaignBudgets", ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ negativas
	server.registerTool(
		"adicionar_negativas",
		{
			title: "Adicionar palavras-chave negativas",
			description:
				"Adiciona palavras-chave negativas numa campanha, num grupo de anúncios ou numa lista compartilhada de negativas. " +
				"Ignora as que já existem. Bom para bloquear termos de pesquisa irrelevantes. Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				nivel: z.enum(["campanha", "grupo_anuncios", "lista_compartilhada"]),
				alvo_id: z.string().describe("ID da campanha, do grupo ou da lista compartilhada."),
				termos: z
					.array(z.object({ texto: z.string(), correspondencia }))
					.min(1)
					.max(200),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: false },
		},
		async ({ conta_id, nivel, alvo_id, termos, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const alvo = id(alvo_id);
				let nome = "";
				let existing: Record<string, unknown>[] = [];
				if (nivel === "campanha") {
					const r = await query(ctx, cid, `SELECT campaign.name FROM campaign WHERE campaign.id = ${alvo}`);
					if (!r[0]) throw new AdsApiError(`Campanha ${alvo_id} não encontrada.`);
					nome = `campanha "${r[0]["campaign.name"]}"`;
					existing = await query(
						ctx,
						cid,
						"SELECT campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion " +
							`WHERE campaign.id = ${alvo} AND campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`,
						10000,
					);
				} else if (nivel === "grupo_anuncios") {
					const r = await query(
						ctx,
						cid,
						`SELECT campaign.name, ad_group.name FROM ad_group WHERE ad_group.id = ${alvo}`,
					);
					if (!r[0]) throw new AdsApiError(`Grupo ${alvo_id} não encontrado.`);
					nome = `grupo "${r[0]["campaign.name"]} › ${r[0]["adGroup.name"]}"`;
					existing = await query(
						ctx,
						cid,
						"SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion " +
							`WHERE ad_group.id = ${alvo} AND ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD'`,
						10000,
					);
				} else {
					const r = await query(
						ctx,
						cid,
						`SELECT shared_set.name, shared_set.type FROM shared_set WHERE shared_set.id = ${alvo}`,
					);
					if (!r[0]) throw new AdsApiError(`Lista compartilhada ${alvo_id} não encontrada.`);
					if (r[0]["sharedSet.type"] !== "NEGATIVE_KEYWORDS")
						throw new AdsApiError(`A lista ${alvo_id} não é uma lista de palavras negativas.`);
					nome = `lista "${r[0]["sharedSet.name"]}"`;
					existing = await query(
						ctx,
						cid,
						"SELECT shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion " +
							`WHERE shared_set.id = ${alvo}`,
						10000,
					);
				}
				const key = (t: unknown, m: unknown) => `${String(t ?? "").trim().toLowerCase()}|${m}`;
				const have = new Set(
					existing.map((e) => {
						const t = Object.entries(e).find(([k]) => k.endsWith("keyword.text"))?.[1];
						const m = Object.entries(e).find(([k]) => k.endsWith("keyword.matchType"))?.[1];
						return key(t, m);
					}),
				);
				const novos: { text: string; matchType: string }[] = [];
				const repetidos: string[] = [];
				const seen = new Set<string>();
				for (const t of termos) {
					const text = t.texto.trim();
					const matchType = MATCH[t.correspondencia];
					const k = key(text, matchType);
					if (!text) continue;
					if (have.has(k) || seen.has(k)) repetidos.push(`${text} (${t.correspondencia.toLowerCase()})`);
					else {
						seen.add(k);
						novos.push({ text, matchType });
					}
				}
				if (novos.length === 0) return text(`Nada a fazer: todas já existem em ${nome}.`);
				const ops = novos.map((kw) => {
					if (nivel === "campanha")
						return { create: { campaign: `customers/${cid}/campaigns/${alvo}`, negative: true, keyword: kw } };
					if (nivel === "grupo_anuncios")
						return { create: { adGroup: `customers/${cid}/adGroups/${alvo}`, negative: true, keyword: kw } };
					return { create: { sharedSet: `customers/${cid}/sharedSets/${alvo}`, keyword: kw } };
				});
				const service =
					nivel === "campanha" ? "campaignCriteria" : nivel === "grupo_anuncios" ? "adGroupCriteria" : "sharedCriteria";
				const resumo =
					`Conta ${cid} · ${novos.length} negativa(s) em ${nome}:\n` +
					novos.map((n) => `• ${n.text} (${MATCH_PT[n.matchType]})`).join("\n") +
					(repetidos.length ? `\n\nJá existiam ou repetidas (ignoradas): ${repetidos.join(", ")}` : "");
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, service, ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ remover negativas
	server.registerTool(
		"remover_negativas",
		{
			title: "Remover palavras-chave negativas",
			description:
				"Remove palavras-chave negativas de uma campanha, de um grupo de anúncios ou de uma lista compartilhada, " +
				"pelo texto e tipo de correspondência. Mostra as que não foram encontradas. Dá para recolocar depois com adicionar_negativas. " +
				"Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				nivel: z.enum(["campanha", "grupo_anuncios", "lista_compartilhada"]),
				alvo_id: z.string().describe("ID da campanha, do grupo ou da lista compartilhada."),
				termos: z
					.array(z.object({ texto: z.string(), correspondencia }))
					.min(1)
					.max(500),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ conta_id, nivel, alvo_id, termos, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const alvo = id(alvo_id);
				let nome = "";
				let rows: Record<string, unknown>[] = [];
				let prefix = "";
				let service = "";
				if (nivel === "campanha") {
					const r = await query(ctx, cid, `SELECT campaign.name FROM campaign WHERE campaign.id = ${alvo}`);
					if (!r[0]) throw new AdsApiError(`Campanha ${alvo_id} não encontrada.`);
					nome = `campanha "${r[0]["campaign.name"]}"`;
					rows = await query(
						ctx,
						cid,
						"SELECT campaign_criterion.criterion_id, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type " +
							`FROM campaign_criterion WHERE campaign.id = ${alvo} AND campaign_criterion.negative = TRUE ` +
							"AND campaign_criterion.type = 'KEYWORD'",
						10000,
					);
					prefix = `customers/${cid}/campaignCriteria/${alvo}~`;
					service = "campaignCriteria";
				} else if (nivel === "grupo_anuncios") {
					const r = await query(
						ctx,
						cid,
						`SELECT campaign.name, ad_group.name FROM ad_group WHERE ad_group.id = ${alvo}`,
					);
					if (!r[0]) throw new AdsApiError(`Grupo ${alvo_id} não encontrado.`);
					nome = `grupo "${r[0]["campaign.name"]} › ${r[0]["adGroup.name"]}"`;
					rows = await query(
						ctx,
						cid,
						"SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type " +
							`FROM ad_group_criterion WHERE ad_group.id = ${alvo} AND ad_group_criterion.negative = TRUE ` +
							"AND ad_group_criterion.type = 'KEYWORD'",
						10000,
					);
					prefix = `customers/${cid}/adGroupCriteria/${alvo}~`;
					service = "adGroupCriteria";
				} else {
					const r = await query(
						ctx,
						cid,
						`SELECT shared_set.name, shared_set.type FROM shared_set WHERE shared_set.id = ${alvo}`,
					);
					if (!r[0]) throw new AdsApiError(`Lista compartilhada ${alvo_id} não encontrada.`);
					nome = `lista "${r[0]["sharedSet.name"]}"`;
					rows = await query(
						ctx,
						cid,
						"SELECT shared_criterion.criterion_id, shared_criterion.keyword.text, shared_criterion.keyword.match_type " +
							`FROM shared_criterion WHERE shared_set.id = ${alvo}`,
						10000,
					);
					prefix = `customers/${cid}/sharedCriteria/${alvo}~`;
					service = "sharedCriteria";
				}
				const pick = (e: Record<string, unknown>, suffix: string) =>
					Object.entries(e).find(([k]) => k.endsWith(suffix))?.[1];
				const byKey = new Map<string, { crit: string; text: string; match: string }>();
				for (const e of rows) {
					const t = String(pick(e, "keyword.text") ?? "");
					const m = String(pick(e, "keyword.matchType") ?? "");
					byKey.set(`${t.trim().toLowerCase()}|${m}`, { crit: String(pick(e, "criterionId") ?? ""), text: t, match: m });
				}
				const remover: { crit: string; text: string; match: string }[] = [];
				const naoAchou: string[] = [];
				const seen = new Set<string>();
				for (const t of termos) {
					const k = `${t.texto.trim().toLowerCase()}|${MATCH[t.correspondencia]}`;
					if (seen.has(k)) continue;
					seen.add(k);
					const hit = byKey.get(k);
					if (hit?.crit) remover.push(hit);
					else naoAchou.push(`${t.texto.trim()} (${t.correspondencia.toLowerCase()})`);
				}
				if (remover.length === 0) {
					return text(`Nada a fazer: nenhuma dessas negativas existe em ${nome}.`);
				}
				const resumo =
					`Conta ${cid} · remover ${remover.length} negativa(s) de ${nome}:\n` +
					remover.map((r) => `• ${r.text} (${MATCH_PT[r.match] ?? r.match})`).join("\n") +
					(naoAchou.length ? `\n\nNão encontradas (ignoradas): ${naoAchou.join(", ")}` : "");
				const ops = remover.map((r) => ({ remove: `${prefix}${r.crit}` }));
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, service, ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ remover palavras-chave
	server.registerTool(
		"remover_palavras_chave",
		{
			title: "Remover palavras-chave",
			description:
				"Remove palavras-chave (positivas) de grupos de anúncios. Use o ID da palavra e o ID do grupo que aparecem no " +
				"relatório desempenho (nível palavra_chave). Se a ideia for só parar de veicular, prefira alterar_status com PAUSAR. " +
				"Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				itens: z
					.array(z.object({ id: z.string().describe("ID da palavra-chave."), grupo_id: z.string() }))
					.min(1)
					.max(200),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: true },
		},
		async ({ conta_id, itens, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const ids = inList(itens.map((i) => i.id));
				const grupos = inList(itens.map((i) => i.grupo_id));
				if (!ids || !grupos) throw new AdsApiError("Informe IDs válidos de palavra e de grupo.");
				const rows = await query(
					ctx,
					cid,
					"SELECT campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, " +
						"ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status " +
						`FROM ad_group_criterion WHERE ad_group_criterion.criterion_id IN (${ids}) AND ad_group.id IN (${grupos}) ` +
						"AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE " +
						"AND ad_group_criterion.status != 'REMOVED'",
					1000,
				);
				const found: Record<string, unknown>[] = [];
				const missing: string[] = [];
				for (const it of itens) {
					const r = rows.find(
						(x) =>
							String(x["adGroupCriterion.criterionId"]) === id(it.id) &&
							String(x["adGroup.id"]) === id(it.grupo_id),
					);
					if (r) found.push(r);
					else missing.push(`${it.id} (grupo ${it.grupo_id})`);
				}
				if (missing.length) throw new AdsApiError(`Não encontrei (ou já removidas): ${missing.join(", ")}`);
				const cols: Col[] = [
					{ label: "Palavra-chave", path: "adGroupCriterion.keyword.text", type: "text" },
					{ label: "Correspondência", path: "adGroupCriterion.keyword.matchType", type: "text" },
					{ label: "Status", path: "adGroupCriterion.status", type: "text" },
					{ label: "Campanha", path: "campaign.name", type: "text" },
					{ label: "Grupo", path: "adGroup.name", type: "text" },
				];
				const resumo = `Conta ${cid} · remover ${found.length} palavra(s)-chave:\n\n${table(cols, found)}`;
				const ops = found.map((r) => ({
					remove: `customers/${cid}/adGroupCriteria/${r["adGroup.id"]}~${r["adGroupCriterion.criterionId"]}`,
				}));
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, "adGroupCriteria", ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ palavras-chave
	server.registerTool(
		"adicionar_palavras_chave",
		{
			title: "Adicionar palavras-chave",
			description:
				"Adiciona palavras-chave num grupo de anúncios existente, com o tipo de correspondência. Ignora as que já existem no grupo. " +
				"Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				grupo_id: z.string(),
				palavras: z
					.array(
						z.object({
							texto: z.string(),
							correspondencia,
							cpc_max: z.number().positive().optional().describe("Lance máximo por clique (só vale com CPC manual)."),
						}),
					)
					.min(1)
					.max(100),
				pausadas: z.boolean().optional().describe("Cria as palavras pausadas. Padrão: false (ativas)."),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: false },
		},
		async ({ conta_id, grupo_id, palavras, pausadas, confirmar }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const gid = id(grupo_id);
				const g = await query(
					ctx,
					cid,
					`SELECT campaign.name, campaign.advertising_channel_type, ad_group.name FROM ad_group WHERE ad_group.id = ${gid}`,
				);
				if (!g[0]) throw new AdsApiError(`Grupo ${grupo_id} não encontrado.`);
				const existing = await query(
					ctx,
					cid,
					"SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion " +
						`WHERE ad_group.id = ${gid} AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE ` +
						"AND ad_group_criterion.status != 'REMOVED'",
					10000,
				);
				const key = (t: unknown, m: unknown) => `${String(t ?? "").trim().toLowerCase()}|${m}`;
				const have = new Set(
					existing.map((e) => key(e["adGroupCriterion.keyword.text"], e["adGroupCriterion.keyword.matchType"])),
				);
				const status = pausadas ? "PAUSED" : "ENABLED";
				const novos: any[] = [];
				const repetidos: string[] = [];
				const seen = new Set<string>();
				for (const p of palavras) {
					const t = p.texto.trim();
					const m = MATCH[p.correspondencia];
					const k = key(t, m);
					if (!t) continue;
					if (have.has(k) || seen.has(k)) {
						repetidos.push(`${t} (${p.correspondencia.toLowerCase()})`);
						continue;
					}
					seen.add(k);
					novos.push({
						create: {
							adGroup: `customers/${cid}/adGroups/${gid}`,
							status,
							keyword: { text: t, matchType: m },
							...(p.cpc_max ? { cpcBidMicros: toMicros(p.cpc_max) } : {}),
						},
					});
				}
				if (novos.length === 0) return text("Nada a fazer: todas já existem no grupo.");
				const resumo =
					`Conta ${cid} · grupo "${g[0]["campaign.name"]} › ${g[0]["adGroup.name"]}"\n` +
					`${novos.length} palavra(s)-chave ${pausadas ? "PAUSADAS" : "ATIVAS"}:\n` +
					novos
						.map(
							(o) =>
								`• ${o.create.keyword.text} (${MATCH_PT[o.create.keyword.matchType]})` +
								(o.create.cpcBidMicros ? ` · CPC máx. ${money(o.create.cpcBidMicros)}` : ""),
						)
						.join("\n") +
					(repetidos.length ? `\n\nJá existiam ou repetidas (ignoradas): ${repetidos.join(", ")}` : "");
				return await execute(ctx, confirmar, resumo, (c, v) => mutate(c, cid, "adGroupCriteria", novos, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ anúncios
	const anuncioSchema = {
		titulos: z.array(z.string()).min(3).max(15).describe("3 a 15 títulos, até 30 caracteres cada."),
		descricoes: z.array(z.string()).min(2).max(4).describe("2 a 4 descrições, até 90 caracteres cada."),
		url_final: z.string().describe("Página de destino, ex.: https://site.com/pagina"),
		caminho1: z.string().optional().describe("Caminho exibido 1 (até 15 caracteres)."),
		caminho2: z.string().optional().describe("Caminho exibido 2 (até 15 caracteres)."),
	};

	function buildRsa(a: {
		titulos: string[];
		descricoes: string[];
		url_final: string;
		caminho1?: string;
		caminho2?: string;
	}) {
		checkTexts("Títulos", a.titulos, 30);
		checkTexts("Descrições", a.descricoes, 90);
		checkUrl(a.url_final);
		for (const p of [a.caminho1, a.caminho2]) {
			if (p && len(p.trim()) > 15) throw new AdsApiError(`Caminho acima de 15 caracteres: "${p}"`);
		}
		return {
			finalUrls: [a.url_final.trim()],
			responsiveSearchAd: {
				headlines: a.titulos.map((t) => ({ text: t.trim() })),
				descriptions: a.descricoes.map((t) => ({ text: t.trim() })),
				...(a.caminho1 ? { path1: a.caminho1.trim() } : {}),
				...(a.caminho2 ? { path2: a.caminho2.trim() } : {}),
			},
		};
	}

	function describeRsa(ad: ReturnType<typeof buildRsa>) {
		const r = ad.responsiveSearchAd;
		return (
			`Títulos (${r.headlines.length}):\n${r.headlines.map((h) => `• ${h.text} (${len(h.text)})`).join("\n")}\n` +
			`Descrições (${r.descriptions.length}):\n${r.descriptions.map((d) => `• ${d.text} (${len(d.text)})`).join("\n")}\n` +
			`URL final: ${ad.finalUrls[0]}` +
			(r.path1 || r.path2 ? `\nCaminho: /${[r.path1, r.path2].filter(Boolean).join("/")}` : "")
		);
	}

	server.registerTool(
		"criar_anuncio",
		{
			title: "Criar anúncio responsivo de pesquisa",
			description:
				"Cria um anúncio responsivo de pesquisa num grupo existente. Nasce PAUSADO, a menos que ativo=true. " +
				"Confere os limites de caracteres antes de enviar. Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				grupo_id: z.string(),
				...anuncioSchema,
				ativo: z.boolean().optional().describe("Cria já ativo. Padrão: false (pausado)."),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: false },
		},
		async (args) => {
			try {
				const ctx = await adsContext();
				const cid = id(args.conta_id);
				const gid = id(args.grupo_id);
				const ad = buildRsa(args);
				const g = await query(ctx, cid, `SELECT campaign.name, ad_group.name FROM ad_group WHERE ad_group.id = ${gid}`);
				if (!g[0]) throw new AdsApiError(`Grupo ${args.grupo_id} não encontrado.`);
				const status = args.ativo ? "ENABLED" : "PAUSED";
				const resumo =
					`Conta ${cid} · novo anúncio ${args.ativo ? "ATIVO" : "PAUSADO"} em "${g[0]["campaign.name"]} › ${g[0]["adGroup.name"]}"\n\n` +
					describeRsa(ad);
				const ops = [{ create: { adGroup: `customers/${cid}/adGroups/${gid}`, status, ad } }];
				return await execute(ctx, args.confirmar, resumo, (c, v) => mutate(c, cid, "adGroupAds", ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	server.registerTool(
		"editar_anuncio",
		{
			title: "Editar anúncio responsivo de pesquisa",
			description:
				"Edita títulos, descrições, URL final ou caminhos de um anúncio responsivo de pesquisa existente. " +
				"Os campos enviados substituem os atuais por inteiro (ex.: a lista de títulos toda). Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				anuncio_id: z.string(),
				titulos: anuncioSchema.titulos.optional(),
				descricoes: anuncioSchema.descricoes.optional(),
				url_final: z.string().optional(),
				caminho1: z.string().optional(),
				caminho2: z.string().optional(),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: true },
		},
		async (args) => {
			try {
				const ctx = await adsContext();
				const cid = id(args.conta_id);
				const aid = id(args.anuncio_id);
				const { rows: raw } = await withMccFallback(ctx, (c) =>
					search(
						c,
						cid,
						"SELECT campaign.name, ad_group.name, ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, " +
							"ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions, " +
							"ad_group_ad.ad.responsive_search_ad.path1, ad_group_ad.ad.responsive_search_ad.path2 " +
							`FROM ad_group_ad WHERE ad_group_ad.ad.id = ${aid}`,
						5,
					),
				);
				const row = raw[0];
				if (!row) throw new AdsApiError(`Anúncio ${args.anuncio_id} não encontrado.`);
				const r = {
					"campaign.name": row.campaign?.name,
					"adGroup.name": row.adGroup?.name,
					"adGroupAd.ad.type": row.adGroupAd?.ad?.type,
					"adGroupAd.ad.finalUrls": (row.adGroupAd?.ad?.finalUrls ?? []).join(", "),
				};
				if (r["adGroupAd.ad.type"] !== "RESPONSIVE_SEARCH_AD")
					throw new AdsApiError(`O anúncio ${args.anuncio_id} não é responsivo de pesquisa (${r["adGroupAd.ad.type"]}).`);
				const rsa = row.adGroupAd?.ad?.responsiveSearchAd ?? {};
				const hadPins = [...(rsa.headlines ?? []), ...(rsa.descriptions ?? [])].some((x: any) => x?.pinnedField);

				const update: any = { resourceName: `customers/${cid}/ads/${aid}` };
				const mask: string[] = [];
				const linhas: string[] = [];
				if (args.titulos) {
					checkTexts("Títulos", args.titulos, 30);
					update.responsiveSearchAd = { ...(update.responsiveSearchAd ?? {}), headlines: args.titulos.map((t) => ({ text: t.trim() })) };
					mask.push("responsiveSearchAd.headlines");
					linhas.push(
						`Títulos (antes): ${(rsa.headlines ?? []).map((h: any) => h.text).join(" | ")}`,
						`Títulos (depois): ${args.titulos.map((t) => t.trim()).join(" | ")}`,
					);
				}
				if (args.descricoes) {
					checkTexts("Descrições", args.descricoes, 90);
					update.responsiveSearchAd = {
						...(update.responsiveSearchAd ?? {}),
						descriptions: args.descricoes.map((t) => ({ text: t.trim() })),
					};
					mask.push("responsiveSearchAd.descriptions");
					linhas.push(
						`Descrições (antes): ${(rsa.descriptions ?? []).map((d: any) => d.text).join(" | ")}`,
						`Descrições (depois): ${args.descricoes.map((t) => t.trim()).join(" | ")}`,
					);
				}
				for (const [campo, valor] of [
					["path1", args.caminho1],
					["path2", args.caminho2],
				] as const) {
					if (valor === undefined) continue;
					if (len(valor.trim()) > 15) throw new AdsApiError(`Caminho acima de 15 caracteres: "${valor}"`);
					update.responsiveSearchAd = { ...(update.responsiveSearchAd ?? {}), [campo]: valor.trim() };
					mask.push(`responsiveSearchAd.${campo}`);
					linhas.push(`Caminho ${campo === "path1" ? 1 : 2}: "${rsa[campo] ?? ""}" → "${valor.trim()}"`);
				}
				if (args.url_final) {
					checkUrl(args.url_final);
					update.finalUrls = [args.url_final.trim()];
					mask.push("finalUrls");
					linhas.push(`URL final: ${r["adGroupAd.ad.finalUrls"] ?? ""} → ${args.url_final.trim()}`);
				}
				if (mask.length === 0) throw new AdsApiError("Informe pelo menos um campo para editar.");
				const resumo =
					`Conta ${cid} · anúncio ${aid} em "${r["campaign.name"]} › ${r["adGroup.name"]}"\n\n` +
					linhas.join("\n") +
					(hadPins && (args.titulos || args.descricoes)
						? "\n\n⚠️ O anúncio atual tem títulos/descrições fixados em posição; a edição remove essas fixações."
						: "");
				const ops = [{ update, updateMask: mask.join(",") }];
				return await execute(ctx, args.confirmar, resumo, (c, v) => mutate(c, cid, "ads", ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ localização
	server.registerTool(
		"buscar_localizacao",
		{
			title: "Buscar localização para segmentação",
			description:
				"Encontra o ID de cidades, condados, regiões ou CEPs para usar em criar_campanha_pesquisa. Ex.: 'Ocala', 'Marion County', 'Florida'.",
			inputSchema: z.object({
				nomes: z.array(z.string()).min(1).max(20),
				pais: z.string().optional().describe("Código do país (2 letras). Padrão: US."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		},
		async ({ nomes, pais }) => {
			try {
				const ctx = await adsContext();
				const res = await suggestGeoTargets(ctx, nomes, (pais || "US").toUpperCase());
				const rows = res.map((s: any) => ({
					id: s.geoTargetConstant?.id,
					nome: s.geoTargetConstant?.canonicalName ?? s.geoTargetConstant?.name,
					tipo: s.geoTargetConstant?.targetType,
					status: s.geoTargetConstant?.status,
					busca: s.searchTerm,
					alcance: s.reach,
				}));
				if (rows.length === 0) return text("Nenhuma localização encontrada.");
				const cols: Col[] = [
					{ label: "ID", path: "id", type: "text" },
					{ label: "Nome completo", path: "nome", type: "text" },
					{ label: "Tipo", path: "tipo", type: "text" },
					{ label: "Status", path: "status", type: "text" },
					{ label: "Buscado", path: "busca", type: "text" },
					{ label: "Alcance", path: "alcance", type: "int" },
				];
				return text(table(cols, rows));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ campanha nova
	server.registerTool(
		"criar_campanha_pesquisa",
		{
			title: "Criar campanha de pesquisa completa",
			description:
				"Cria uma campanha de Pesquisa completa, SEMPRE PAUSADA: orçamento, estratégia de lance, localizações, idiomas, " +
				"negativas, grupos de anúncios, palavras-chave e anúncios. Só rede de pesquisa do Google, sem parceiros nem Display, " +
				"segmentando pessoas que estão na região. Use buscar_localizacao para os IDs. Sempre rode primeiro sem confirmar.",
			inputSchema: z.object({
				conta_id: z.string(),
				nome: z.string().describe("Nome da campanha, ex.: '[C5] QS | Search | Trade | Exact'."),
				orcamento_diario: z.number().positive(),
				estrategia: z
					.enum(["MAXIMIZAR_CLIQUES", "MAXIMIZAR_CONVERSOES", "CPC_MANUAL"])
					.optional()
					.describe("Padrão: MAXIMIZAR_CLIQUES."),
				cpc_maximo: z
					.number()
					.positive()
					.optional()
					.describe("Teto de CPC (Maximizar cliques) ou lance dos grupos (CPC manual, obrigatório nesse caso)."),
				localizacoes: z.array(z.string()).min(1).max(100).describe("IDs de localização (buscar_localizacao)."),
				idiomas: z.array(z.enum(["ingles", "espanhol", "portugues"])).optional().describe("Padrão: inglês."),
				negativas: z.array(z.object({ texto: z.string(), correspondencia })).max(500).optional(),
				grupos: z
					.array(
						z.object({
							nome: z.string(),
							palavras: z.array(z.object({ texto: z.string(), correspondencia })).min(1).max(100),
							anuncio: z.object(anuncioSchema).optional(),
						}),
					)
					.min(1)
					.max(20),
				confirmar,
			}),
			annotations: { ...WRITE, destructiveHint: false },
		},
		async (args) => {
			try {
				const ctx = await adsContext();
				const cid = id(args.conta_id);
				const estrategia = args.estrategia ?? "MAXIMIZAR_CLIQUES";
				if (estrategia === "CPC_MANUAL" && !args.cpc_maximo)
					throw new AdsApiError("Com CPC manual, informe cpc_maximo (lance dos grupos).");
				const geoIds = args.localizacoes.map((g) => id(g)).filter(Boolean);
				if (geoIds.length === 0) throw new AdsApiError("Nenhum ID de localização válido.");
				const idiomas = args.idiomas?.length ? args.idiomas : (["ingles"] as const);

				const geo = await query(
					ctx,
					cid,
					"SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.target_type " +
						`FROM geo_target_constant WHERE geo_target_constant.id IN (${geoIds.join(", ")})`,
				);
				const missingGeo = geoIds.filter((g) => !geo.some((x) => String(x["geoTargetConstant.id"]) === g));
				if (missingGeo.length) throw new AdsApiError(`IDs de localização não encontrados: ${missingGeo.join(", ")}`);

				const ads = args.grupos.map((g) => (g.anuncio ? buildRsa(g.anuncio) : undefined));
				const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
				const budgetRn = `customers/${cid}/campaignBudgets/-1`;
				const campRn = `customers/${cid}/campaigns/-2`;
				const ops: any[] = [];
				ops.push({
					campaignBudgetOperation: {
						create: {
							resourceName: budgetRn,
							name: `${args.nome.trim()} · budget ${stamp}`,
							amountMicros: toMicros(args.orcamento_diario),
							deliveryMethod: "STANDARD",
							explicitlyShared: false,
						},
					},
				});
				const bidding =
					estrategia === "MAXIMIZAR_CONVERSOES"
						? { maximizeConversions: {} }
						: estrategia === "CPC_MANUAL"
							? { manualCpc: {} }
							: { targetSpend: args.cpc_maximo ? { cpcBidCeilingMicros: toMicros(args.cpc_maximo) } : {} };
				ops.push({
					campaignOperation: {
						create: {
							resourceName: campRn,
							name: args.nome.trim(),
							status: "PAUSED",
							advertisingChannelType: "SEARCH",
							campaignBudget: budgetRn,
							networkSettings: {
								targetGoogleSearch: true,
								targetSearchNetwork: false,
								targetContentNetwork: false,
								targetPartnerSearchNetwork: false,
							},
							geoTargetTypeSetting: {
								positiveGeoTargetType: "PRESENCE",
								negativeGeoTargetType: "PRESENCE",
							},
							containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
							...bidding,
						},
					},
				});
				for (const g of geoIds) {
					ops.push({
						campaignCriterionOperation: {
							create: { campaign: campRn, location: { geoTargetConstant: `geoTargetConstants/${g}` } },
						},
					});
				}
				for (const l of idiomas) {
					ops.push({
						campaignCriterionOperation: {
							create: { campaign: campRn, language: { languageConstant: `languageConstants/${LANGUAGES[l]}` } },
						},
					});
				}
				for (const n of args.negativas ?? []) {
					if (!n.texto.trim()) continue;
					ops.push({
						campaignCriterionOperation: {
							create: {
								campaign: campRn,
								negative: true,
								keyword: { text: n.texto.trim(), matchType: MATCH[n.correspondencia] },
							},
						},
					});
				}
				args.grupos.forEach((g, i) => {
					const agRn = `customers/${cid}/adGroups/${-3 - i}`;
					ops.push({
						adGroupOperation: {
							create: {
								resourceName: agRn,
								campaign: campRn,
								name: g.nome.trim(),
								status: "ENABLED",
								type: "SEARCH_STANDARD",
								...(estrategia === "CPC_MANUAL" && args.cpc_maximo ? { cpcBidMicros: toMicros(args.cpc_maximo) } : {}),
							},
						},
					});
					for (const p of g.palavras) {
						if (!p.texto.trim()) continue;
						ops.push({
							adGroupCriterionOperation: {
								create: {
									adGroup: agRn,
									status: "ENABLED",
									keyword: { text: p.texto.trim(), matchType: MATCH[p.correspondencia] },
								},
							},
						});
					}
					const ad = ads[i];
					if (ad) {
						ops.push({ adGroupAdOperation: { create: { adGroup: agRn, status: "ENABLED", ad } } });
					}
				});

				const estrTxt = {
					MAXIMIZAR_CLIQUES: `Maximizar cliques${args.cpc_maximo ? ` (CPC máx. ${money(toMicros(args.cpc_maximo))})` : ""}`,
					MAXIMIZAR_CONVERSOES: "Maximizar conversões",
					CPC_MANUAL: `CPC manual (lance ${money(toMicros(args.cpc_maximo ?? 0))})`,
				}[estrategia];
				const resumo = [
					`Conta ${cid} · nova campanha de Pesquisa (nasce PAUSADA)`,
					`Nome: ${args.nome.trim()}`,
					`Orçamento diário: ${money(toMicros(args.orcamento_diario))} (moeda da conta)`,
					`Estratégia: ${estrTxt}`,
					"Rede: só Pesquisa Google (sem parceiros, sem Display) · pessoas presentes na região",
					`Localizações: ${geo.map((x) => x["geoTargetConstant.canonicalName"]).join("; ")}`,
					`Idiomas: ${idiomas.join(", ")}`,
					`Negativas da campanha: ${(args.negativas ?? []).length}`,
					"",
					...args.grupos.map(
						(g, i) =>
							`Grupo "${g.nome.trim()}": ${g.palavras.length} palavra(s) — ` +
							g.palavras.map((p) => `${p.texto.trim()} (${p.correspondencia.toLowerCase()})`).join(", ") +
							(ads[i] ? `\n  Anúncio:\n  ${describeRsa(ads[i]!).replace(/\n/g, "\n  ")}` : "\n  (sem anúncio)"),
					),
				].join("\n");
				return await execute(ctx, args.confirmar, resumo, (c, v) => mutateMany(c, cid, ops, v));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	// ------------------------------------------------------------ histórico
	server.registerTool(
		"historico_alteracoes",
		{
			title: "Histórico de alterações da conta",
			description:
				"Mostra as alterações feitas na conta nos últimos dias (quem, quando, o quê e por onde: interface, Editor, API/MCP).",
			inputSchema: z.object({
				conta_id: z.string(),
				dias: z.number().int().min(1).max(29).optional().describe("Padrão: 7."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		},
		async ({ conta_id, dias }) => {
			try {
				const ctx = await adsContext();
				const cid = id(conta_id);
				const fim = new Date();
				const ini = new Date(fim.getTime() - (dias ?? 7) * 86_400_000);
				const d = (x: Date) => x.toISOString().slice(0, 10);
				const rows = await query(
					ctx,
					cid,
					"SELECT change_event.change_date_time, change_event.user_email, change_event.client_type, " +
						"change_event.change_resource_type, change_event.resource_change_operation, change_event.changed_fields, " +
						"change_event.campaign, change_event.ad_group FROM change_event " +
						`WHERE change_event.change_date_time >= '${d(ini)}' AND change_event.change_date_time <= '${d(fim)} 23:59:59' ` +
						"ORDER BY change_event.change_date_time DESC LIMIT 200",
					200,
				);
				if (rows.length === 0) return text(`Nenhuma alteração nos últimos ${dias ?? 7} dias.`);
				for (const r of rows) {
					r["campanhaId"] = String(r["changeEvent.campaign"] ?? "").split("/").pop() ?? "";
					r["grupoId"] = String(r["changeEvent.adGroup"] ?? "").split("/").pop() ?? "";
				}
				const cols: Col[] = [
					{ label: "Quando", path: "changeEvent.changeDateTime", type: "text" },
					{ label: "Quem", path: "changeEvent.userEmail", type: "text" },
					{ label: "Por onde", path: "changeEvent.clientType", type: "text" },
					{ label: "O quê", path: "changeEvent.changeResourceType", type: "text" },
					{ label: "Operação", path: "changeEvent.resourceChangeOperation", type: "text" },
					{ label: "Campos", path: "changeEvent.changedFields", type: "text" },
					{ label: "Campanha", path: "campanhaId", type: "text" },
					{ label: "Grupo", path: "grupoId", type: "text" },
				];
				return text(`${rows.length} alteração(ões) nos últimos ${dias ?? 7} dias:\n\n${table(cols, rows)}`);
			} catch (e) {
				return errorResult(e);
			}
		},
	);
}
