import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { inspectFalAuthStatus, normalizeEnvVarName } from "./auth.ts";
import { fetchModelEndpoints } from "./catalog.ts";
import {
	formatStatusBadge,
	formatTokenCompact,
	getGlobalConfigPath,
	normalizeSlugList,
	saveGlobalConfig,
	type FalStateManager,
} from "./config.ts";
import type { FalProviderHandle } from "./provider.ts";
import {
	FAL_CONFIG_ENTRY_TYPE,
	FAL_DEFAULT_PROFILE_ID,
	FAL_PROVIDER_ID,
	type FalReasoningContext,
	type FalReasoningEffort,
	type FalReasoningMode,
	type FalReasoningSummary,
	type FalServiceTier,
	type FalSessionOverride,
	type FalVerbosity,
} from "./types.ts";

const SUBCOMMANDS = [
	{ value: "status", description: "Show current FAL model, auth, parameters, and routing status" },
	{ value: "api-key", description: "Configure FAL API key env var or view Pi auth.json instructions" },
	{ value: "model", description: "Select or configure the active FAL model" },
	{ value: "provider", description: "Configure upstream service provider routing" },
	{ value: "reasoning", description: "Configure reasoning effort" },
	{ value: "verbosity", description: "Configure response verbosity" },
	{ value: "max-tokens", description: "Set max output tokens or revert to official context length" },
	{ value: "param", description: "Set advanced sampling, reasoning, or routing parameters" },
	{ value: "profile", description: "Manage named FAL virtual model profiles" },
	{ value: "refresh", description: "Refresh the live FAL model catalog" },
	{ value: "save", description: "Persist current session overrides to global config" },
	{ value: "reset", description: "Reset session or all FAL configuration" },
];

const REASONING_LEVELS: readonly FalReasoningEffort[] = [
	"auto",
	"off",
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const VERBOSITY_LEVELS = ["default", "low", "medium", "high", "xhigh", "max"] as const;

const PARAM_KEYS = [
	"temperature",
	"top_p",
	"top_k",
	"frequency_penalty",
	"presence_penalty",
	"seed",
	"service_tier",
	"reasoning_summary",
	"reasoning_max_tokens",
	"reasoning_mode",
	"reasoning_context",
	"allow_fallbacks",
	"require_parameters",
	"zdr",
	"data_collection",
	"parallel_tool_calls",
	"quantizations",
	"fallback_models",
] as const;

export function isVirtualModel(model: { api: string }): boolean {
	return model.api === "pi-virtual";
}

export function updateFalStatusBar(
	ctx: ExtensionContext,
	stateManager: FalStateManager,
	falHandle: FalProviderHandle,
): void {
	if (!ctx.hasUI) return;
	if (!ctx.model || ctx.model.provider !== FAL_PROVIDER_ID) {
		ctx.ui.setStatus("fal", undefined);
		return;
	}
	const virtual = isVirtualModel(ctx.model);
	const profileId = virtual ? ctx.model.id : undefined;
	const targetModelId = virtual
		? stateManager.getTargetModelIdForProfile(profileId!, falHandle.getModelsSnapshot())
		: ctx.model.id;
	const effective = stateManager.resolveEffectiveParams(targetModelId, profileId);
	const badge = formatStatusBadge(
		targetModelId,
		profileId,
		effective,
		falHandle.getModelMeta(targetModelId),
	);
	ctx.ui.setStatus("fal", badge);
}

function resolveActiveFalContext(
	ctx: ExtensionContext,
	stateManager: FalStateManager,
	falHandle: FalProviderHandle,
): { profileId?: string; targetModelId: string; isVirtual: boolean; isFalActive: boolean } {
	const models = falHandle.getModelsSnapshot();
	if (ctx.model?.provider === FAL_PROVIDER_ID) {
		if (isVirtualModel(ctx.model)) {
			const profileId = ctx.model.id;
			return {
				profileId,
				targetModelId: stateManager.getTargetModelIdForProfile(profileId, models),
				isVirtual: true,
				isFalActive: true,
			};
		}
		return {
			targetModelId: ctx.model.id,
			isVirtual: false,
			isFalActive: true,
		};
	}
	return {
		targetModelId: stateManager.getDefaultModelId(models),
		isVirtual: false,
		isFalActive: false,
	};
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	} else {
		console.log(message);
	}
}

export function registerFalCommand(
	pi: ExtensionAPI,
	stateManager: FalStateManager,
	falHandle: FalProviderHandle,
	syncVirtualProfiles: (ctx?: ExtensionContext) => string[],
	agentDir: string = getAgentDir(),
): void {
	const appendOverride = (ctx: ExtensionContext, patch: FalSessionOverride): void => {
		pi.appendEntry(FAL_CONFIG_ENTRY_TYPE, patch);
		// Keep in-memory session state synchronized immediately for the active branch.
		const current = stateManager.getSessionOverride();
		if (patch.reset) {
			stateManager.setSessionOverride({});
		} else {
			const fakeBranch = [
				{
					type: "custom" as const,
					id: "prev",
					parentId: null,
					timestamp: "",
					customType: FAL_CONFIG_ENTRY_TYPE,
					data: current,
				},
				{
					type: "custom" as const,
					id: "next",
					parentId: "prev",
					timestamp: "",
					customType: FAL_CONFIG_ENTRY_TYPE,
					data: patch,
				},
			];
			stateManager.reconstructFromBranch(fakeBranch);
		}
		syncVirtualProfiles(ctx);
		updateFalStatusBar(ctx, stateManager, falHandle);
	};

	const setDefaultsPatch = (ctx: ExtensionContext, defaultsPatch: Record<string, unknown>): void => {
		appendOverride(ctx, { defaults: defaultsPatch as FalSessionOverride["defaults"] });
	};

	const formatStatusText = async (ctx: ExtensionContext): Promise<string> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		const model = falHandle.ensureModel(active.targetModelId);
		const meta = falHandle.getModelMeta(active.targetModelId);
		const effective = stateManager.resolveEffectiveParams(active.targetModelId, active.profileId);
		const authReport = await inspectFalAuthStatus({ stateManager, agentDir });
		const profiles = stateManager.getProfiles(falHandle.getModelsSnapshot());

		const lines = [
			`FAL Provider Status:`,
			`  Active selection: ${active.isFalActive ? (active.isVirtual ? `fal/${active.profileId} -> ${active.targetModelId}` : `fal/${active.targetModelId}`) : `(not selected; default target: ${active.targetModelId})`}`,
			`  Auth: ${authReport.summary}`,
			...authReport.warnings.map((w) => `  Auth note: ${w}`),
			`  Context window: ${model.contextWindow.toLocaleString()} (${formatTokenCompact(model.contextWindow)})`,
			`  Max tokens: ${effective.maxTokens !== undefined ? `${effective.maxTokens.toLocaleString()} (override)` : `${model.maxTokens.toLocaleString()} (official context length)`}`,
			`  Reasoning effort: ${effective.reasoningEffort ?? "auto"}${meta?.supportedEfforts.length ? ` [supported: ${meta.supportedEfforts.join(", ")}${meta.reasoningMandatory ? ", mandatory" : ""}]` : ""}`,
			`  Verbosity: ${effective.verbosity ?? "default"}${meta && !meta.supportedParameters.includes("verbosity") ? " (model does not advertise verbosity)" : ""}`,
		];

		if (effective.serviceProvider) {
			lines.push(`  Service provider: ${Array.isArray(effective.serviceProvider) ? effective.serviceProvider.join(", ") : effective.serviceProvider}`);
		}
		if (effective.providerRouting) {
			lines.push(`  Provider routing: ${JSON.stringify(effective.providerRouting)}`);
		}
		const extras: string[] = [];
		if (effective.temperature !== undefined) extras.push(`temperature=${effective.temperature}`);
		if (effective.topP !== undefined) extras.push(`top_p=${effective.topP}`);
		if (effective.topK !== undefined) extras.push(`top_k=${effective.topK}`);
		if (effective.frequencyPenalty !== undefined) extras.push(`frequency_penalty=${effective.frequencyPenalty}`);
		if (effective.presencePenalty !== undefined) extras.push(`presence_penalty=${effective.presencePenalty}`);
		if (effective.seed !== undefined) extras.push(`seed=${effective.seed}`);
		if (effective.serviceTier !== undefined) extras.push(`service_tier=${effective.serviceTier}`);
		if (effective.reasoningSummary !== undefined) extras.push(`reasoning_summary=${effective.reasoningSummary}`);
		if (effective.reasoningMaxTokens !== undefined) extras.push(`reasoning_max_tokens=${effective.reasoningMaxTokens}`);
		if (effective.reasoningMode !== undefined) extras.push(`reasoning_mode=${effective.reasoningMode}`);
		if (effective.reasoningContext !== undefined) extras.push(`reasoning_context=${effective.reasoningContext}`);
		if (effective.parallelToolCalls !== undefined) extras.push(`parallel_tool_calls=${effective.parallelToolCalls}`);
		if (effective.fallbackModels?.length) extras.push(`fallback_models=${effective.fallbackModels.join(",")}`);
		if (extras.length > 0) {
			lines.push(`  Parameters: ${extras.join(", ")}`);
		}
		lines.push(
			`  Virtual profiles: ${Object.entries(profiles)
				.map(([id, p]) => `${id}->${p.model}`)
				.join(", ")}`,
		);
		lines.push(`  Catalog models: ${falHandle.getModelsSnapshot().length}${falHandle.isUsingFallbackOnly() ? " (offline fallback)" : ""}`);
		return lines.join("\n");
	};

	const handleModelSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		let chosenId = rest.trim();

		if (!chosenId) {
			if (!ctx.hasUI) {
				notify(ctx, `Current FAL target model: ${active.targetModelId}`);
				return;
			}
			const query = await ctx.ui.input("Search FAL model ID (or leave empty for top models):", active.targetModelId);
			if (query === undefined) return;
			const trimmedQuery = query.trim().toLowerCase();
			const catalog = falHandle.getModelsSnapshot();
			const matches = trimmedQuery
				? catalog.filter(
						(m) => m.id.toLowerCase().includes(trimmedQuery) || m.name.toLowerCase().includes(trimmedQuery),
				  )
				: catalog;
			const options = matches.slice(0, 25).map((m) => `${m.id} (${formatTokenCompact(m.contextWindow)})`);
			if (trimmedQuery && !matches.some((m) => m.id.toLowerCase() === trimmedQuery)) {
				options.unshift(`Use custom ID: ${query.trim()}`);
			}
			if (options.length === 0) {
				notify(ctx, `No matching FAL models for "${query.trim()}".`, "warning");
				return;
			}
			const picked = await ctx.ui.select("Select FAL target model:", options);
			if (!picked) return;
			if (picked.startsWith("Use custom ID: ")) {
				chosenId = picked.slice("Use custom ID: ".length).trim();
			} else {
				chosenId = picked.split(" (")[0]!.trim();
			}
		}

		if (!chosenId) return;
		const model = falHandle.ensureModel(chosenId);

		if (active.isVirtual && active.profileId && active.profileId !== FAL_DEFAULT_PROFILE_ID) {
			appendOverride(ctx, {
				profiles: {
					[active.profileId]: { model: model.id },
				},
			});
			notify(ctx, `FAL profile "${active.profileId}" target model set to ${model.id} (max tokens: ${formatTokenCompact(model.maxTokens)}).`);
		} else {
			appendOverride(ctx, { defaultModel: model.id });
			if (active.isFalActive && !active.isVirtual) {
				const switched = await pi.setModel(model);
				if (!switched) {
					notify(ctx, `FAL target model set to ${model.id}, but FAL credentials are not configured.`, "warning");
					return;
				}
			}
			notify(ctx, `FAL target model set to ${model.id} (context/max tokens: ${formatTokenCompact(model.maxTokens)}).`);
		}
	};

	const handleProviderSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		const trimmed = rest.trim();

		if (!trimmed) {
			if (!ctx.hasUI) {
				const eff = stateManager.resolveEffectiveParams(active.targetModelId, active.profileId);
				notify(ctx, `FAL service provider: ${eff.serviceProvider ?? JSON.stringify(eff.providerRouting ?? "auto")}`);
				return;
			}
			let endpointChoices: string[] = [];
			try {
				const endpoints = await fetchModelEndpoints(active.targetModelId);
				endpointChoices = endpoints.map((ep) => {
					const ctxStr = ep.contextLength ? formatTokenCompact(ep.contextLength) : "?";
					const priceStr = `$${ep.promptPricePerMillion}/$${ep.completionPricePerMillion}`;
					const upStr = ep.uptime30m !== null ? `${ep.uptime30m.toFixed(1)}% up` : "";
					const latStr = ep.latency30m !== null ? `${Math.round(ep.latency30m)}ms` : "";
					const details = [ctxStr, priceStr, upStr, latStr].filter(Boolean).join(" · ");
					return `only:${ep.tag} — ${ep.providerName} (${details})`;
				});
			} catch {
				// Live endpoint discovery failed; fall back to manual options.
			}

			const choices = [
				"auto — let FAL select the best provider automatically",
				...endpointChoices,
				"sort:price — prioritize lowest price",
				"sort:throughput — prioritize highest throughput",
				"sort:latency — prioritize lowest latency",
				"custom — enter provider slug(s) manually",
			];

			const picked = await ctx.ui.select(`Upstream service provider for ${active.targetModelId}:`, choices);
			if (!picked) return;

			if (picked.startsWith("auto")) {
				setDefaultsPatch(ctx, { serviceProvider: null, providerRouting: null });
				notify(ctx, "FAL upstream service provider reset to auto.");
				return;
			}
			if (picked.startsWith("sort:")) {
				const sortMode = picked.split(" ")[0]!.slice("sort:".length);
				setDefaultsPatch(ctx, {
					serviceProvider: null,
					providerRouting: { sort: sortMode },
				});
				notify(ctx, `FAL provider sorting set to "${sortMode}".`);
				return;
			}
			if (picked.startsWith("custom")) {
				const raw = await ctx.ui.input("Enter provider slug(s) (comma-separated, e.g. anthropic,bedrock):", "");
				if (!raw) return;
				const slugs = normalizeSlugList(raw);
				if (slugs.length === 0) return;
				setDefaultsPatch(ctx, { serviceProvider: slugs, providerRouting: null });
				notify(ctx, `FAL service provider set to ${slugs.join(", ")}.`);
				return;
			}
			if (picked.startsWith("only:")) {
				const tag = picked.split(" — ")[0]!.slice("only:".length).trim();
				setDefaultsPatch(ctx, {
					serviceProvider: null,
					providerRouting: { only: [tag], allow_fallbacks: false },
				});
				notify(ctx, `FAL pinned service provider to "${tag}" (fallbacks disabled).`);
				return;
			}
			return;
		}

		const parts = trimmed.split(/\s+/);
		const action = parts[0]!.toLowerCase();
		const value = parts.slice(1).join(" ").trim();

		if (action === "auto" || action === "clear" || action === "default") {
			setDefaultsPatch(ctx, { serviceProvider: null, providerRouting: null });
			notify(ctx, "FAL service provider routing cleared (auto).");
			return;
		}
		if (action === "only") {
			const slugs = normalizeSlugList(value);
			if (slugs.length === 0) {
				notify(ctx, "Usage: /fal provider only <slug1,slug2>", "warning");
				return;
			}
			setDefaultsPatch(ctx, {
				serviceProvider: null,
				providerRouting: { only: slugs, order: null, allow_fallbacks: false },
			});
			notify(ctx, `FAL pinned service provider(s): ${slugs.join(", ")}.`);
			return;
		}
		if (action === "order") {
			const slugs = normalizeSlugList(value);
			if (slugs.length === 0) {
				notify(ctx, "Usage: /fal provider order <slug1,slug2>", "warning");
				return;
			}
			setDefaultsPatch(ctx, {
				serviceProvider: null,
				providerRouting: { order: slugs, only: null, allow_fallbacks: true },
			});
			notify(ctx, `FAL provider priority order: ${slugs.join(" -> ")}.`);
			return;
		}
		if (action === "ignore") {
			const slugs = normalizeSlugList(value);
			if (slugs.length === 0) {
				notify(ctx, "Usage: /fal provider ignore <slug1,slug2>", "warning");
				return;
			}
			setDefaultsPatch(ctx, { providerRouting: { ignore: slugs } });
			notify(ctx, `FAL ignored provider(s): ${slugs.join(", ")}.`);
			return;
		}
		if (action === "sort") {
			if (!["price", "throughput", "latency"].includes(value)) {
				notify(ctx, "Usage: /fal provider sort <price|throughput|latency>", "warning");
				return;
			}
			setDefaultsPatch(ctx, { providerRouting: { sort: value } });
			notify(ctx, `FAL provider sort set to ${value}.`);
			return;
		}

		const slugs = normalizeSlugList(trimmed);
		setDefaultsPatch(ctx, { serviceProvider: slugs.length === 1 ? slugs[0] : slugs, providerRouting: null });
		notify(ctx, `FAL preferred service provider(s): ${slugs.join(", ")}.`);
	};

	const handleReasoningSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		const meta = falHandle.getModelMeta(active.targetModelId);
		let level = rest.trim().toLowerCase() as FalReasoningEffort;

		if (!level) {
			if (!ctx.hasUI) {
				const eff = stateManager.resolveEffectiveParams(active.targetModelId, active.profileId);
				notify(ctx, `Current reasoning effort: ${eff.reasoningEffort ?? "auto"}`);
				return;
			}
			const supported = meta?.supportedEfforts.length
				? ["auto", ...meta.supportedEfforts.filter((e) => e !== "none" || !meta.reasoningMandatory)]
				: [...REASONING_LEVELS];
			if (!meta?.reasoningMandatory && !supported.includes("off")) {
				supported.splice(1, 0, "off");
			}
			const picked = await ctx.ui.select(`Select reasoning effort for ${active.targetModelId}:`, supported);
			if (!picked) return;
			level = picked as FalReasoningEffort;
		}

		if (!REASONING_LEVELS.includes(level)) {
			notify(ctx, `Invalid reasoning level "${level}". Allowed: ${REASONING_LEVELS.join(", ")}`, "warning");
			return;
		}

		if (level === "auto") {
			setDefaultsPatch(ctx, { reasoningEffort: null });
			notify(ctx, "FAL reasoning effort set to auto (follows Pi thinking level).");
			return;
		}

		if ((level === "off" || level === "none") && meta?.reasoningMandatory) {
			notify(ctx, `${active.targetModelId} requires reasoning and does not allow disabling it.`, "warning");
			return;
		}

		if (meta && meta.supportedEfforts.length > 0 && level !== "off" && !meta.supportedEfforts.includes(level)) {
			notify(
				ctx,
				`Warning: ${active.targetModelId} advertises efforts [${meta.supportedEfforts.join(", ")}]; "${level}" may be clamped.`,
				"warning",
			);
		}

		setDefaultsPatch(ctx, { reasoningEffort: level });
		if (active.isFalActive) {
			const piLevel: ModelThinkingLevel = level === "none" ? "off" : (level as ModelThinkingLevel);
			pi.setThinkingLevel(piLevel);
		}
		notify(ctx, `FAL reasoning effort set to "${level}".`);
	};

	const handleVerbositySubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		const meta = falHandle.getModelMeta(active.targetModelId);
		let level = rest.trim().toLowerCase();

		if (!level) {
			if (!ctx.hasUI) {
				const eff = stateManager.resolveEffectiveParams(active.targetModelId, active.profileId);
				notify(ctx, `Current verbosity: ${eff.verbosity ?? "default"}`);
				return;
			}
			const picked = await ctx.ui.select(`Select verbosity for ${active.targetModelId}:`, [...VERBOSITY_LEVELS]);
			if (!picked) return;
			level = picked;
		}

		if (!VERBOSITY_LEVELS.includes(level as (typeof VERBOSITY_LEVELS)[number])) {
			notify(ctx, `Invalid verbosity "${level}". Allowed: ${VERBOSITY_LEVELS.join(", ")}`, "warning");
			return;
		}

		if (level === "default") {
			setDefaultsPatch(ctx, { verbosity: null });
			notify(ctx, "FAL verbosity reset to default.");
			return;
		}

		if (meta && !meta.supportedParameters.includes("verbosity")) {
			notify(ctx, `Note: ${active.targetModelId} does not list "verbosity" in supported parameters; upstream may ignore it.`, "warning");
		}
		setDefaultsPatch(ctx, { verbosity: level as FalVerbosity });
		notify(ctx, `FAL verbosity set to "${level}".`);
	};

	const handleMaxTokensSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const active = resolveActiveFalContext(ctx, stateManager, falHandle);
		const model = falHandle.ensureModel(active.targetModelId);
		let raw = rest.trim().toLowerCase();

		if (!raw) {
			if (!ctx.hasUI) {
				const eff = stateManager.resolveEffectiveParams(active.targetModelId, active.profileId);
				notify(ctx, `Current max tokens: ${eff.maxTokens ?? `${model.maxTokens} (official context length)`}`);
				return;
			}
			const picked = await ctx.ui.input(
				`Enter max output tokens (or "default" for official context length ${model.contextWindow.toLocaleString()}):`,
				"default",
			);
			if (picked === undefined) return;
			raw = picked.trim().toLowerCase();
		}

		if (raw === "default" || raw === "auto" || raw === "unset") {
			setDefaultsPatch(ctx, { maxTokens: null });
			notify(ctx, `FAL max tokens reverted to official context length (${model.contextWindow.toLocaleString()}).`);
			return;
		}

		const parsed = Number.parseInt(raw, 10);
		if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw) {
			notify(ctx, `Invalid max tokens "${raw}". Enter a positive integer or "default".`, "warning");
			return;
		}

		if (parsed > model.contextWindow) {
			notify(
				ctx,
				`Warning: ${parsed.toLocaleString()} exceeds ${model.id} context window (${model.contextWindow.toLocaleString()}); Pi will clamp to available context room.`,
				"warning",
			);
		}
		setDefaultsPatch(ctx, { maxTokens: parsed });
		notify(ctx, `FAL max tokens override set to ${parsed.toLocaleString()}.`);
	};

	const handleParamSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		let [key, ...valParts] = rest.trim().split(/\s+/);
		let valueStr = valParts.join(" ").trim();

		if (!key) {
			if (!ctx.hasUI) {
				notify(ctx, `Usage: /fal param <${PARAM_KEYS.join("|")}> <value|unset>`);
				return;
			}
			const pickedKey = await ctx.ui.select("Select FAL parameter to configure:", [...PARAM_KEYS]);
			if (!pickedKey) return;
			key = pickedKey;
			const entered = await ctx.ui.input(`Enter value for ${key} (or "unset" to clear):`, "");
			if (entered === undefined) return;
			valueStr = entered.trim();
		}

		key = key.toLowerCase();
		if (!valueStr) {
			notify(ctx, `Usage: /fal param ${key} <value|unset>`, "warning");
			return;
		}

		const isUnset = ["unset", "clear", "default", "null", "auto"].includes(valueStr.toLowerCase()) && key !== "service_tier" && key !== "reasoning_summary" && key !== "reasoning_context";
		const parseNum = (s: string) => {
			const n = Number(s);
			return Number.isFinite(n) ? n : undefined;
		};
		const parseBool = (s: string) => {
			if (s === "true" || s === "1" || s === "yes") return true;
			if (s === "false" || s === "0" || s === "no") return false;
			return undefined;
		};

		switch (key) {
			case "temperature": {
				if (isUnset) { setDefaultsPatch(ctx, { temperature: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || n < 0 || n > 2) { notify(ctx, "temperature must be between 0 and 2.", "warning"); return; }
				setDefaultsPatch(ctx, { temperature: n });
				break;
			}
			case "top_p": {
				if (isUnset) { setDefaultsPatch(ctx, { topP: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || n <= 0 || n > 1) { notify(ctx, "top_p must be in (0, 1].", "warning"); return; }
				setDefaultsPatch(ctx, { topP: n });
				break;
			}
			case "top_k": {
				if (isUnset) { setDefaultsPatch(ctx, { topK: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || !Number.isInteger(n) || n < 0) { notify(ctx, "top_k must be a non-negative integer.", "warning"); return; }
				setDefaultsPatch(ctx, { topK: n });
				break;
			}
			case "frequency_penalty": {
				if (isUnset) { setDefaultsPatch(ctx, { frequencyPenalty: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || n < -2 || n > 2) { notify(ctx, "frequency_penalty must be between -2 and 2.", "warning"); return; }
				setDefaultsPatch(ctx, { frequencyPenalty: n });
				break;
			}
			case "presence_penalty": {
				if (isUnset) { setDefaultsPatch(ctx, { presencePenalty: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || n < -2 || n > 2) { notify(ctx, "presence_penalty must be between -2 and 2.", "warning"); return; }
				setDefaultsPatch(ctx, { presencePenalty: n });
				break;
			}
			case "seed": {
				if (isUnset) { setDefaultsPatch(ctx, { seed: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || !Number.isInteger(n)) { notify(ctx, "seed must be an integer.", "warning"); return; }
				setDefaultsPatch(ctx, { seed: n });
				break;
			}
			case "service_tier": {
				if (valueStr === "unset" || valueStr === "clear") { setDefaultsPatch(ctx, { serviceTier: null }); break; }
				if (!["auto", "default", "fast", "flex", "priority", "scale", "ultrafast"].includes(valueStr)) {
					notify(ctx, "service_tier must be auto|default|fast|flex|priority|scale|ultrafast.", "warning");
					return;
				}
				setDefaultsPatch(ctx, { serviceTier: valueStr as FalServiceTier });
				break;
			}
			case "reasoning_summary": {
				if (valueStr === "unset" || valueStr === "clear") { setDefaultsPatch(ctx, { reasoningSummary: null }); break; }
				if (!["auto", "concise", "detailed"].includes(valueStr)) {
					notify(ctx, "reasoning_summary must be auto|concise|detailed.", "warning");
					return;
				}
				setDefaultsPatch(ctx, { reasoningSummary: valueStr as FalReasoningSummary });
				break;
			}
			case "reasoning_max_tokens": {
				if (isUnset) { setDefaultsPatch(ctx, { reasoningMaxTokens: null }); break; }
				const n = parseNum(valueStr);
				if (n === undefined || !Number.isInteger(n) || n <= 0) { notify(ctx, "reasoning_max_tokens must be a positive integer.", "warning"); return; }
				setDefaultsPatch(ctx, { reasoningMaxTokens: n });
				break;
			}
			case "reasoning_mode": {
				if (isUnset) { setDefaultsPatch(ctx, { reasoningMode: null }); break; }
				if (!["standard", "pro"].includes(valueStr)) { notify(ctx, "reasoning_mode must be standard|pro.", "warning"); return; }
				setDefaultsPatch(ctx, { reasoningMode: valueStr as FalReasoningMode });
				break;
			}
			case "reasoning_context": {
				if (valueStr === "unset" || valueStr === "clear") { setDefaultsPatch(ctx, { reasoningContext: null }); break; }
				if (!["auto", "all_turns", "current_turn"].includes(valueStr)) {
					notify(ctx, "reasoning_context must be auto|all_turns|current_turn.", "warning");
					return;
				}
				setDefaultsPatch(ctx, { reasoningContext: valueStr as FalReasoningContext });
				break;
			}
			case "allow_fallbacks": {
				if (isUnset) { setDefaultsPatch(ctx, { providerRouting: { allow_fallbacks: null } }); break; }
				const b = parseBool(valueStr);
				if (b === undefined) { notify(ctx, "allow_fallbacks must be true|false.", "warning"); return; }
				setDefaultsPatch(ctx, { providerRouting: { allow_fallbacks: b } });
				break;
			}
			case "require_parameters": {
				if (isUnset) { setDefaultsPatch(ctx, { providerRouting: { require_parameters: null } }); break; }
				const b = parseBool(valueStr);
				if (b === undefined) { notify(ctx, "require_parameters must be true|false.", "warning"); return; }
				setDefaultsPatch(ctx, { providerRouting: { require_parameters: b } });
				break;
			}
			case "zdr": {
				if (isUnset) { setDefaultsPatch(ctx, { providerRouting: { zdr: null } }); break; }
				const b = parseBool(valueStr);
				if (b === undefined) { notify(ctx, "zdr must be true|false.", "warning"); return; }
				setDefaultsPatch(ctx, { providerRouting: { zdr: b } });
				break;
			}
			case "data_collection": {
				if (isUnset) { setDefaultsPatch(ctx, { providerRouting: { data_collection: null } }); break; }
				if (!["allow", "deny"].includes(valueStr)) { notify(ctx, "data_collection must be allow|deny.", "warning"); return; }
				setDefaultsPatch(ctx, { providerRouting: { data_collection: valueStr as "allow" | "deny" } });
				break;
			}
			case "parallel_tool_calls": {
				if (isUnset) { setDefaultsPatch(ctx, { parallelToolCalls: null }); break; }
				const b = parseBool(valueStr);
				if (b === undefined) { notify(ctx, "parallel_tool_calls must be true|false.", "warning"); return; }
				setDefaultsPatch(ctx, { parallelToolCalls: b });
				break;
			}
			case "quantizations": {
				if (isUnset) { setDefaultsPatch(ctx, { providerRouting: { quantizations: null } }); break; }
				setDefaultsPatch(ctx, { providerRouting: { quantizations: normalizeSlugList(valueStr) } });
				break;
			}
			case "fallback_models": {
				if (isUnset) { setDefaultsPatch(ctx, { fallbackModels: null }); break; }
				setDefaultsPatch(ctx, { fallbackModels: normalizeSlugList(valueStr) });
				break;
			}
			default:
				notify(ctx, `Unknown parameter "${key}". Supported: ${PARAM_KEYS.join(", ")}`, "warning");
				return;
		}
		notify(ctx, `FAL parameter ${key} updated (${valueStr}).`);
	};

	const handleProfileSubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const parts = rest.trim().split(/\s+/).filter(Boolean);
		const action = (parts[0] ?? "list").toLowerCase();
		const profiles = stateManager.getProfiles(falHandle.getModelsSnapshot());

		if (action === "list") {
			const lines = Object.entries(profiles).map(
				([id, p]) => `  fal/${id} -> ${p.model}${p.serviceProvider ? ` (via ${p.serviceProvider})` : ""}`,
			);
			notify(ctx, `FAL Profiles:\n${lines.join("\n")}`);
			return;
		}
		if (action === "use") {
			const id = parts[1];
			if (!id || !profiles[id]) {
				notify(ctx, `Unknown FAL profile "${id ?? ""}".`, "warning");
				return;
			}
			const vm = ctx.modelRegistry.find(FAL_PROVIDER_ID, id);
			if (!vm) {
				notify(ctx, `Virtual model fal/${id} is not registered.`, "warning");
				return;
			}
			const ok = await pi.setModel(vm);
			notify(ctx, ok ? `Switched active model to fal/${id} -> ${profiles[id]!.model}.` : "FAL credentials are not configured.", ok ? "info" : "warning");
			return;
		}
		if (action === "create" || action === "set") {
			const id = parts[1];
			const modelId = parts[2];
			if (!id || !modelId) {
				notify(ctx, "Usage: /fal profile create <profile-id> <model-id>", "warning");
				return;
			}
			if (falHandle.getModelsSnapshot().some((m) => m.id === id)) {
				notify(ctx, `Cannot create profile "${id}": collides with physical model ID.`, "warning");
				return;
			}
			falHandle.ensureModel(modelId);
			appendOverride(ctx, { profiles: { [id]: { model: modelId } } });
			notify(ctx, `Created FAL virtual profile fal/${id} -> ${modelId}.`);
			return;
		}
		if (action === "delete" || action === "rm") {
			const id = parts[1];
			if (!id || id === FAL_DEFAULT_PROFILE_ID) {
				notify(ctx, `Cannot delete profile "${id ?? ""}".`, "warning");
				return;
			}
			appendOverride(ctx, { deletedProfiles: [id] });
			notify(ctx, `Removed FAL profile "${id}".`);
			return;
		}
		notify(ctx, "Usage: /fal profile [list|use <id>|create <id> <model>|delete <id>]", "warning");
	};

	const handleApiKeySubcommand = async (rest: string, ctx: ExtensionCommandContext): Promise<void> => {
		const parts = rest.trim().split(/\s+/).filter(Boolean);
		let action = parts[0]?.toLowerCase();
		let value = parts.slice(1).join(" ").trim();

		if (!action) {
			const report = await inspectFalAuthStatus({ stateManager, agentDir });
			if (!ctx.hasUI) {
				notify(ctx, [`FAL Auth: ${report.summary}`, ...report.warnings].join("\n"));
				return;
			}
			const picked = await ctx.ui.select(`FAL API Key (${report.summary})`, [
				"env — set environment variable name in fal-provider.json (no secret on disk)",
				"manual — store full key or env var in Pi's official auth.json (via /login -> FAL)",
				"clear — remove apiKeyEnv override from fal-provider.json",
				"status — show detailed auth diagnostics",
			]);
			if (!picked) return;
			action = picked.split(" — ")[0]!;
			if (action === "env") {
				const entered = await ctx.ui.input(
					"Environment variable name (e.g. FAL_API_KEY):",
					report.configEnvVar ?? "FAL_API_KEY",
				);
				if (entered === undefined) return;
				value = entered.trim();
			}
		}

		if (action === "status") {
			const report = await inspectFalAuthStatus({ stateManager, agentDir });
			notify(ctx, [`FAL Auth: ${report.summary}`, ...report.warnings].join("\n"));
			return;
		}

		if (action === "manual" || action === "key") {
			notify(
				ctx,
				"Pi keeps sensitive manual API keys exclusively in auth.json (mode 0600). Run /login and select FAL (or `pi auth login fal`) to choose Environment variable or Enter full API key manually.",
			);
			return;
		}

		if (action === "clear" || action === "default" || action === "unset") {
			const savedPath = stateManager.setGlobalApiKeyEnv(undefined, agentDir);
			await ctx.modelRegistry.refresh({ providers: [FAL_PROVIDER_ID], allowNetwork: false });
			updateFalStatusBar(ctx, stateManager, falHandle);
			const report = await inspectFalAuthStatus({ stateManager, agentDir });
			notify(ctx, `Cleared apiKeyEnv in ${savedPath}. Auth: ${report.summary}.`);
			return;
		}

		if (action === "env") {
			const envVar = normalizeEnvVarName(value);
			if (!envVar) {
				notify(ctx, "Usage: /fal api-key env <ENV_VAR_NAME> (letters, digits, underscores, e.g. FAL_API_KEY).", "warning");
				return;
			}
			const savedPath = stateManager.setGlobalApiKeyEnv(envVar, agentDir);
			await ctx.modelRegistry.refresh({ providers: [FAL_PROVIDER_ID], allowNetwork: false });
			updateFalStatusBar(ctx, stateManager, falHandle);
			const report = await inspectFalAuthStatus({ stateManager, agentDir });
			notify(ctx, `Saved apiKeyEnv="${envVar}" to ${savedPath}. Auth: ${report.summary}.`);
			for (const w of report.warnings) {
				notify(ctx, w, "warning");
			}
			if (!report.configured && report.resolution.reason === "config_env_unset") {
				notify(ctx, `Note: ${envVar} is not currently set in this process environment.`, "warning");
			}
			return;
		}

		notify(ctx, "Usage: /fal api-key [status|env <ENV_VAR>|clear|manual]", "warning");
	};

	const runMenu = async (ctx: ExtensionCommandContext): Promise<void> => {
		if (!ctx.hasUI) {
			notify(ctx, await formatStatusText(ctx));
			return;
		}
		const choice = await ctx.ui.select("FAL Provider Configuration", [
			"status — show active model & parameters",
			"api-key — configure API key env var or view auth.json login info",
			"model — select target model",
			"provider — select upstream service provider",
			"reasoning — configure reasoning effort",
			"verbosity — configure response verbosity",
			"max-tokens — set max tokens or revert to official context length",
			"param — set advanced parameters",
			"profile — manage virtual profiles",
			"refresh — refresh live model catalog",
			"save — save session overrides to global config",
			"reset — clear session overrides",
		]);
		if (!choice) return;
		const cmd = choice.split(" — ")[0]!;
		await dispatch(cmd, ctx);
	};

	const dispatch = async (rawArgs: string, ctx: ExtensionCommandContext): Promise<void> => {
		const trimmed = rawArgs.trim();
		if (!trimmed) {
			await runMenu(ctx);
			return;
		}
		const firstSpace = trimmed.search(/\s/);
		const sub = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
		const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

		switch (sub) {
			case "status":
				notify(ctx, await formatStatusText(ctx));
				break;
			case "api-key":
				await handleApiKeySubcommand(rest, ctx);
				break;
			case "model":
				await handleModelSubcommand(rest, ctx);
				break;
			case "provider":
				await handleProviderSubcommand(rest, ctx);
				break;
			case "reasoning":
				await handleReasoningSubcommand(rest, ctx);
				break;
			case "verbosity":
				await handleVerbositySubcommand(rest, ctx);
				break;
			case "max-tokens":
				await handleMaxTokensSubcommand(rest, ctx);
				break;
			case "param":
				await handleParamSubcommand(rest, ctx);
				break;
			case "profile":
				await handleProfileSubcommand(rest, ctx);
				break;
			case "refresh": {
				const result = await ctx.modelRegistry.refresh({ providers: [FAL_PROVIDER_ID], force: true });
				const err = result.errors.get(FAL_PROVIDER_ID);
				if (err) {
					notify(ctx, `FAL catalog refresh failed: ${err.message}`, "error");
					return;
				}
				syncVirtualProfiles(ctx);
				updateFalStatusBar(ctx, stateManager, falHandle);
				notify(ctx, `FAL catalog refreshed (${falHandle.getModelsSnapshot().length} models available).`);
				break;
			}
			case "save": {
				const merged = stateManager.buildMergedGlobalConfigForSave();
				const savedPath = saveGlobalConfig(merged, agentDir);
				stateManager.setGlobalConfig(merged, savedPath);
				notify(ctx, `Saved FAL configuration to ${savedPath}.`);
				break;
			}
			case "reset": {
				const scope = rest.toLowerCase() || "session";
				if (scope === "all") {
					if (ctx.hasUI) {
						const confirmed = await ctx.ui.confirm(
							"Reset all FAL configuration?",
							"This clears both session overrides and global fal-provider.json.",
						);
						if (!confirmed) return;
					}
					const savedPath = saveGlobalConfig({}, agentDir);
					stateManager.setGlobalConfig({}, savedPath);
					await ctx.modelRegistry.refresh({ providers: [FAL_PROVIDER_ID], allowNetwork: false });
					appendOverride(ctx, { reset: true });
					notify(ctx, `Reset global (${savedPath}) and session FAL configuration.`);
				} else {
					appendOverride(ctx, { reset: true });
					notify(ctx, "Reset session FAL overrides.");
				}
				break;
			}
			default:
				notify(ctx, `Unknown /fal subcommand "${sub}". Try: ${SUBCOMMANDS.map((s) => s.value).join(", ")}`, "warning");
		}
	};

	pi.registerCommand("fal", {
		description: "Configure FAL provider model, service provider, reasoning, verbosity, max tokens, and profiles",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmedStart = prefix.replace(/^\s+/, "");
			const parts = trimmedStart.split(/\s+/);
			const endsWithSpace = /\s$/.test(prefix);

			if (parts.length <= 1 && !endsWithSpace) {
				const q = (parts[0] ?? "").toLowerCase();
				const items = SUBCOMMANDS.filter((s) => s.value.startsWith(q)).map((s) => ({
					value: s.value,
					label: s.value,
					description: s.description,
				}));
				return items.length > 0 ? items : null;
			}

			const sub = parts[0]!.toLowerCase();
			const argPrefix = endsWithSpace ? "" : (parts[parts.length - 1] ?? "").toLowerCase();

			if (sub === "api-key") {
				return ["status", "env", "clear", "manual"]
					.filter((v) => v.startsWith(argPrefix))
					.map((v) => ({ value: `api-key ${v}`, label: v }));
			}
			if (sub === "reasoning") {
				return REASONING_LEVELS.filter((l) => l.startsWith(argPrefix)).map((l) => ({
					value: `reasoning ${l}`,
					label: l,
				}));
			}
			if (sub === "verbosity") {
				return VERBOSITY_LEVELS.filter((l) => l.startsWith(argPrefix)).map((l) => ({
					value: `verbosity ${l}`,
					label: l,
				}));
			}
			if (sub === "max-tokens") {
				return ["default", "4096", "8192", "16384", "32768", "65536"]
					.filter((v) => v.startsWith(argPrefix))
					.map((v) => ({ value: `max-tokens ${v}`, label: v }));
			}
			if (sub === "provider") {
				return ["auto", "only", "order", "ignore", "sort price", "sort throughput", "sort latency"]
					.filter((v) => v.startsWith(argPrefix))
					.map((v) => ({ value: `provider ${v}`, label: v }));
			}
			if (sub === "param" && (parts.length === 1 || (parts.length === 2 && !endsWithSpace))) {
				return PARAM_KEYS.filter((k) => k.startsWith(argPrefix)).map((k) => ({
					value: `param ${k}`,
					label: k,
				}));
			}
			if (sub === "model") {
				const matches = falHandle
					.getModelsSnapshot()
					.filter((m) => m.id.toLowerCase().includes(argPrefix))
					.slice(0, 15)
					.map((m) => ({
						value: `model ${m.id}`,
						label: m.id,
						description: `${formatTokenCompact(m.contextWindow)} ctx`,
					}));
				return matches.length > 0 ? matches : null;
			}
			if (sub === "profile") {
				return ["list", "use", "create", "delete"]
					.filter((v) => v.startsWith(argPrefix))
					.map((v) => ({ value: `profile ${v}`, label: v }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			await dispatch(args, ctx);
		},
	});
}
