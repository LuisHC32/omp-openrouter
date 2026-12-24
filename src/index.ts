/**
 * omp extension: /openrouter <modelo> [proveedor]
 *
 * Cambia el modelo activo de la sesion a un modelo de OpenRouter y fija el
 * proveedor (endpoint) de OpenRouter, igual que `openrouter/<modelo>@<proveedor>`.
 *
 * Tras elegir un modelo de OpenRouter en el selector, abre un segundo picker
 * con Auto y los endpoints de ese modelo. `/openrouter` sin argumentos abre
 * el mismo picker para el modelo actual.
 *
 * Ejemplos:
 *   /openrouter deepseek/deepseek-v4.1-flash-1017 pearl-research/fp8
 *   /openrouter deepseek/deepseek-v4.1-flash-1017            (routing automatico)
 *   /openrouter deepseek/deepseek-v4.1-flash-1017@pearl-research/fp8
 *   /openrouter @pearl-research/fp8                          (solo cambia proveedor del modelo actual)
 *   /openrouter                                              (picker del modelo actual)
 *
 * Instalacion: `omp plugin install github:<usuario>/omp-openrouter` (ver README.md).
 *
 * API usada (docs/extensions.md y packages/coding-agent/src/extensibility/extensions/types.ts):
 *   pi.registerCommand, pi.on("session_start"), pi.setModel, ctx.models.resolve,
 *   ctx.models.list, ctx.models.current, ctx.ui.notify, ctx.ui.searchSelect, ctx.ui.custom.
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { choiceMatches, openProviderPicker } from "./provider-picker";

const ENDPOINTS_URL = "https://openrouter.ai/api/v1/models";
const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETIONS = 30;
const MODEL_WATCH_MS = 400;
const AUTO_CHOICE = "auto";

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

export interface ProviderChoice {
	/** `auto` o el tag del endpoint. */
	id: string;
	label: string;
	description: string;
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

/** Identidad del modelo activo, pin incluido, para detectar un cambio de seleccion. */
export function modelKey(model: unknown): string {
	const m = model as { provider?: string; id?: string } | undefined;
	if (!m?.provider || !m.id) return "";
	const pin = readPin(m);
	return `${m.provider}/${m.id}${pin ? `@${pin}` : ""}`;
}

function endpointDetail(e: OpenRouterEndpoint): string {
	const bits = [e.tag];
	if (e.quantization && e.quantization !== "unknown") bits.push(e.quantization);
	const ctx = fmtCtx(e.contextLength);
	if (ctx) bits.push(ctx);
	if (e.inputPerM !== undefined && e.outputPerM !== undefined) {
		bits.push(`$${fmtUsd(e.inputPerM)} / $${fmtUsd(e.outputPerM)}`);
	}
	return bits.join(" · ");
}

/** Filas del picker: Auto primero y despues cada tag de OpenRouter. */
export function providerChoices(endpoints: OpenRouterEndpoint[]): ProviderChoice[] {
	const choices: ProviderChoice[] = [
		{ id: AUTO_CHOICE, label: "Auto", description: "OpenRouter elige el endpoint" },
	];
	const used = new Set<string>(["auto"]);
	for (const endpoint of endpoints) {
		const name = endpoint.providerName?.trim() || endpoint.tag;
		let label = `${name} · ${endpoint.tag}`;
		if (used.has(label.toLowerCase())) label = `${label} · ${choices.length}`;
		used.add(label.toLowerCase());
		choices.push({ id: endpoint.tag, label, description: endpointDetail(endpoint) });
	}
	return choices;
}

export { choiceMatches };

interface Cache {
	modelIds: string[];
	endpoints: Map<string, { at: number; tags: string[]; endpoints: OpenRouterEndpoint[]; ok: boolean }>;
	inflight: Set<string>;
}

export default function openrouterRouting(pi: ExtensionAPI) {
	pi.setLabel("OpenRouter routing");

	const cache: Cache = { modelIds: [], endpoints: new Map(), inflight: new Set() };
	let seenKey = "";
	let ignoreKey: string | undefined;
	let prompting = false;
	let watchGeneration = 0;
	let watching = false;
	let liveCtx: ExtensionContext | undefined;

	const refreshModelIds = (ctx: { models: { list(): Array<{ provider: string; id: string }> } }) => {
		cache.modelIds = ctx.models
			.list()
			.filter(m => m.provider === "openrouter")
			.map(m => m.id);
	};

	const rememberEndpoints = (model: string, endpoints: OpenRouterEndpoint[]) => {
		cache.endpoints.set(model, {
			at: Date.now(),
			ok: true,
			tags: endpoints.map(e => e.tag),
			endpoints,
		});
	};

	const prefetchEndpoints = (model: string) => {
		const key = model;
		const hit = cache.endpoints.get(key);
		if ((hit && Date.now() - hit.at < CACHE_TTL_MS) || cache.inflight.has(key)) return;
		cache.inflight.add(key);
		void fetchEndpoints(model)
			.then(res => {
				if (res.kind === "ok") rememberEndpoints(key, res.endpoints);
				else cache.endpoints.set(key, { at: Date.now(), ok: false, tags: [], endpoints: [] });
			})
			.finally(() => cache.inflight.delete(key));
	};

	const cachedEndpoints = async (model: string): Promise<EndpointsResult> => {
		const hit = cache.endpoints.get(model);
		if (hit?.ok && Date.now() - hit.at < CACHE_TTL_MS) return { kind: "ok", endpoints: hit.endpoints };
		const result = await fetchEndpoints(model);
		if (result.kind === "ok") rememberEndpoints(model, result.endpoints);
		return result;
	};

	const noteOwnModel = (ctx: { models: { current(): unknown } }) => {
		seenKey = modelKey(ctx.models.current());
		ignoreKey = seenKey;
	};

	const applyRouting = async (
		ctx: ExtensionContext,
		modelId: string,
		provider: string | undefined,
		endpoint: OpenRouterEndpoint | undefined,
	): Promise<boolean> => {
		const notify = (msg: string, type: "info" | "warning" | "error" = "info") => ctx.ui.notify(msg, type);
		const spec = `openrouter/${modelId}${provider ? `@${provider}` : ""}`;
		const model = ctx.models.resolve(spec);
		if (!model || model.provider !== "openrouter" || model.id.toLowerCase() !== modelId.toLowerCase()) {
			const found = model ? `${model.provider}/${model.id}` : "nada";
			notify(
				`omp no tiene "${modelId}" en su lista de OpenRouter (la busqueda dio ${found}). Prueba \`omp models refresh\` y vuelve a intentar.`,
				"error",
			);
			return false;
		}
		if (provider && readPin(model)?.toLowerCase() !== provider.toLowerCase()) {
			notify(`omp no pudo fijar el proveedor "${provider}" para ${modelId}.`, "error");
			return false;
		}

		let ok: boolean;
		try {
			ok = await pi.setModel(model);
		} catch (err) {
			notify(`No pude cambiar el modelo: ${err instanceof Error ? err.message : String(err)}`, "error");
			return false;
		}
		if (!ok) {
			notify("No hay API key de OpenRouter configurada (OPENROUTER_API_KEY o /login).", "error");
			return false;
		}

		noteOwnModel(ctx);
		const label = `openrouter/${modelId}${provider ? `@${provider}` : ""}`;
		const detail = endpoint ? ` (${describeEndpoint(endpoint)})` : "";
		notify(
			provider
				? `Listo: ${label}${detail}\nSolo se usa ese proveedor; si cae, la peticion falla (no pasa a otro).`
				: `Listo: ${label}\nSin proveedor fijo: OpenRouter elige el endpoint.`,
		);
		return true;
	};

	const pickProvider = async (ctx: ExtensionContext, modelId: string): Promise<string | undefined> => {
		ctx.ui.setStatus("openrouter-routing", "Cargando proveedores de OpenRouter…");
		let result: EndpointsResult;
		try {
			result = await cachedEndpoints(modelId);
		} finally {
			ctx.ui.setStatus("openrouter-routing", undefined);
		}
		if (result.kind === "not-found") {
			ctx.ui.notify(`OpenRouter no tiene el modelo "${modelId}".`, "error");
			return undefined;
		}
		if (result.kind !== "ok") {
			ctx.ui.notify(`No pude leer los proveedores de ${modelId} (${result.reason}). No cambié el proveedor.`, "warning");
			return undefined;
		}

		const choices = providerChoices(result.endpoints);
		const currentPin = readPin(ctx.models.current());
		const title = `Proveedor de ${modelId}${currentPin ? ` · ahora @${currentPin}` : ""}`;
		// searchSelect no inserta el pegado en la busqueda; en la TUI el dialogo propio si.
		if (ctx.mode === "tui") return openProviderPicker(ctx, title, choices);
		if (ctx.ui.searchSelect) {
			return ctx.ui.searchSelect(title, {
				noun: "proveedores",
				placeholder: "Buscar proveedor…",
				minQueryLength: 1,
				debounceMs: 0,
				async search(query) {
					return {
						items: choices
							.filter(choice => choiceMatches(choice, query))
							.map(choice => ({ label: choice.label, description: choice.description, value: choice.id })),
					};
				},
			});
		}
		const label = await ctx.ui.select(
			title,
			choices.map(choice => ({ label: choice.label, description: choice.description })),
		);
		return choices.find(choice => choice.label === label)?.id;
	};

	const offerProviderPicker = async (ctx: ExtensionContext, modelId: string): Promise<void> => {
		if (prompting || !ctx.hasUI) return;
		prompting = true;
		const generation = ++watchGeneration;
		try {
			const picked = await pickProvider(ctx, modelId);
			if (generation !== watchGeneration || picked === undefined) {
				noteOwnModel(ctx);
				return;
			}
			if (picked === AUTO_CHOICE) {
				if (!readPin(ctx.models.current()) && ctx.models.current()?.id === modelId) {
					noteOwnModel(ctx);
					ctx.ui.notify(`Listo: openrouter/${modelId}\nSin proveedor fijo: OpenRouter elige el endpoint.`);
					return;
				}
				await applyRouting(ctx, modelId, undefined, undefined);
				return;
			}
			const hit = cache.endpoints.get(modelId);
			const endpoint = hit?.endpoints.find(e => e.tag === picked);
			await applyRouting(ctx, modelId, picked, endpoint);
		} finally {
			if (generation === watchGeneration) prompting = false;
		}
	};

	const watchModel = () => {
		const ctx = liveCtx;
		if (!ctx || prompting || !ctx.hasUI || ctx.agent.kind !== "main" || !ctx.isIdle()) return;
		const current = ctx.models.current();
		const key = modelKey(current);
		if (key === seenKey) return;
		seenKey = key;
		if (ignoreKey !== undefined && key === ignoreKey) {
			ignoreKey = undefined;
			return;
		}
		ignoreKey = undefined;
		if (current?.provider !== "openrouter" || readPin(current)) return;
		void offerProviderPicker(ctx, current.id);
	};

	const armWatch = (ctx: ExtensionContext) => {
		liveCtx = ctx;
		seenKey = modelKey(ctx.models.current());
		ignoreKey = undefined;
		if (watching || !ctx.hasUI || ctx.agent.kind !== "main") return;
		watching = true;
		ctx.setInterval(() => watchModel(), MODEL_WATCH_MS);
	};

	pi.on("session_start", async (_event, ctx) => {
		try {
			refreshModelIds(ctx);
		} catch {
			// la lista de modelos es solo para autocompletar
		}
		armWatch(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		liveCtx = ctx;
		seenKey = modelKey(ctx.models.current());
		ignoreKey = undefined;
		watchGeneration++;
		prompting = false;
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
			if (current?.provider === "openrouter" && ctx.hasUI) {
				await offerProviderPicker(ctx, current.id);
				return;
			}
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
		prompting = true;
		try {
			// 1) Validar contra OpenRouter (tag de cada endpoint). Si no hay red, se sigue sin validar.
			let endpoint: OpenRouterEndpoint | undefined;
			const result = await fetchEndpoints(modelId);
			if (result.kind === "not-found") {
				return notify(`OpenRouter no tiene el modelo "${modelId}". Revisa el id (ej.: deepseek/deepseek-v4.1-flash-1017).`, "error");
			}
			let provider = parsed.provider;
			if (result.kind === "ok") {
				rememberEndpoints(modelId, result.endpoints);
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

			await applyRouting(ctx, modelId, provider, endpoint);
		} finally {
			prompting = false;
			noteOwnModel(ctx);
		}
	}
}
