import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelCost, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
	ALL_THINKING_LEVELS,
	FAL_BASE_URL,
	FAL_DEFAULT_MODEL_ID,
	FAL_PROVIDER_ID,
	type FalEndpointInfo,
	type FalModelMeta,
	type FalResponsesModel,
} from "./types.ts";

const UPSTREAM_CATALOG_URL = "https://openrouter.ai/api/v1/models";
const META_CACHE_FILENAME = "fal-catalog-meta.json";
export const CATALOG_CACHE_VERSION = 2;

const CURATED_PRIORITY_MODELS: readonly string[] = [
	FAL_DEFAULT_MODEL_ID,
	"anthropic/claude-sonnet-4.6",
	"openai/gpt-5.2-codex",
	"google/gemini-4-argon",
	"qwen/qwen4-35b-a3b",
];

export const DEFAULT_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const BOOTSTRAP_TIMEOUT_MS = 8_000;
export const REFRESH_TIMEOUT_MS = 12_000;
export const ENDPOINTS_TIMEOUT_MS = 8_000;
const ENDPOINTS_CACHE_TTL_MS = 60_000;

interface RawPricingOverride {
	min_prompt_tokens?: number;
	utc_start?: unknown;
	utc_end?: unknown;
	utc_days?: unknown;
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
}

interface RawPricing {
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
	overrides?: RawPricingOverride[];
}

export interface RawCatalogModel {
	id?: unknown;
	name?: unknown;
	context_length?: unknown;
	top_provider?: {
		context_length?: unknown;
		max_completion_tokens?: unknown;
	} | null;
	architecture?: {
		input_modalities?: unknown;
		output_modalities?: unknown;
	} | null;
	pricing?: RawPricing | null;
	supported_parameters?: unknown;
	endpoints?: unknown;
	reasoning?: {
		mandatory?: unknown;
		default_enabled?: unknown;
		supported_efforts?: unknown;
		default_effort?: unknown;
	} | null;
}

export interface ParsedCatalogResult {
	models: FalResponsesModel[];
	metaById: Record<string, FalModelMeta>;
}

interface MetaCacheFile {
	version?: number;
	checkedAt: number;
	metaById: Record<string, FalModelMeta>;
	models?: FalResponsesModel[];
}

function perMillion(value: string | undefined, fallback: number): number {
	const parsed = Number.parseFloat(value ?? "");
	return Number.isFinite(parsed) && parsed >= 0 ? Number((parsed * 1_000_000).toFixed(6)) : fallback;
}

export function openRouterPricingToModelCost(pricing: RawPricing | null | undefined): ModelCost {
	const base = {
		input: perMillion(pricing?.prompt, 0),
		output: perMillion(pricing?.completion, 0),
		cacheRead: perMillion(pricing?.input_cache_read, 0),
		cacheWrite: perMillion(pricing?.input_cache_write, 0),
	};
	const tiers = (pricing?.overrides ?? []).flatMap((override) => {
		if (
			typeof override.min_prompt_tokens !== "number" ||
			override.utc_start !== undefined ||
			override.utc_end !== undefined ||
			override.utc_days !== undefined
		) {
			return [];
		}
		return [
			{
				inputTokensAbove: override.min_prompt_tokens,
				input: perMillion(override.prompt, base.input),
				output: perMillion(override.completion, base.output),
				cacheRead: perMillion(override.input_cache_read, base.cacheRead),
				cacheWrite: perMillion(override.input_cache_write, base.cacheWrite),
			},
		];
	});
	return tiers.length > 0 ? { ...base, tiers } : base;
}

function sanitizeDisplayName(rawName: unknown, fallbackId: string): string {
	if (typeof rawName !== "string" || rawName.trim().length === 0) return fallbackId;
	return rawName.replace(/^OpenRouter:\s*/i, "").replace(/^OpenRouter\s+/i, "").trim() || fallbackId;
}

function toStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function positiveIntOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

export function buildThinkingLevelMap(raw: RawCatalogModel): {
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	supportedEfforts: string[];
	reasoningMandatory: boolean;
	reasoningDefaultEnabled: boolean;
	defaultEffort?: string;
} {
	const supportedParams = toStringArray(raw.supported_parameters);
	const supportedEfforts = toStringArray(raw.reasoning?.supported_efforts);
	const reasoningMandatory = raw.reasoning?.mandatory === true;
	const reasoningDefaultEnabled = raw.reasoning?.default_enabled === true;
	const defaultEffort = typeof raw.reasoning?.default_effort === "string" ? raw.reasoning.default_effort : undefined;

	if (supportedEfforts.length > 0) {
		const map: ThinkingLevelMap = {};
		for (const level of ALL_THINKING_LEVELS) {
			if (level === "off") {
				if (reasoningMandatory) {
					map.off = null;
				} else if (supportedEfforts.includes("none")) {
					map.off = "none";
				}
				continue;
			}
			map[level] = supportedEfforts.includes(level) ? level : null;
		}
		return {
			reasoning: true,
			thinkingLevelMap: map,
			supportedEfforts,
			reasoningMandatory,
			reasoningDefaultEnabled,
			defaultEffort,
		};
	}

	if (
		reasoningMandatory ||
		reasoningDefaultEnabled ||
		supportedParams.includes("reasoning") ||
		supportedParams.includes("reasoning_effort")
	) {
		const map: ThinkingLevelMap = {
			off: reasoningMandatory ? null : "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		};
		return {
			reasoning: true,
			thinkingLevelMap: map,
			supportedEfforts: reasoningMandatory ? ["low", "medium", "high"] : ["none", "low", "medium", "high"],
			reasoningMandatory,
			reasoningDefaultEnabled,
			defaultEffort,
		};
	}

	return {
		reasoning: false,
		supportedEfforts: [],
		reasoningMandatory: false,
		reasoningDefaultEnabled: false,
	};
}

export function toFalCatalogEntry(raw: RawCatalogModel): { model: FalResponsesModel; meta: FalModelMeta } | undefined {
	if (typeof raw.id !== "string" || raw.id.trim().length === 0) return undefined;
	const id = raw.id.trim();
	const name = sanitizeDisplayName(raw.name, id);
	const officialContextLength =
		positiveIntOrNull(raw.context_length) ?? positiveIntOrNull(raw.top_provider?.context_length) ?? 128_000;
	const maxCompletionTokens = positiveIntOrNull(raw.top_provider?.max_completion_tokens);
	const inputModalities = toStringArray(raw.architecture?.input_modalities);
	const outputModalities = toStringArray(raw.architecture?.output_modalities);
	const supportedParameters = toStringArray(raw.supported_parameters);
	const thinking = buildThinkingLevelMap(raw);

	const model: FalResponsesModel = {
		type: "chat",
		id,
		name,
		api: "openai-responses",
		provider: FAL_PROVIDER_ID,
		baseUrl: FAL_BASE_URL,
		reasoning: thinking.reasoning,
		...(thinking.thinkingLevelMap ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
		input: inputModalities.includes("image") ? ["text", "image"] : ["text"],
		cost: openRouterPricingToModelCost(raw.pricing),
		// Requirement: always use the announced official context length as model's default max tokens.
		contextWindow: officialContextLength,
		maxTokens: officialContextLength,
		compat: {
			sessionAffinityFormat: "openrouter",
			supportsLongCacheRetention: false,
			supportsDeveloperRole: id.startsWith("openai/"),
			supportsMidConvoSystemMessages: false,
			supportsMaxOutputTokens: true,
		},
	};

	const meta: FalModelMeta = {
		id,
		name,
		contextLength: officialContextLength,
		maxCompletionTokens,
		supportedParameters,
		supportedEfforts: thinking.supportedEfforts,
		reasoningMandatory: thinking.reasoningMandatory,
		reasoningDefaultEnabled: thinking.reasoningDefaultEnabled,
		defaultEffort: thinking.defaultEffort,
		inputModalities: inputModalities.length > 0 ? inputModalities : ["text"],
		outputModalities: outputModalities.length > 0 ? outputModalities : ["text"],
	};

	return { model, meta };
}

export function parseCatalogResponse(
	payload: unknown,
	options?: { includeMetaRouters?: boolean; includeStealthModels?: boolean },
): ParsedCatalogResult {
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("data" in payload) ||
		!Array.isArray((payload as { data?: unknown }).data)
	) {
		throw new Error("FAL catalog response did not contain a valid model list.");
	}

	const includeMetaRouters = options?.includeMetaRouters === true;
	const includeStealthModels = options?.includeStealthModels === true;
	const seen = new Set<string>();
	const models: FalResponsesModel[] = [];
	const metaById: Record<string, FalModelMeta> = {};

	for (const rawEntry of (payload as { data: RawCatalogModel[] }).data) {
		if (!rawEntry || typeof rawEntry !== "object" || typeof rawEntry.id !== "string") continue;
		const id = rawEntry.id.trim();
		if (!id || seen.has(id)) continue;
		if (id.endsWith(":batch")) continue;
		if (!includeMetaRouters && id.startsWith("openrouter/")) continue;
		if (!includeStealthModels && id.startsWith("stealth/")) continue;

		const endpoints = toStringArray(rawEntry.endpoints);
		const outputModalities = toStringArray(rawEntry.architecture?.output_modalities);
		if (endpoints.length > 0) {
			if (!endpoints.includes("/api/v1/responses")) continue;
		} else if (outputModalities.length > 0 && !outputModalities.includes("text")) {
			continue;
		}

		const converted = toFalCatalogEntry(rawEntry);
		if (!converted) continue;
		seen.add(id);
		models.push(converted.model);
		metaById[id] = converted.meta;
	}

	return { models: prioritizeFalModels(models), metaById };
}

export async function fetchLiveCatalog(
	signal: AbortSignal,
	timeoutMs: number,
	options?: { includeMetaRouters?: boolean; includeStealthModels?: boolean },
): Promise<ParsedCatalogResult> {
	const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const response = await fetch(UPSTREAM_CATALOG_URL, {
		headers: { Accept: "application/json" },
		signal: combinedSignal,
	});
	if (!response.ok) {
		throw new Error(`FAL model catalog request failed with HTTP ${response.status}.`);
	}
	const json = await response.json();
	return parseCatalogResponse(json, options);
}

const endpointsCache = new Map<string, { fetchedAt: number; endpoints: FalEndpointInfo[] }>();

export function clearEndpointsCache(): void {
	endpointsCache.clear();
}

export async function fetchModelEndpoints(
	modelId: string,
	signal?: AbortSignal,
): Promise<FalEndpointInfo[]> {
	const cached = endpointsCache.get(modelId);
	if (cached && Date.now() - cached.fetchedAt < ENDPOINTS_CACHE_TTL_MS) {
		return cached.endpoints;
	}

	const encodedPath = modelId
		.split("/")
		.map((part) => encodeURIComponent(part))
		.join("/");
	const url = `${UPSTREAM_CATALOG_URL}/${encodedPath}/endpoints`;
	const timeoutSignal = AbortSignal.timeout(ENDPOINTS_TIMEOUT_MS);
	const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const response = await fetch(url, {
		headers: { Accept: "application/json" },
		signal: combinedSignal,
	});
	if (!response.ok) {
		throw new Error(`FAL provider endpoint lookup failed with HTTP ${response.status} for ${modelId}.`);
	}

	const payload = (await response.json()) as {
		data?: {
			endpoints?: Array<{
				name?: unknown;
				provider_name?: unknown;
				tag?: unknown;
				context_length?: unknown;
				max_completion_tokens?: unknown;
				pricing?: RawPricing | null;
				uptime_last_30m?: unknown;
				latency_last_30m?: unknown;
				throughput_last_30m?: unknown;
				supported_parameters?: unknown;
			}>;
		};
	};

	const rawEndpoints = payload?.data?.endpoints;
	if (!Array.isArray(rawEndpoints)) return [];

	const endpoints: FalEndpointInfo[] = rawEndpoints
		.map((ep) => ({
			name: typeof ep.name === "string" ? ep.name : "",
			providerName: typeof ep.provider_name === "string" ? ep.provider_name : "Unknown",
			tag: typeof ep.tag === "string" ? ep.tag : "",
			contextLength: positiveIntOrNull(ep.context_length),
			maxCompletionTokens: positiveIntOrNull(ep.max_completion_tokens),
			promptPricePerMillion: perMillion(ep.pricing?.prompt, 0),
			completionPricePerMillion: perMillion(ep.pricing?.completion, 0),
			uptime30m: typeof ep.uptime_last_30m === "number" ? ep.uptime_last_30m : null,
			latency30m: typeof ep.latency_last_30m === "number" ? ep.latency_last_30m : null,
			throughput30m: typeof ep.throughput_last_30m === "number" ? ep.throughput_last_30m : null,
			supportedParameters: toStringArray(ep.supported_parameters),
		}))
		.filter((ep) => ep.tag.length > 0 || ep.providerName.length > 0);

	endpointsCache.set(modelId, { fetchedAt: Date.now(), endpoints });
	return endpoints;
}

export function prioritizeFalModels(
	models: readonly FalResponsesModel[],
	preferredDefaultId?: string,
): FalResponsesModel[] {
	const deduped = new Map<string, FalResponsesModel>();
	for (const model of models) {
		if (model && typeof model.id === "string" && !deduped.has(model.id)) {
			deduped.set(model.id, model);
		}
	}

	const ordered: FalResponsesModel[] = [];
	const take = (id: string | undefined) => {
		if (!id) return;
		const model = deduped.get(id);
		if (!model) return;
		deduped.delete(id);
		ordered.push(model);
	};

	take(preferredDefaultId?.trim());
	for (const curatedId of CURATED_PRIORITY_MODELS) {
		take(curatedId);
	}

	const freeModels: FalResponsesModel[] = [];
	for (const model of deduped.values()) {
		if (model.id.endsWith(":free")) {
			freeModels.push(model);
		} else {
			ordered.push(model);
		}
	}
	ordered.push(...freeModels);
	return ordered;
}

export function enforceOfficialMaxTokens(model: FalResponsesModel): FalResponsesModel {
	if (model.contextWindow > 0 && model.maxTokens !== model.contextWindow) {
		return { ...model, maxTokens: model.contextWindow };
	}
	return model;
}

export function readCachedCatalog(
	agentDir: string,
	options?: { includeStealthModels?: boolean },
): {
	models: FalResponsesModel[];
	metaById: Record<string, FalModelMeta>;
	checkedAt: number;
} {
	const includeStealthModels = options?.includeStealthModels === true;
	const keepCachedModel = (m: FalResponsesModel | undefined): m is FalResponsesModel =>
		Boolean(
			m &&
				m.provider === FAL_PROVIDER_ID &&
				typeof m.id === "string" &&
				(includeStealthModels || !m.id.startsWith("stealth/")),
		);

	let storeModels: FalResponsesModel[] = [];
	let storeCheckedAt = 0;
	try {
		const storePath = join(agentDir, "models-store.json");
		if (existsSync(storePath)) {
			const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Record<
				string,
				{ models?: FalResponsesModel[]; checkedAt?: number }
			>;
			const falEntry = parsed?.[FAL_PROVIDER_ID];
			if (falEntry && Array.isArray(falEntry.models)) {
				storeModels = falEntry.models.filter(keepCachedModel).map(enforceOfficialMaxTokens);
			}
			if (typeof falEntry?.checkedAt === "number") {
				storeCheckedAt = falEntry.checkedAt;
			}
		}
	} catch {
		// Ignore corrupted store read; refreshModels will recover cleanly.
	}

	let metaById: Record<string, FalModelMeta> = {};
	let metaModels: FalResponsesModel[] = [];
	let metaCheckedAt = 0;
	let rawMetaCheckedAt = 0;
	let hasMetaFile = false;
	let metaVersionMatches = false;
	try {
		const metaPath = join(agentDir, META_CACHE_FILENAME);
		if (existsSync(metaPath)) {
			hasMetaFile = true;
			const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<MetaCacheFile>;
			if (parsed.metaById && typeof parsed.metaById === "object") {
				metaById = parsed.metaById;
			}
			if (Array.isArray(parsed.models)) {
				metaModels = parsed.models.filter(keepCachedModel).map(enforceOfficialMaxTokens);
			}
			if (typeof parsed.checkedAt === "number") {
				rawMetaCheckedAt = parsed.checkedAt;
			}
			metaVersionMatches = parsed.version === CATALOG_CACHE_VERSION;
			if (metaVersionMatches) {
				metaCheckedAt = rawMetaCheckedAt;
			}
		}
	} catch {
		// Ignore corrupted meta cache.
	}

	const models = storeModels.length > 0 ? storeModels : metaModels;
	const checkedAt =
		hasMetaFile && !metaVersionMatches && storeCheckedAt <= rawMetaCheckedAt
			? 0
			: Math.max(storeCheckedAt, metaCheckedAt);
	return { models, metaById, checkedAt };
}

export function writeCatalogMetaCache(
	agentDir: string,
	metaById: Record<string, FalModelMeta>,
	checkedAt: number,
	models?: FalResponsesModel[],
): void {
	try {
		const metaPath = join(agentDir, META_CACHE_FILENAME);
		mkdirSync(dirname(metaPath), { recursive: true });
		const payload: MetaCacheFile = {
			version: CATALOG_CACHE_VERSION,
			checkedAt,
			metaById,
			...(models ? { models } : {}),
		};
		const tmpPath = `${metaPath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
		renameSync(tmpPath, metaPath);
	} catch {
		// Best-effort cache write.
	}
}

export function synthesizeCustomModel(modelId: string, existingMeta?: FalModelMeta): FalResponsesModel {
	const officialContextLength = existingMeta?.contextLength && existingMeta.contextLength > 0 ? existingMeta.contextLength : 128_000;
	return {
		type: "chat",
		id: modelId,
		name: existingMeta?.name ?? modelId,
		api: "openai-responses",
		provider: FAL_PROVIDER_ID,
		baseUrl: FAL_BASE_URL,
		reasoning: existingMeta ? existingMeta.supportedEfforts.length > 0 : true,
		input: existingMeta?.inputModalities.includes("image") ? ["text", "image"] : ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: officialContextLength,
		maxTokens: officialContextLength,
		compat: {
			sessionAffinityFormat: "openrouter",
			supportsLongCacheRetention: false,
			supportsDeveloperRole: modelId.startsWith("openai/"),
			supportsMidConvoSystemMessages: false,
			supportsMaxOutputTokens: true,
		},
	};
}

export const FALLBACK_CATALOG_ENTRIES: ParsedCatalogResult = parseCatalogResponse({
	data: [
		{
			id: "anthropic/claude-opus-5.5",
			name: "Anthropic: Claude Opus 5.5",
			context_length: 1000000,
			top_provider: { context_length: 1000000, max_completion_tokens: 128000 },
			architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
			pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002", input_cache_write: "0.000005" },
			supported_parameters: ["include_reasoning", "max_completion_tokens", "max_tokens", "reasoning", "reasoning_effort", "response_format", "stop", "structured_outputs", "tool_choice", "tools", "verbosity"],
			endpoints: ["/api/v1/responses"],
			reasoning: { mandatory: true, supported_efforts: ["max", "xhigh", "high", "medium", "low"], default_effort: "high" },
		},
		{
			id: "qwen/qwen4-35b-a3b",
			name: "Qwen: Qwen4 35B A3B",
			context_length: 1048576,
			top_provider: { context_length: 1048576, max_completion_tokens: 65536 },
			architecture: { input_modalities: ["text", "image", "video"], output_modalities: ["text"] },
			pricing: { prompt: "0.00000006", completion: "0.00000036", input_cache_read: "0.000000003" },
			supported_parameters: ["max_output_tokens", "reasoning", "reasoning_effort", "temperature", "top_p", "top_k", "tools", "tool_choice"],
			endpoints: ["/api/v1/responses"],
			reasoning: { mandatory: false, default_enabled: true, supported_efforts: ["xhigh", "high", "low", "none"], default_effort: "high" },
		},
		{
			id: "anthropic/claude-sonnet-4.6",
			name: "Anthropic: Claude Sonnet 4.6",
			context_length: 1000000,
			top_provider: { context_length: 1000000, max_completion_tokens: 128000 },
			architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
			pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" },
			supported_parameters: ["max_output_tokens", "reasoning", "reasoning_effort", "verbosity", "temperature", "top_p", "tools", "tool_choice"],
			endpoints: ["/api/v1/responses"],
			reasoning: { mandatory: false, supported_efforts: ["max", "high", "medium", "low", "none"], default_effort: "medium" },
		},
		{
			id: "openai/gpt-5.2-codex",
			name: "OpenAI: GPT-5.2-Codex",
			context_length: 400000,
			top_provider: { context_length: 400000, max_completion_tokens: 128000 },
			architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
			pricing: { prompt: "0.00000175", completion: "0.000014", input_cache_read: "0.000000175" },
			supported_parameters: ["max_output_tokens", "reasoning", "reasoning_effort", "verbosity", "seed", "tools", "tool_choice"],
			endpoints: ["/api/v1/responses"],
			reasoning: { mandatory: true, supported_efforts: ["xhigh", "high", "medium", "low"], default_effort: "medium" },
		},
		{
			id: "google/gemini-4-argon",
			name: "Google: Gemini 4 Argon",
			context_length: 1048576,
			top_provider: { context_length: 1048576, max_completion_tokens: 943718 },
			architecture: { input_modalities: ["text", "image", "audio", "video", "file"], output_modalities: ["text"] },
			pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002", input_cache_write: "0.000000375" },
			supported_parameters: ["max_tokens", "reasoning", "reasoning_effort", "temperature", "top_p", "seed", "tools", "tool_choice"],
			endpoints: ["/api/v1/responses"],
			reasoning: { mandatory: true, supported_efforts: ["high", "medium", "low"], default_effort: "medium" },
		},
	],
});
