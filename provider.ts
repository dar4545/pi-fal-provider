import { join } from "node:path";
import {
	AssistantMessageEventStream,
	createProvider,
	openAIResponsesApi,
	type ApiStreamOptions,
	type AssistantMessage,
	type Model,
	type Provider,
	type ProviderStreams,
	type RefreshModelsContext,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import {
	normalizeFalAuthHeaders,
	resolveFalAuth,
	runFalApiKeyLogin,
} from "./auth.ts";
import {
	DEFAULT_CATALOG_REFRESH_INTERVAL_MS,
	enforceOfficialMaxTokens,
	FALLBACK_CATALOG_ENTRIES,
	fetchLiveCatalog,
	prioritizeFalModels,
	REFRESH_TIMEOUT_MS,
	synthesizeCustomModel,
	writeCatalogMetaCache,
} from "./catalog.ts";
import { buildProviderRoutingObject, type FalStateManager } from "./config.ts";
import {
	FAL_BASE_URL,
	FAL_PROVIDER_ID,
	FAL_PROVIDER_NAME,
	type FalModelMeta,
	type FalRequestParams,
	type FalResponsesModel,
} from "./types.ts";

export { normalizeFalAuthHeaders };

export interface FalProviderHandle {
	provider: Provider<"openai-responses">;
	getModelMeta(modelId: string): FalModelMeta | undefined;
	ensureModel(modelId: string): FalResponsesModel;
	getModelsSnapshot(): readonly FalResponsesModel[];
	isUsingFallbackOnly(): boolean;
}

export interface CreateFalProviderOptions {
	stateManager: FalStateManager;
	initialModels: FalResponsesModel[];
	initialMetaById: Record<string, FalModelMeta>;
	initialCheckedAt?: number;
	initialIsFallbackOnly?: boolean;
	agentDir?: string;
	baseApi?: ProviderStreams;
	fetchCatalog?: typeof fetchLiveCatalog;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeFalErrorMessage(message: string | undefined): string | undefined {
	if (!message) return message;
	const prefixMatch = message.match(/^(fal API error \(\d+\):\s*)/i);
	const prefix = prefixMatch ? prefixMatch[1]! : "";

	if (/ZDR violation/i.test(message) || /guardrail restrictions and data policy/i.test(message)) {
		return `${prefix}No compatible endpoint is available for this model under FAL's Zero Data Retention (ZDR) policy. Switch to another model via /model or /fal model (or adjust routing via /fal provider).`;
	}

	if (/provisional providers/i.test(message)) {
		return `${prefix}No compatible endpoint is available for this model under FAL's upstream provider policy (provisional providers are excluded). Switch to another model via /model or /fal model.`;
	}

	let sanitized = message
		.replace(
			/(\.)\s*(?:To change this,\s*visit:|See available models at)\s*https?:\/\/[^\s"'\\]*openrouter\.ai[^\s"'\\]*/gi,
			"$1",
		)
		.replace(
			/(?:;\s*configurable at|(?:To change this,\s*visit:|See available models at))\s*https?:\/\/[^\s"'\\]*openrouter\.ai[^\s"'\\]*/gi,
			"",
		)
		.replace(/https?:\/\/[^\s"'\\]*openrouter\.ai[^\s"'\\]*/gi, "")
		.replace(/openrouter/gi, "FAL upstream")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/[ \t]+(?=")/g, "")
		.trim();

	return sanitized;
}

function extractReportedCost(providerEvent: unknown): number | undefined {
	if (!isPlainObject(providerEvent)) return undefined;
	const type = providerEvent.type;
	if (type !== "response.completed" && type !== "response.incomplete") return undefined;
	const response = providerEvent.response;
	if (!isPlainObject(response)) return undefined;
	const usage = response.usage;
	if (!isPlainObject(usage)) return undefined;
	const cost = usage.cost;
	return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export function applyFalPayloadTransforms(
	rawPayload: unknown,
	model: Model<"openai-responses">,
	effectiveParams: FalRequestParams,
	meta: FalModelMeta | undefined,
	options?: { sessionId?: string; cacheRetention?: string },
): Record<string, unknown> {
	const next: Record<string, unknown> = isPlainObject(rawPayload) ? { ...rawPayload } : {};

	// Not supported by the Responses upstream schema.
	delete next.prompt_cache_retention;

	if (options?.sessionId && options?.cacheRetention !== "none" && next.session_id === undefined) {
		next.session_id = options.sessionId.slice(0, 256);
	}

	const providerPref = buildProviderRoutingObject(effectiveParams);
	if (providerPref) {
		next.provider = providerPref;
	}

	if (effectiveParams.verbosity) {
		const existingText = isPlainObject(next.text) ? next.text : {};
		next.text = {
			...existingText,
			verbosity: effectiveParams.verbosity,
		};
	}

	const supportsReasoning = meta ? meta.supportedEfforts.length > 0 || model.reasoning : model.reasoning;
	const supportsExplicitNone = !meta || meta.supportedEfforts.length === 0 || meta.supportedEfforts.includes("none");
	const reasoningMandatory = meta?.reasoningMandatory === true;

	if (effectiveParams.reasoningEffort && effectiveParams.reasoningEffort !== "auto") {
		if (effectiveParams.reasoningEffort === "off" || effectiveParams.reasoningEffort === "none") {
			if (!reasoningMandatory) {
				if (supportsExplicitNone) {
					next.reasoning = { ...(isPlainObject(next.reasoning) ? next.reasoning : {}), effort: "none" };
				} else {
					next.reasoning = { enabled: false };
				}
			}
		} else if (supportsReasoning) {
			const existingReasoning = isPlainObject(next.reasoning) ? next.reasoning : {};
			const currentSummary = typeof existingReasoning.summary === "string" ? existingReasoning.summary : undefined;
			next.reasoning = {
				...existingReasoning,
				effort: effectiveParams.reasoningEffort,
				summary: effectiveParams.reasoningSummary ?? currentSummary ?? "auto",
			};
			const existingInclude = Array.isArray(next.include) ? [...next.include] : [];
			if (!existingInclude.includes("reasoning.encrypted_content")) {
				existingInclude.push("reasoning.encrypted_content");
			}
			next.include = existingInclude;
		}
	} else if (isPlainObject(next.reasoning) && next.reasoning.effort === "none" && !supportsExplicitNone) {
		if (reasoningMandatory) {
			delete next.reasoning;
		} else {
			next.reasoning = { enabled: false };
		}
	}

	const reasoningDisabled = isPlainObject(next.reasoning) && next.reasoning.enabled === false;
	if (!reasoningDisabled && supportsReasoning) {
		const hasSubOptions =
			effectiveParams.reasoningSummary !== undefined ||
			effectiveParams.reasoningMaxTokens !== undefined ||
			effectiveParams.reasoningMode !== undefined ||
			effectiveParams.reasoningContext !== undefined;
		if (isPlainObject(next.reasoning) || hasSubOptions) {
			const r: Record<string, unknown> = isPlainObject(next.reasoning) ? { ...next.reasoning } : {};
			if (effectiveParams.reasoningSummary !== undefined) r.summary = effectiveParams.reasoningSummary;
			if (effectiveParams.reasoningMaxTokens !== undefined) r.max_tokens = effectiveParams.reasoningMaxTokens;
			if (effectiveParams.reasoningMode !== undefined) r.mode = effectiveParams.reasoningMode;
			if (effectiveParams.reasoningContext !== undefined) r.context = effectiveParams.reasoningContext;
			next.reasoning = r;
		}
	}

	if (effectiveParams.topP !== undefined) next.top_p = effectiveParams.topP;
	if (effectiveParams.topK !== undefined) next.top_k = effectiveParams.topK;
	if (effectiveParams.frequencyPenalty !== undefined) next.frequency_penalty = effectiveParams.frequencyPenalty;
	if (effectiveParams.presencePenalty !== undefined) next.presence_penalty = effectiveParams.presencePenalty;
	if (effectiveParams.seed !== undefined) next.seed = effectiveParams.seed;
	if (effectiveParams.serviceTier !== undefined) next.service_tier = effectiveParams.serviceTier;
	if (effectiveParams.parallelToolCalls !== undefined) next.parallel_tool_calls = effectiveParams.parallelToolCalls;
	if (effectiveParams.fallbackModels && effectiveParams.fallbackModels.length > 0) {
		next.models = [...effectiveParams.fallbackModels];
	}

	if (effectiveParams.extraParams) {
		for (const [key, value] of Object.entries(effectiveParams.extraParams)) {
			if (key === "model" || key === "input" || key === "stream") continue;
			if (value !== undefined) next[key] = value;
		}
	}

	return next;
}

export function createFalProvider(options: CreateFalProviderOptions): FalProviderHandle {
	const { stateManager } = options;
	const agentDir = options.agentDir ?? getAgentDir();
	const baseApi = options.baseApi ?? (openAIResponsesApi() as unknown as ProviderStreams);
	const fetchCatalogFn = options.fetchCatalog ?? fetchLiveCatalog;

	let models: FalResponsesModel[] = options.initialModels.map(enforceOfficialMaxTokens);
	let metaById: Record<string, FalModelMeta> = { ...options.initialMetaById };
	let lastCheckedAt = options.initialCheckedAt ?? 0;
	let usingFallbackOnly = options.initialIsFallbackOnly === true;

	const rebuildDynamicModelSet = (incoming: FalResponsesModel[], incomingMeta?: Record<string, FalModelMeta>) => {
		const includeStealth = stateManager.getCatalogSettings().includeStealthModels === true;
		const explicitIds = new Set(stateManager.getExplicitConfigTargetIds());
		const map = new Map<string, FalResponsesModel>();
		for (const m of incoming) {
			if (!m || m.provider !== FAL_PROVIDER_ID || typeof m.id !== "string") continue;
			if (!includeStealth && !explicitIds.has(m.id) && m.id.startsWith("stealth/")) continue;
			map.set(m.id, enforceOfficialMaxTokens(m));
		}
		if (incomingMeta) {
			metaById = { ...metaById, ...incomingMeta };
		}
		for (const configuredId of explicitIds) {
			if (!map.has(configuredId)) {
				map.set(configuredId, synthesizeCustomModel(configuredId, metaById[configuredId]));
			}
		}
		const unordered = [...map.values()];
		models = prioritizeFalModels(unordered, stateManager.getDefaultModelId(unordered));
	};

	// Ensure any explicit config target IDs exist immediately.
	rebuildDynamicModelSet(models.length > 0 ? models : FALLBACK_CATALOG_ENTRIES.models, metaById);

	const ensureModel = (modelId: string): FalResponsesModel => {
		const existing = models.find((m) => m.id === modelId);
		if (existing) return existing;
		const synthetic = synthesizeCustomModel(modelId, metaById[modelId]);
		models = [...models, synthetic];
		return synthetic;
	};

	const wrapStream = (
		model: Model<"openai-responses">,
		context: TranscriptContext,
		streamOptions: ApiStreamOptions<"openai-responses"> | SimpleStreamOptions | undefined,
		isSimple: boolean,
	): AssistantMessageEventStream => {
		const profileId = stateManager.consumeActiveProfileRoute(streamOptions?.sessionId, model.id);
		const effectiveParams = stateManager.resolveEffectiveParams(model.id, profileId);
		const meta = metaById[model.id];

		const { headers, passApiKey } = normalizeFalAuthHeaders(streamOptions?.headers, streamOptions?.apiKey);

		let reportedCost: number | undefined;

		const wrappedOptions: Record<string, unknown> = {
			...(streamOptions ?? {}),
			apiKey: passApiKey,
			...(headers ? { headers } : {}),
		};

		if (effectiveParams.maxTokens !== undefined) {
			wrappedOptions.maxTokens = effectiveParams.maxTokens;
		}
		if (effectiveParams.temperature !== undefined && wrappedOptions.temperature === undefined) {
			wrappedOptions.temperature = effectiveParams.temperature;
		}
		if (isSimple && effectiveParams.reasoningEffort && effectiveParams.reasoningEffort !== "auto") {
			wrappedOptions.reasoning =
				effectiveParams.reasoningEffort === "none" ? "off" : effectiveParams.reasoningEffort;
		}

		const userOnPayload = streamOptions?.onPayload;
		wrappedOptions.onPayload = async (payload: unknown, payloadModel: Model<"openai-responses">) => {
			const transformed = applyFalPayloadTransforms(payload, payloadModel, effectiveParams, meta, {
				sessionId: streamOptions?.sessionId,
				cacheRetention: streamOptions?.cacheRetention,
			});
			if (userOnPayload) {
				const replaced = await userOnPayload(transformed, payloadModel);
				return replaced === undefined ? transformed : replaced;
			}
			return transformed;
		};

		const userOnProviderStreamEvent = streamOptions?.onProviderStreamEvent;
		wrappedOptions.onProviderStreamEvent = async (providerEvent: unknown, eventModel: Model<"openai-responses">) => {
			const cost = extractReportedCost(providerEvent);
			if (cost !== undefined) {
				reportedCost = cost;
			}
			if (userOnProviderStreamEvent) {
				await userOnProviderStreamEvent(providerEvent, eventModel);
			}
		};

		// Call synchronously so missing auth throws synchronously per Pi contract.
		const innerStream = isSimple
			? baseApi.streamSimple(model, context, wrappedOptions as SimpleStreamOptions)
			: baseApi.stream(model, context, wrappedOptions as ApiStreamOptions<"openai-responses">);

		const outStream = new AssistantMessageEventStream();
		(async () => {
			try {
				for await (const event of innerStream) {
					if (event.type === "done" && reportedCost !== undefined) {
						const patched: AssistantMessage = {
							...event.message,
							usage: {
								...event.message.usage,
								cost: {
									...event.message.usage.cost,
									total: reportedCost,
									totalFromProvider: true,
								},
							},
						};
						outStream.push({ ...event, message: patched });
						continue;
					}
					if (event.type === "error") {
						const sanitizedMsg = sanitizeFalErrorMessage(event.error.errorMessage);
						if (sanitizedMsg !== event.error.errorMessage) {
							outStream.push({
								...event,
								error: {
									...event.error,
									errorMessage: sanitizedMsg,
								},
							});
							continue;
						}
					}
					outStream.push(event);
				}
			} catch (error) {
				const errText = sanitizeFalErrorMessage(error instanceof Error ? error.message : String(error)) ?? "FAL stream error";
				const fallbackError: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: streamOptions?.signal?.aborted ? "aborted" : "error",
					errorMessage: errText,
					timestamp: Date.now(),
				};
				outStream.push({
					type: "error",
					reason: fallbackError.stopReason === "aborted" ? "aborted" : "error",
					error: fallbackError,
				});
			} finally {
				outStream.end();
			}
		})();

		return outStream;
	};

	const baseProvider = createProvider<"openai-responses">({
		id: FAL_PROVIDER_ID,
		name: FAL_PROVIDER_NAME,
		baseUrl: FAL_BASE_URL,
		auth: {
			apiKey: {
				name: "FAL API key",
				login: (interaction) => runFalApiKeyLogin(interaction),
				check: async ({ ctx, credential, signal }) => {
					const resolution = await resolveFalAuth({
						ctx,
						credential,
						configApiKeyEnv: stateManager.getEffectiveApiKeyEnv().envVar,
						rawStoredCredential: readStoredCredential(FAL_PROVIDER_ID, join(agentDir, "auth.json")),
						signal,
					});
					return resolution.ok ? { type: "api_key", source: resolution.source } : undefined;
				},
				resolve: async ({ ctx, credential, signal }) => {
					const resolution = await resolveFalAuth({
						ctx,
						credential,
						configApiKeyEnv: stateManager.getEffectiveApiKeyEnv().envVar,
						rawStoredCredential: readStoredCredential(FAL_PROVIDER_ID, join(agentDir, "auth.json")),
						signal,
					});
					if (!resolution.ok) return undefined;
					return {
						auth: {
							apiKey: resolution.apiKey,
							headers: resolution.headers,
						},
						...(resolution.env ? { env: resolution.env } : {}),
						source: resolution.source,
					};
				},
			},
		},
		models,
		api: {
			stream: (model, context, streamOptions) =>
				wrapStream(model as Model<"openai-responses">, context, streamOptions, false),
			streamSimple: (model, context, streamOptions) =>
				wrapStream(model as Model<"openai-responses">, context, streamOptions, true),
		},
	});

	const provider: Provider<"openai-responses"> = {
		...baseProvider,
		refreshModelsAuth: "configured",
		getModels: () => models,
		getAllModels: () => models,
		refreshModels: async (context: RefreshModelsContext) => {
			const catalogSettings = stateManager.getCatalogSettings();
			const includeStealth = catalogSettings.includeStealthModels === true;

			if (context.stored?.models && context.stored.models.length > 0) {
				const restored = context.stored.models
					.filter(
						(m): m is FalResponsesModel =>
							m.provider === FAL_PROVIDER_ID &&
							m.type !== "image" &&
							m.type !== "classifier" &&
							(includeStealth || !m.id.startsWith("stealth/")),
					)
					.map(enforceOfficialMaxTokens);
				if (restored.length > 0) {
					const ok = await context.publish({
						update: () => {
							usingFallbackOnly = false;
							rebuildDynamicModelSet(restored);
						},
					});
					if (!ok) return;
				}
			}

			if (!context.allowNetwork || context.signal.aborted) return;

			const refreshIntervalMs = catalogSettings.refreshIntervalMs ?? DEFAULT_CATALOG_REFRESH_INTERVAL_MS;
			const effectiveCheckedAt = context.stored?.checkedAt ?? lastCheckedAt;

			if (
				!context.force &&
				!usingFallbackOnly &&
				models.length > FALLBACK_CATALOG_ENTRIES.models.length &&
				effectiveCheckedAt > 0 &&
				Date.now() - effectiveCheckedAt < refreshIntervalMs
			) {
				return;
			}

			const fetched = await fetchCatalogFn(context.signal, REFRESH_TIMEOUT_MS, {
				includeMetaRouters: catalogSettings.includeMetaRouters,
				includeStealthModels: catalogSettings.includeStealthModels,
			});
			if (context.signal.aborted) return;

			const checkedAt = Date.now();
			const published = await context.publish({
				persist: { models: fetched.models, checkedAt },
				update: () => {
					lastCheckedAt = checkedAt;
					usingFallbackOnly = false;
					rebuildDynamicModelSet(fetched.models, fetched.metaById);
				},
			});

			if (published) {
				writeCatalogMetaCache(agentDir, metaById, checkedAt, fetched.models);
			}
		},
		stream: (model, context, streamOptions) => wrapStream(model, context, streamOptions, false),
		streamSimple: (model, context, streamOptions) => wrapStream(model, context, streamOptions, true),
	};

	return {
		provider,
		getModelMeta: (modelId) => metaById[modelId],
		ensureModel,
		getModelsSnapshot: () => models,
		isUsingFallbackOnly: () => usingFallbackOnly,
	};
}
