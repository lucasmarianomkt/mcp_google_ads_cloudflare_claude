import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	type Col,
	type ColType,
	adsContext,
	errorResult,
	num,
	searchWithFallback,
	table,
	text,
} from "./common";
import {
	AdsApiError,
	cleanCustomerId,
	flatten,
	listAccessibleCustomers,
	search,
	searchFields,
	toSnake,
} from "./google-ads";
import { registerWriteTools } from "./tools-write";

// ---------------------------------------------------------------------------
// Relatório de desempenho
// ---------------------------------------------------------------------------

const PERIODOS = [
	"TODAY",
	"YESTERDAY",
	"LAST_7_DAYS",
	"LAST_14_DAYS",
	"LAST_30_DAYS",
	"THIS_WEEK_MON_TODAY",
	"LAST_WEEK_MON_SUN",
	"THIS_MONTH",
	"LAST_MONTH",
] as const;

const NIVEIS = [
	"conta",
	"campanha",
	"grupo_anuncios",
	"anuncio",
	"palavra_chave",
	"termo_pesquisa",
] as const;
type Nivel = (typeof NIVEIS)[number];

const METRIC_FIELDS = [
	"metrics.impressions",
	"metrics.clicks",
	"metrics.ctr",
	"metrics.average_cpc",
	"metrics.cost_micros",
	"metrics.conversions",
	"metrics.cost_per_conversion",
	"metrics.conversions_value",
];

const METRIC_COLS: Col[] = [
	{ label: "Impressões", path: "metrics.impressions", type: "int" },
	{ label: "Cliques", path: "metrics.clicks", type: "int" },
	{ label: "CTR", path: "metrics.ctr", type: "pct" },
	{ label: "CPC médio", path: "metrics.averageCpc", type: "money" },
	{ label: "Custo", path: "metrics.costMicros", type: "money" },
	{ label: "Conversões", path: "metrics.conversions", type: "dec" },
	{ label: "Custo/conv.", path: "metrics.costPerConversion", type: "money" },
	{ label: "Valor conv.", path: "metrics.conversionsValue", type: "dec" },
];

const LEVELS: Record<
	Nivel,
	{ from: string; fields: string[]; cols: Col[]; idFilter?: string; notRemoved?: string }
> = {
	conta: {
		from: "customer",
		fields: ["customer.id", "customer.descriptive_name", "customer.currency_code"],
		cols: [
			{ label: "Conta", path: "customer.descriptiveName", type: "text" },
			{ label: "Moeda", path: "customer.currencyCode", type: "text" },
		],
	},
	campanha: {
		from: "campaign",
		fields: [
			"campaign.id",
			"campaign.name",
			"campaign.status",
			"campaign.advertising_channel_type",
			"campaign_budget.amount_micros",
		],
		cols: [
			{ label: "Campanha", path: "campaign.name", type: "text" },
			{ label: "ID", path: "campaign.id", type: "text" },
			{ label: "Status", path: "campaign.status", type: "text" },
			{ label: "Tipo", path: "campaign.advertisingChannelType", type: "text" },
			{ label: "Orçamento/dia", path: "campaignBudget.amountMicros", type: "money" },
		],
		idFilter: "campaign.id",
		notRemoved: "campaign.status != 'REMOVED'",
	},
	grupo_anuncios: {
		from: "ad_group",
		fields: ["campaign.id", "campaign.name", "ad_group.id", "ad_group.name", "ad_group.status"],
		cols: [
			{ label: "Campanha", path: "campaign.name", type: "text" },
			{ label: "Grupo", path: "adGroup.name", type: "text" },
			{ label: "ID grupo", path: "adGroup.id", type: "text" },
			{ label: "Status", path: "adGroup.status", type: "text" },
		],
		idFilter: "campaign.id",
		notRemoved: "ad_group.status != 'REMOVED'",
	},
	anuncio: {
		from: "ad_group_ad",
		fields: [
			"campaign.id",
			"campaign.name",
			"ad_group.id",
			"ad_group.name",
			"ad_group_ad.ad.id",
			"ad_group_ad.ad.type",
			"ad_group_ad.status",
			"ad_group_ad.ad.final_urls",
			"ad_group_ad.ad.responsive_search_ad.headlines",
		],
		cols: [
			{ label: "Campanha", path: "campaign.name", type: "text" },
			{ label: "Grupo", path: "adGroup.name", type: "text" },
			{ label: "ID grupo", path: "adGroup.id", type: "text" },
			{ label: "ID anúncio", path: "adGroupAd.ad.id", type: "text" },
			{ label: "Tipo", path: "adGroupAd.ad.type", type: "text" },
			{ label: "Status", path: "adGroupAd.status", type: "text" },
			{ label: "Títulos", path: "adGroupAd.ad.responsiveSearchAd.headlines", type: "text" },
			{ label: "URL final", path: "adGroupAd.ad.finalUrls", type: "text" },
		],
		idFilter: "campaign.id",
		notRemoved: "ad_group_ad.status != 'REMOVED'",
	},
	palavra_chave: {
		from: "keyword_view",
		fields: [
			"campaign.id",
			"campaign.name",
			"ad_group.id",
			"ad_group.name",
			"ad_group_criterion.criterion_id",
			"ad_group_criterion.keyword.text",
			"ad_group_criterion.keyword.match_type",
			"ad_group_criterion.status",
			"ad_group_criterion.quality_info.quality_score",
		],
		cols: [
			{ label: "Campanha", path: "campaign.name", type: "text" },
			{ label: "Grupo", path: "adGroup.name", type: "text" },
			{ label: "Palavra-chave", path: "adGroupCriterion.keyword.text", type: "text" },
			{ label: "ID grupo", path: "adGroup.id", type: "text" },
			{ label: "ID palavra", path: "adGroupCriterion.criterionId", type: "text" },
			{ label: "Correspondência", path: "adGroupCriterion.keyword.matchType", type: "text" },
			{ label: "Status", path: "adGroupCriterion.status", type: "text" },
			{ label: "Índice qual.", path: "adGroupCriterion.qualityInfo.qualityScore", type: "text" },
		],
		idFilter: "campaign.id",
		notRemoved: "ad_group_criterion.status != 'REMOVED'",
	},
	termo_pesquisa: {
		from: "search_term_view",
		fields: [
			"campaign.id",
			"campaign.name",
			"ad_group.id",
			"ad_group.name",
			"search_term_view.search_term",
			"search_term_view.status",
		],
		cols: [
			{ label: "Campanha", path: "campaign.name", type: "text" },
			{ label: "Grupo", path: "adGroup.name", type: "text" },
			{ label: "Termo pesquisado", path: "searchTermView.searchTerm", type: "text" },
			{ label: "ID campanha", path: "campaign.id", type: "text" },
			{ label: "ID grupo", path: "adGroup.id", type: "text" },
			{ label: "Situação", path: "searchTermView.status", type: "text" },
		],
		idFilter: "campaign.id",
	},
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function buildPerformanceQuery(opts: {
	nivel: Nivel;
	periodo?: string;
	data_inicio?: string;
	data_fim?: string;
	por_dia?: boolean;
	campanha_id?: string;
	somente_com_impressoes?: boolean;
	limite: number;
}): string {
	const level = LEVELS[opts.nivel];
	const fields = [...(opts.por_dia ? ["segments.date"] : []), ...level.fields, ...METRIC_FIELDS];

	const where: string[] = [];
	if (opts.data_inicio || opts.data_fim) {
		const ini = opts.data_inicio ?? opts.data_fim!;
		const fim = opts.data_fim ?? opts.data_inicio!;
		if (!DATE_RE.test(ini) || !DATE_RE.test(fim)) {
			throw new AdsApiError("Datas devem estar no formato AAAA-MM-DD.");
		}
		where.push(`segments.date BETWEEN '${ini}' AND '${fim}'`);
	} else {
		where.push(`segments.date DURING ${opts.periodo ?? "LAST_30_DAYS"}`);
	}
	if (opts.campanha_id && level.idFilter) {
		const id = cleanCustomerId(opts.campanha_id);
		if (id) where.push(`${level.idFilter} = ${id}`);
	}
	if (opts.somente_com_impressoes !== false && opts.nivel !== "conta") {
		where.push("metrics.impressions > 0");
	} else if (level.notRemoved) {
		where.push(level.notRemoved);
	}

	const order = opts.por_dia
		? "ORDER BY segments.date DESC, metrics.cost_micros DESC"
		: "ORDER BY metrics.cost_micros DESC";

	return `SELECT ${fields.join(", ")} FROM ${level.from} WHERE ${where.join(" AND ")} ${order} LIMIT ${opts.limite}`;
}

function totals(rows: Record<string, unknown>[]) {
	let impressions = 0,
		clicks = 0,
		cost = 0,
		conversions = 0,
		value = 0;
	for (const r of rows) {
		impressions += num(r["metrics.impressions"]);
		clicks += num(r["metrics.clicks"]);
		cost += num(r["metrics.costMicros"]);
		conversions += num(r["metrics.conversions"]);
		value += num(r["metrics.conversionsValue"]);
	}
	return {
		"metrics.impressions": impressions,
		"metrics.clicks": clicks,
		"metrics.ctr": impressions ? clicks / impressions : 0,
		"metrics.averageCpc": clicks ? cost / clicks : 0,
		"metrics.costMicros": cost,
		"metrics.conversions": conversions,
		"metrics.costPerConversion": conversions ? cost / conversions : 0,
		"metrics.conversionsValue": value,
	};
}

// ---------------------------------------------------------------------------
// Servidor MCP e ferramentas
// ---------------------------------------------------------------------------

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

export function createServer() {
	const server = new McpServer(
		{ name: "Google Ads — Morro Alto", version: "1.2.0" },
		{
			instructions:
				"Google Ads das contas da MCC da Morro Alto. " +
				"Leitura: comece por listar_contas para achar o ID da conta; use desempenho para relatórios prontos " +
				"e consulta_gaql para qualquer outra consulta. Valores de custo vêm na moeda da conta. " +
				"Edição (alterar_status, alterar_orcamento, adicionar_negativas, remover_negativas, adicionar_palavras_chave, " +
				"remover_palavras_chave, criar_anuncio, editar_anuncio, criar_campanha_pesquisa): chame primeiro sem confirmar para gerar a prévia, " +
				"mostre a prévia ao usuário e só chame de novo com confirmar=true depois que ele aprovar explicitamente. " +
				"Nunca aplique alterações que o usuário não pediu. Campanhas, grupos e anúncios só são pausados, nunca excluídos " +
				"(exclusão no Google Ads não tem volta); palavras-chave e negativas podem ser removidas. Campanhas novas nascem pausadas.",
		},
	);

	server.registerTool(
		"listar_contas",
		{
			title: "Listar contas da MCC",
			description:
				"Lista as contas de anúncios ligadas à MCC (ID, nome, moeda, fuso, status). Use primeiro para descobrir o ID da conta de um cliente.",
			inputSchema: z.object({
				busca: z
					.string()
					.optional()
					.describe("Parte do nome da conta para filtrar, ex.: 'Quality'."),
				incluir_inativas: z
					.boolean()
					.optional()
					.describe("Inclui contas canceladas/suspensas. Padrão: false."),
				mcc_id: z
					.string()
					.optional()
					.describe("ID de outra MCC. Padrão: a MCC configurada no servidor."),
			}),
			annotations: READ_ONLY,
		},
		async ({ busca, incluir_inativas, mcc_id }) => {
			try {
				const ctx = await adsContext();
				const mcc = cleanCustomerId(mcc_id || env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
				if (!mcc) {
					const ids = await listAccessibleCustomers(ctx);
					return text(
						`Nenhuma MCC configurada. Contas acessíveis diretamente:\n${ids.join("\n") || "(nenhuma)"}`,
					);
				}
				const where = ["customer_client.level <= 1"];
				if (!incluir_inativas) where.push("customer_client.status = 'ENABLED'");
				const query =
					"SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, " +
					"customer_client.status, customer_client.level, customer_client.currency_code, " +
					`customer_client.time_zone FROM customer_client WHERE ${where.join(" AND ")} ` +
					"ORDER BY customer_client.level, customer_client.descriptive_name";
				const { rows } = await search({ ...ctx, loginCustomerId: mcc }, mcc, query, 2000);
				let flat = rows.map((r) => flatten(r));
				if (busca) {
					const b = busca.toLowerCase();
					flat = flat.filter((r) =>
						String(r["customerClient.descriptiveName"] ?? "").toLowerCase().includes(b),
					);
				}
				for (const r of flat) {
					r["tipo"] =
						r["customerClient.level"] === undefined || num(r["customerClient.level"]) === 0
							? "MCC (raiz)"
							: r["customerClient.manager"]
								? "MCC"
								: "Conta";
				}
				const cols: Col[] = [
					{ label: "Nome", path: "customerClient.descriptiveName", type: "text" },
					{ label: "ID", path: "customerClient.id", type: "text" },
					{ label: "Tipo", path: "tipo", type: "text" },
					{ label: "Status", path: "customerClient.status", type: "text" },
					{ label: "Moeda", path: "customerClient.currencyCode", type: "text" },
					{ label: "Fuso", path: "customerClient.timeZone", type: "text" },
				];
				return text(
					`MCC ${mcc}: ${flat.length} conta(s)${busca ? ` com "${busca}"` : ""}.\n\n${table(cols, flat)}`,
				);
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	server.registerTool(
		"desempenho",
		{
			title: "Relatório de desempenho",
			description:
				"Relatório pronto de indicadores (impressões, cliques, CTR, CPC médio, custo, conversões, custo por conversão, valor de conversão) " +
				"de uma conta, por nível: conta, campanha, grupo_anuncios, anuncio, palavra_chave ou termo_pesquisa. " +
				"Ordena por custo. Inclui linha de total. Valores na moeda da conta.",
			inputSchema: z.object({
				conta_id: z.string().describe("ID da conta de anúncios (com ou sem traços). Use listar_contas para achar."),
				nivel: z.enum(NIVEIS).optional().describe("Nível do relatório. Padrão: campanha."),
				periodo: z
					.enum(PERIODOS)
					.optional()
					.describe("Período pronto. Padrão: LAST_30_DAYS. Ignorado se data_inicio/data_fim forem informadas."),
				data_inicio: z.string().optional().describe("Data inicial AAAA-MM-DD (período personalizado)."),
				data_fim: z.string().optional().describe("Data final AAAA-MM-DD (período personalizado)."),
				por_dia: z.boolean().optional().describe("Quebra os resultados por dia. Padrão: false."),
				campanha_id: z.string().optional().describe("Filtra uma campanha específica pelo ID."),
				somente_com_impressoes: z
					.boolean()
					.optional()
					.describe("Mostra só itens com impressões no período. Padrão: true. Use false para ver também os sem entrega."),
				limite: z.number().int().min(1).max(1000).optional().describe("Máximo de linhas. Padrão: 100."),
			}),
			annotations: READ_ONLY,
		},
		async (args) => {
			try {
				const ctx = await adsContext();
				const nivel: Nivel = args.nivel ?? "campanha";
				const limite = args.limite ?? 100;
				const query = buildPerformanceQuery({ ...args, nivel, limite });
				const { rows, truncated } = await searchWithFallback(ctx, args.conta_id, query, limite);
				const flat = rows.map((r) => flatten(r));
				const level = LEVELS[nivel];
				const cols: Col[] = [
					...(args.por_dia ? [{ label: "Data", path: "segments.date", type: "text" as ColType }] : []),
					...level.cols,
					...METRIC_COLS,
				];
				const periodo =
					args.data_inicio || args.data_fim
						? `${args.data_inicio ?? args.data_fim} a ${args.data_fim ?? args.data_inicio}`
						: (args.periodo ?? "LAST_30_DAYS");
				if (flat.length === 0) {
					return text(`Sem dados para ${nivel} na conta ${cleanCustomerId(args.conta_id)} em ${periodo}.`);
				}
				const tot: Record<string, unknown> = { ...totals(flat) };
				for (const c of cols) if (!c.path.startsWith("metrics.")) tot[c.path] = "";
				tot[level.cols[0].path] = "TOTAL";
				const out = [
					`Conta ${cleanCustomerId(args.conta_id)} · nível ${nivel} · período ${periodo} · ${flat.length} linha(s)` +
						(truncated ? ` (limitado a ${limite}; aumente "limite" para ver mais)` : ""),
					"",
					table(cols, [...flat, tot]),
				];
				return text(out.join("\n"));
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	server.registerTool(
		"consulta_gaql",
		{
			title: "Consulta GAQL livre",
			description:
				"Executa qualquer consulta GAQL (Google Ads Query Language) somente leitura numa conta. " +
				"Ex.: SELECT campaign.name, metrics.clicks FROM campaign WHERE segments.date DURING LAST_7_DAYS. " +
				"Campos *_micros vêm em milionésimos da moeda (divida por 1.000.000). CTR vem como fração. " +
				"Use campos_gaql para descobrir nomes de campos.",
			inputSchema: z.object({
				conta_id: z.string().describe("ID da conta de anúncios."),
				consulta: z.string().describe("Consulta GAQL completa (SELECT ... FROM ... WHERE ...)."),
				limite: z.number().int().min(1).max(2000).optional().describe("Máximo de linhas. Padrão: 200."),
			}),
			annotations: READ_ONLY,
		},
		async ({ conta_id, consulta, limite }) => {
			try {
				if (!/^\s*select\s/i.test(consulta)) {
					throw new AdsApiError("A consulta precisa começar com SELECT.");
				}
				const ctx = await adsContext();
				const max = limite ?? 200;
				const { rows, truncated } = await searchWithFallback(ctx, conta_id, consulta, max);
				if (rows.length === 0) return text("Nenhum resultado.");
				const flat = rows.map((r) => flatten(r));
				const keys = [...new Set(flat.flatMap((r) => Object.keys(r)))];
				const cols: Col[] = keys.map((k) => ({ label: toSnake(k), path: k, type: "text" }));
				return text(
					`${rows.length} linha(s)${truncated ? ` (limitado a ${max})` : ""}. Campos ausentes = 0 ou vazio.\n\n${table(cols, flat)}`,
				);
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	server.registerTool(
		"campos_gaql",
		{
			title: "Campos disponíveis no GAQL",
			description:
				"Lista campos selecionáveis do GAQL que começam com um prefixo (ex.: 'campaign', 'ad_group', 'metrics', 'segments'). " +
				"Use para montar consultas no consulta_gaql.",
			inputSchema: z.object({
				prefixo: z.string().describe("Recurso ou prefixo, ex.: campaign, ad_group_ad.ad, metrics."),
				contem: z.string().optional().describe("Filtra nomes que contenham este texto, ex.: conversion."),
			}),
			annotations: READ_ONLY,
		},
		async ({ prefixo, contem }) => {
			try {
				const p = prefixo.trim().replace(/[^a-z0-9_.]/gi, "").replace(/\.$/, "");
				if (!p) throw new AdsApiError("Prefixo inválido.");
				const ctx = await adsContext();
				const q =
					"SELECT name, category, data_type, selectable, filterable, sortable, is_repeated " +
					`WHERE name LIKE '${p}.%' AND selectable = true ORDER BY name`;
				let results = (await searchFields(ctx, q)).map((r: any) => ({
					name: r.name,
					tipo: r.dataType,
					filtravel: r.filterable ? "sim" : "não",
					ordenavel: r.sortable ? "sim" : "não",
					lista: r.isRepeated ? "sim" : "não",
				}));
				if (contem) {
					const c = contem.toLowerCase();
					results = results.filter((r) => String(r.name).toLowerCase().includes(c));
				}
				if (results.length === 0) return text(`Nenhum campo encontrado para "${p}".`);
				const cols: Col[] = [
					{ label: "Campo", path: "name", type: "text" },
					{ label: "Tipo", path: "tipo", type: "text" },
					{ label: "Filtrável", path: "filtravel", type: "text" },
					{ label: "Ordenável", path: "ordenavel", type: "text" },
					{ label: "Lista", path: "lista", type: "text" },
				];
				return text(`${results.length} campo(s):\n\n${table(cols, results)}`);
			} catch (e) {
				return errorResult(e);
			}
		},
	);

	registerWriteTools(server);

	return server;
}
