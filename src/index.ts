/**
 * omp extension: /openrouter <modelo> [proveedor]
 *
 * Cambia el modelo activo de la sesion a un modelo de OpenRouter y fija el
 * proveedor (endpoint) de OpenRouter, igual que `openrouter/<modelo>@<proveedor>`.
 *
 * Ejemplos:
 *   /openrouter deepseek/deepseek-v4.1-flash-1017 pearl-research/fp8
 *   /openrouter deepseek/deepseek-v4.1-flash-1017            (routing automatico)
 *   /openrouter deepseek/deepseek-v4.1-flash-1017@pearl-research/fp8
 *   /openrouter @pearl-research/fp8                          (solo cambia proveedor del modelo actual)
 *
 * Instalacion: `omp plugin install github:<usuario>/omp-openrouter` (ver README.md).
 *
 * API usada (docs/extensions.md y packages/coding-agent/src/extensibility/extensions/types.ts):
 *   pi.registerCommand, pi.on("session_start"), pi.setModel, ctx.models.resolve,
 *   ctx.models.list, ctx.models.current, ctx.ui.notify.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";

const ENDPOINTS_URL = "https://openrouter.ai/api/v1/models";
const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETIONS = 30;

export interface OpenRouterEndpoint {
	tag: string;
	providerName?: string;
	quantization?: string;
	contextLength?: number;
	/** USD por millon de tokens */
	inputPerM?: number;
	outputPerM?: number;
}

export type EndpointsResult =
	| { kind: "ok"; endpoints: OpenRouterEndpoint[] }
	| { kind: "not-found" }
	| { kind: "unavailable"; reason: string };

export interface ParsedArgs {
	/** Id del modelo sin prefijo `openrouter/`; undefined si solo se dio `@proveedor`. */
	model: string | undefined;
	/** Tag del proveedor; undefined = routing automatico. */
	provider: string | undefined;
	/** true si el usuario pidio explicitamente routing automatico (auto / -). */
	explicitAuto: boolean;
	error?: string;
}

const AUTO_WORDS = new Set(["auto", "-", "none", "ninguno", "automatico"]);
// Misma regla que splitUpstreamRouting en omp: segmentos [a-z0-9-] separados por "/".
const SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/** Interpreta los argumentos crudos del comando. Funcion pura (testeable). */
export function parseArgs(raw: string): ParsedArgs {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const out: ParsedArgs = { model: undefined, provider: undefined, explicitAuto: false };
	if (tokens.length === 0) return out;
	if (tokens.length > 2) {
		return { ...out, error: "Demasiados argumentos. Uso: /openrouter <modelo> [proveedor]" };
	}

	let [first, second] = tokens as [string, string | undefined];
	// Forma `modelo@proveedor` en un solo token. Los ids de OpenRouter no llevan "@".
	const at = first.lastIndexOf("@");
	if (at !== -1) {
		if (second !== undefined) {
			return { ...out, error: "Usa `modelo proveedor` o `modelo@proveedor`, no las dos formas a la vez." };
		}
		second = first.slice(at + 1);
		first = first.slice(0, at);
	}

	if (first) {
		out.model = first.replace(/^openrouter\//i, "");
		if (!out.model) return { ...out, error: "Falta el modelo." };
	}
	if (second !== undefined) {
		const provider = second.replace(/^@/, "");
		if (AUTO_WORDS.has(provider.toLowerCase())) out.explicitAuto = true;
		else if (!SLUG.test(provider)) {
			return { ...out, error: `Proveedor invalido: "${second}". Ejemplo: pearl-research/fp8` };
		} else out.provider = provider;
	}
	return out;
}

/** Quita el sufijo de variante (`:free`, `:nitro`, `:thinking`). Solo se usa si el id exacto no trae endpoints. */
export function baseModelSlug(model: string): string {
	const colon = model.indexOf(":");
	return colon === -1 ? model : model.slice(0, colon);
}

/** Un proveedor es valido si coincide con un tag exacto o con el slug base de algun tag (p. ej. `deepinfra`). */
export function matchProvider(provider: string, endpoints: OpenRouterEndpoint[]): string | undefined {
	const want = provider.toLowerCase();
	const exact = endpoints.find(e => e.tag.toLowerCase() === want);
	if (exact) return exact.tag;
	const family = endpoints.find(e => e.tag.toLowerCase().split("/")[0] === want);
	return family ? provider : undefined;
}

/** Sugerencias para un proveedor mal escrito: mismo prefijo o contenido. */
export function suggestProviders(provider: string, endpoints: OpenRouterEndpoint[]): string[] {
	const want = provider.toLowerCase();
	const head = want.split("/")[0] ?? want;
	return endpoints
		.map(e => e.tag)
		.filter(tag => {
			const t = tag.toLowerCase();
			return t.includes(want) || t.startsWith(head) || want.includes(t.split("/")[0] ?? t);
		});
}

function toNumber(value: unknown): number | undefined {
	const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
}

/** Convierte la respuesta de GET /api/v1/models/<modelo>/endpoints. Funcion pura (testeable). */
export function parseEndpointsResponse(body: unknown): OpenRouterEndpoint[] {
	const rows = (body as { data?: { endpoints?: unknown } } | null)?.data?.endpoints;
	if (!Array.isArray(rows)) return [];
	const out: OpenRouterEndpoint[] = [];
	for (const row of rows) {
		const r = row as Record<string, any>;
		if (!r || typeof r.tag !== "string" || !r.tag) continue;
		const inputPerM = toNumber(r.pricing?.prompt);
		const outputPerM = toNumber(r.pricing?.completion);
		out.push({
			tag: r.tag,
			providerName: typeof r.provider_name === "string" ? r.provider_name : undefined,
			quantization: typeof r.quantization === "string" ? r.quantization : undefined,
			contextLength: toNumber(r.context_length),
			inputPerM: inputPerM === undefined ? undefined : inputPerM * 1_000_000,
			outputPerM: outputPerM === undefined ? undefined : outputPerM * 1_000_000,
		});
	}
	return out;
}

async function fetchEndpointList(
	model: string,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
): Promise<EndpointsResult> {
	try {
		const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const slug = model.split("/").map(encodeURIComponent).join("/");
		const res = await fetchImpl(`${ENDPOINTS_URL}/${slug}/endpoints`, {
			headers: { Accept: "application/json" },
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (res.status === 404) return { kind: "not-found" };
		if (!res.ok) return { kind: "unavailable", reason: `HTTP ${res.status}` };
		return { kind: "ok", endpoints: parseEndpointsResponse(await res.json()) };
	} catch (err) {
		return { kind: "unavailable", reason: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Consulta el id tal cual. Si lleva sufijo (`:free`) y esa respuesta no trae
 * proveedores (lista vacia o 404), repite con el modelo base.
 *
 * Casi todos los modelos publican los proveedores en el id sin sufijo
 * (`deepseek/deepseek-chat:free` → vacio, el base tiene endpoints). Algunos
 * `:free` son un modelo aparte y el base no tiene ninguno
 * (`meta/muse-ember-1.1:free` tiene `google-vertex/global`; el base devuelve []).
 */
export async function fetchEndpoints(
	model: string,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<EndpointsResult> {
	const exact = await fetchEndpointList(model, fetchImpl, signal);
	const base = baseModelSlug(model);
	const empty = exact.kind === "ok" && exact.endpoints.length === 0;
	if (base === model || (exact.kind !== "not-found" && !empty)) return exact;
	const fallback = await fetchEndpointList(base, fetchImpl, signal);
	if (fallback.kind === "ok" && fallback.endpoints.length > 0) return fallback;
	if (exact.kind === "not-found") return fallback;
	return exact;
}

function fmtCtx(n: number | undefined): string | undefined {
	if (!n) return undefined;
	return n >= 1_000_000 ? `${+(n / 1_048_576).toFixed(1)}M ctx` : `${Math.round(n / 1000)}K ctx`;
}

function fmtUsd(n: number): string {
	return n >= 0.01 ? n.toFixed(2) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function describeEndpoint(e: OpenRouterEndpoint): string {
	const parts = [e.providerName, e.quantization && e.quantization !== "unknown" ? e.quantization : undefined, fmtCtx(e.contextLength)];
	if (e.inputPerM !== undefined && e.outputPerM !== undefined) {
		parts.push(`$${fmtUsd(e.inputPerM)} / $${fmtUsd(e.outputPerM)} por M`);
	}
	return parts.filter(Boolean).join(", ");
}

/** Proveedor fijado en un modelo omp (lo que omp llama "upstream pin"), si hay uno solo. */
export function readPin(model: unknown): string | undefined {
	const m = model as { provider?: string; compat?: { openRouterRouting?: { only?: unknown } } } | undefined;
	if (!m || m.provider !== "openrouter") return undefined;
	const only = m.compat?.openRouterRouting?.only;
	return Array.isArray(only) && only.length === 1 && typeof only[0] === "string" ? only[0] : undefined;
}

interface Cache {
	modelIds: string[];
	endpoints: Map<string, { at: number; tags: string[]; ok: boolean }>;
	inflight: Set<string>;
}

export default function openrouterRouting(pi: ExtensionAPI) {
	pi.setLabel("OpenRouter routing");

	const cache: Cache = { modelIds: [], endpoints: new Map(), inflight: new Set() };

	const refreshModelIds = (ctx: { models: { list(): Array<{ provider: string; id: string }> } }) => {
		cache.modelIds = ctx.models
			.list()
			.filter(m => m.provider === "openrouter")
			.map(m => m.id);
	};

	const prefetchEndpoints = (model: string) => {
		const key = model;
		const hit = cache.endpoints.get(key);
		if ((hit && Date.now() - hit.at < CACHE_TTL_MS) || cache.inflight.has(key)) return;
		cache.inflight.add(key);
		void fetchEndpoints(model)
			.then(res => {
				cache.endpoints.set(key, {
					at: Date.now(),
					ok: res.kind === "ok",
					tags: res.kind === "ok" ? res.endpoints.map(e => e.tag) : [],
				});
			})
			.finally(() => cache.inflight.delete(key));
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			refreshModelIds(ctx);
		} catch {
			// la lista de modelos es solo para autocompletar
		}
	});

	pi.registerCommand("openrouter", {
		description: "Usar un modelo de OpenRouter con proveedor fijo: /openrouter <modelo> [proveedor]",
		// El autocompletado de extensiones es sincrono (types.ts: RegisteredCommand.getArgumentCompletions),
		// asi que sale de caches; los proveedores se descargan en segundo plano al escribir el modelo.
		getArgumentCompletions(argumentPrefix) {
			const text = argumentPrefix.replace(/^\s+/, "");
			const space = text.search(/\s/);
			if (space === -1) {
				const typed = text.replace(/^openrouter\//i, "").toLowerCase();
				if (typed && cache.modelIds.some(id => id.toLowerCase() === typed)) prefetchEndpoints(typed);
				const items = cache.modelIds
					.filter(id => id.toLowerCase().includes(typed))
					.sort((a, b) => Number(b.toLowerCase().startsWith(typed)) - Number(a.toLowerCase().startsWith(typed)))
					.slice(0, MAX_COMPLETIONS)
					.map(id => ({ value: `${id} `, label: id, description: "modelo de OpenRouter" }));
				return items.length > 0 ? items : null;
			}
			const model = text.slice(0, space).replace(/^openrouter\//i, "");
			const typedProvider = text.slice(space).trim().replace(/^@/, "").toLowerCase();
			if (/\s/.test(text.slice(space).trim())) return null;
			prefetchEndpoints(model);
			const hit = cache.endpoints.get(model);
			if (!hit || !hit.ok) return null;
			const tags = ["auto", ...hit.tags].filter(t => t.toLowerCase().includes(typedProvider));
			return tags.slice(0, MAX_COMPLETIONS).map(tag => ({
				value: `${model} ${tag}`,
				label: tag,
				description: tag === "auto" ? "routing automatico de OpenRouter" : "proveedor fijo",
			}));
		},
		handler: async (args, ctx) => {
			await run(args, ctx);
		},
	});

	async function run(raw: string, ctx: ExtensionCommandContext): Promise<void> {
		const notify = (msg: string, type: "info" | "warning" | "error" = "info") => ctx.ui.notify(msg, type);
		const parsed = parseArgs(raw);
		if (parsed.error) return notify(parsed.error, "error");

		const current = ctx.models.current();
		if (!parsed.model && !parsed.provider && !parsed.explicitAuto) {
			const pin = readPin(current);
			const now = current ? `${current.provider}/${current.id}${pin ? `@${pin}` : ""}` : "(ninguno)";
			return notify(
				`Modelo actual: ${now}\nUso: /openrouter <modelo> [proveedor]\nEj.: /openrouter deepseek/deepseek-v4.1-flash-1017 pearl-research/fp8\nSin proveedor (o con "auto") = routing automatico.`,
			);
		}

		// `/openrouter @proveedor` reutiliza el modelo actual si es de OpenRouter.
		let modelId = parsed.model;
		if (!modelId) {
			if (current?.provider !== "openrouter") {
				return notify("El modelo actual no es de OpenRouter. Indica el modelo: /openrouter <modelo> <proveedor>", "error");
			}
			modelId = current.id;
		}

		refreshModelIds(ctx);

		// 1) Validar contra OpenRouter (tag de cada endpoint). Si no hay red, se sigue sin validar.
		let endpoint: OpenRouterEndpoint | undefined;
		const result = await fetchEndpoints(modelId);
		if (result.kind === "not-found") {
			return notify(`OpenRouter no tiene el modelo "${modelId}". Revisa el id (ej.: deepseek/deepseek-v4.1-flash-1017).`, "error");
		}
		let provider = parsed.provider;
		if (result.kind === "ok") {
			cache.endpoints.set(modelId, { at: Date.now(), ok: true, tags: result.endpoints.map(e => e.tag) });
			if (provider) {
				const matched = matchProvider(provider, result.endpoints);
				if (!matched) {
					const near = suggestProviders(provider, result.endpoints);
					const shown = (near.length > 0 ? near : result.endpoints.map(e => e.tag)).slice(0, 25);
					return notify(
						`"${provider}" no es un proveedor de ${modelId} en OpenRouter.\n${near.length > 0 ? "Parecidos" : "Proveedores validos"}: ${shown.join(", ")}`,
						"error",
					);
				}
				provider = matched;
				endpoint = result.endpoints.find(e => e.tag.toLowerCase() === provider!.toLowerCase());
			}
		} else if (provider) {
			notify(`No pude validar el proveedor contra OpenRouter (${result.reason}). Sigo sin validar.`, "warning");
		}

		// 2) Resolver el modelo con el mismo mecanismo que `--model openrouter/<id>@<proveedor>`.
		const spec = `openrouter/${modelId}${provider ? `@${provider}` : ""}`;
		const model = ctx.models.resolve(spec);
		if (!model || model.provider !== "openrouter" || model.id.toLowerCase() !== modelId.toLowerCase()) {
			const found = model ? `${model.provider}/${model.id}` : "nada";
			return notify(
				`omp no tiene "${modelId}" en su lista de OpenRouter (la busqueda dio ${found}). Prueba \`omp models refresh\` y vuelve a intentar.`,
				"error",
			);
		}
		if (provider && readPin(model)?.toLowerCase() !== provider.toLowerCase()) {
			return notify(`omp no pudo fijar el proveedor "${provider}" para ${modelId}.`, "error");
		}

		// 3) Cambiar el modelo de esta sesion (no toca config.yml).
		let ok: boolean;
		try {
			ok = await pi.setModel(model);
		} catch (err) {
			return notify(`No pude cambiar el modelo: ${err instanceof Error ? err.message : String(err)}`, "error");
		}
		if (!ok) return notify("No hay API key de OpenRouter configurada (OPENROUTER_API_KEY o /login).", "error");

		const label = `openrouter/${modelId}${provider ? `@${provider}` : ""}`;
		const detail = endpoint ? ` (${describeEndpoint(endpoint)})` : "";
		notify(
			provider
				? `Listo: ${label}${detail}\nSolo se usa ese proveedor; si cae, la peticion falla (no pasa a otro).`
				: `Listo: ${label}\nSin proveedor fijo: OpenRouter elige el endpoint.`,
		);
	}
}
