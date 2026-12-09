import type { Model, ModelThinkingLevel, ThinkingLevel } from "@earendil-works/pi-ai";

export const FAL_PROVIDER_ID = "fal";
export const FAL_PROVIDER_NAME = "FAL";
export const FAL_BASE_URL = "https://fal.run/openrouter/router/openai/v1";
export const FAL_DEFAULT_PROFILE_ID = "default";
export const FAL_CONFIG_ENTRY_TYPE = "fal-provider-config";
export const FAL_DEFAULT_MODEL_ID = "anthropic/claude-opus-5.5";

export type FalReasoningEffort =
	| "auto"
	| "off"
	| "none"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export type FalVerbosity = "low" | "medium" | "high" | "xhigh" | "max";
export type FalReasoningSummary = "auto" | "concise" | "detailed";
export type FalReasoningMode = "standard" | "pro";
export type FalReasoningContext = "auto" | "all_turns" | "current_turn";
export type FalServiceTier = "auto" | "default" | "fast" | "flex" | "priority" | "scale" | "ultrafast";

export interface FalProviderRouting {
	order?: string[];
	only?: string[];
	ignore?: string[];
	allow_fallbacks?: boolean;
	require_parameters?: boolean;
	data_collection?: "allow" | "deny";
	zdr?: boolean;
	enforce_distillable_text?: boolean;
	quantizations?: string[];
	sort?:
		| string
		| {
				by?: string;
				partition?: string | null;
		  };
	max_price?: {
		prompt?: string | number;
		completion?: string | number;
		image?: string | number;
		audio?: string | number;
		request?: string | number;
	};
	preferred_min_throughput?:
		| number
		| {
				p50?: number;
				p75?: number;
				p90?: number;
				p99?: number;
		  };
	preferred_max_latency?:
		| number
		| {
				p50?: number;
				p75?: number;
				p90?: number;
				p99?: number;
		  };
}

export interface FalRequestParams {
	serviceProvider?: string | string[];
	providerRouting?: FalProviderRouting;
	reasoningEffort?: FalReasoningEffort;
	reasoningSummary?: FalReasoningSummary;
	reasoningMaxTokens?: number;
	reasoningMode?: FalReasoningMode;
	reasoningContext?: FalReasoningContext;
	verbosity?: FalVerbosity;
	maxTokens?: number;
	temperature?: number;
	topP?: number;
	topK?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	seed?: number;
	serviceTier?: FalServiceTier;
	parallelToolCalls?: boolean;
	fallbackModels?: string[];
	extraParams?: Record<string, unknown>;
}

export interface FalProfileConfig extends FalRequestParams {
	name?: string;
	model: string;
	sticky?: boolean;
}

export interface FalCatalogSettings {
	refreshIntervalMs?: number;
	includeMetaRouters?: boolean;
	includeStealthModels?: boolean;
}

export interface FalConfigFile {
	apiKeyEnv?: string;
	defaultModel?: string;
	defaults?: FalRequestParams;
	modelOverrides?: Record<string, FalRequestParams>;
	profiles?: Record<string, FalProfileConfig>;
	catalog?: FalCatalogSettings;
}

export interface FalSessionOverride {
	reset?: boolean;
	defaultModel?: string;
	defaults?: FalRequestParams;
	modelOverrides?: Record<string, FalRequestParams>;
	profiles?: Record<string, FalProfileConfig>;
	deletedProfiles?: string[];
}

export interface FalModelMeta {
	id: string;
	name: string;
	contextLength: number;
	maxCompletionTokens: number | null;
	supportedParameters: string[];
	supportedEfforts: string[];
	reasoningMandatory: boolean;
	reasoningDefaultEnabled: boolean;
	defaultEffort?: string;
	inputModalities: string[];
	outputModalities: string[];
}

export interface FalEndpointInfo {
	name: string;
	providerName: string;
	tag: string;
	contextLength: number | null;
	maxCompletionTokens: number | null;
	promptPricePerMillion: number;
	completionPricePerMillion: number;
	uptime30m: number | null;
	latency30m: number | null;
	throughput30m: number | null;
	supportedParameters: string[];
}

export type FalResponsesModel = Model<"openai-responses">;

export const ALL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export const SIMPLE_THINKING_LEVELS: readonly ThinkingLevel[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
];
