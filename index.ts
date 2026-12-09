import { isContextOverflow } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	BOOTSTRAP_TIMEOUT_MS,
	FALLBACK_CATALOG_ENTRIES,
	fetchLiveCatalog,
	readCachedCatalog,
	writeCatalogMetaCache,
} from "./catalog.ts";
import { registerFalCommand, updateFalStatusBar } from "./commands.ts";
import {
	FalStateManager,
	getGlobalConfigPath,
	getProjectConfigPath,
	loadJsonConfig,
	normalizeSlugList,
} from "./config.ts";
import { createFalProvider } from "./provider.ts";
import {
	FAL_PROVIDER_ID,
	type FalReasoningEffort,
	type FalRequestParams,
	type FalVerbosity,
} from "./types.ts";
import { createVirtualProfileController } from "./virtual-profiles.ts";

const VALID_REASONING = new Set<string>([
	"auto",
	"off",
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

const VALID_VERBOSITY = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

const NON_OVERFLOW_GUARD = /rate[- ]?limit|too many requests|quota|credits|billing|\b429\b|\b5\d\d\b|unauthorized|forbidden/i;
const EXTRA_OVERFLOW_PATTERN =
	/(?:prompt|input|context|messages?)\s+(?:is\s+)?(?:too\s+long|exceed(?:s|ed)?\s+(?:the\s+)?(?:max(?:imum)?|model)?\s*(?:context|token|length))|maximum\s+context\s+(?:size|window)\s+is/i;

function readCliOverrides(pi: ExtensionAPI): {
	model?: string;
	profile?: string;
	params?: FalRequestParams;
} {
	const model = (pi.getFlag("fal-model") as string | undefined)?.trim() || undefined;
	const profile = (pi.getFlag("fal-profile") as string | undefined)?.trim() || undefined;
	const providerFlag = (pi.getFlag("fal-provider") as string | undefined)?.trim() || undefined;
	const reasoningFlag = (pi.getFlag("fal-reasoning") as string | undefined)?.trim().toLowerCase() || undefined;
	const verbosityFlag = (pi.getFlag("fal-verbosity") as string | undefined)?.trim().toLowerCase() || undefined;
	const maxTokensFlag = (pi.getFlag("fal-max-tokens") as string | undefined)?.trim() || undefined;

	const params: FalRequestParams = {};
	if (providerFlag) {
		const slugs = normalizeSlugList(providerFlag);
		if (slugs.length === 1) params.serviceProvider = slugs[0];
		else if (slugs.length > 1) params.serviceProvider = slugs;
	}
	if (reasoningFlag && VALID_REASONING.has(reasoningFlag)) {
		params.reasoningEffort = reasoningFlag as FalReasoningEffort;
	}
	if (verbosityFlag && VALID_VERBOSITY.has(verbosityFlag)) {
		params.verbosity = verbosityFlag as FalVerbosity;
	}
	if (maxTokensFlag) {
		const parsed = Number.parseInt(maxTokensFlag, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			params.maxTokens = parsed;
		}
	}

	return {
		...(model ? { model } : {}),
		...(profile ? { profile } : {}),
		...(Object.keys(params).length > 0 ? { params } : {}),
	};
}

export default async function (pi: ExtensionAPI): Promise<void> {
	pi.registerFlag("fal-model", {
		description: "Override target FAL model ID (e.g. anthropic/claude-opus-5.5)",
		type: "string",
	});
	pi.registerFlag("fal-provider", {
		description: "Preferred upstream service provider slug(s) for FAL (comma-separated)",
		type: "string",
	});
	pi.registerFlag("fal-reasoning", {
		description: "Override FAL reasoning effort (auto|off|none|minimal|low|medium|high|xhigh|max)",
		type: "string",
	});
	pi.registerFlag("fal-verbosity", {
		description: "Override FAL response verbosity (low|medium|high|xhigh|max)",
		type: "string",
	});
	pi.registerFlag("fal-max-tokens", {
		description: "Override FAL max output tokens (default uses official model context length)",
		type: "string",
	});
	pi.registerFlag("fal-profile", {
		description: "Select a named FAL virtual model profile on session start",
		type: "string",
	});

	const agentDir = getAgentDir();
	const stateManager = new FalStateManager();
	const globalConfigPath = getGlobalConfigPath(agentDir);
	const globalLoad = loadJsonConfig(globalConfigPath);
	const globalSetWarning = stateManager.setGlobalConfig(globalLoad.config, globalConfigPath);

	const catalogSettings = stateManager.getCatalogSettings();
	const cached = readCachedCatalog(agentDir, {
		includeStealthModels: catalogSettings.includeStealthModels,
	});
	let initialModels = cached.models;
	let initialMetaById = cached.metaById;
	let initialCheckedAt = cached.checkedAt;
	let initialIsFallbackOnly = false;

	if (initialModels.length === 0 || initialCheckedAt === 0) {
		if (process.env.PI_OFFLINE === undefined) {
			try {
				const fetched = await fetchLiveCatalog(
					new AbortController().signal,
					BOOTSTRAP_TIMEOUT_MS,
					{
						includeMetaRouters: catalogSettings.includeMetaRouters,
						includeStealthModels: catalogSettings.includeStealthModels,
					},
				);
				if (fetched.models.length > 0) {
					initialModels = fetched.models;
					initialMetaById = fetched.metaById;
					initialCheckedAt = Date.now();
					writeCatalogMetaCache(agentDir, initialMetaById, initialCheckedAt, initialModels);
				}
			} catch {
				// Fall back gracefully when offline or timed out during cold-start bootstrap.
			}
		}

		if (initialModels.length === 0) {
			initialModels = FALLBACK_CATALOG_ENTRIES.models;
			initialMetaById = FALLBACK_CATALOG_ENTRIES.metaById;
			initialIsFallbackOnly = true;
		}
	}

	const falHandle = createFalProvider({
		stateManager,
		initialModels,
		initialMetaById,
		initialCheckedAt,
		initialIsFallbackOnly,
		agentDir,
	});

	pi.registerProvider(falHandle.provider);

	const { syncVirtualProfiles } = createVirtualProfileController(pi, stateManager, falHandle);
	syncVirtualProfiles();

	registerFalCommand(pi, stateManager, falHandle, syncVirtualProfiles, agentDir);

	pi.on("session_start", async (_event, ctx) => {
		stateManager.clearActiveProfileRoutes();

		const reloadWarning = stateManager.refreshGlobalConfigIfChanged();
		const startupGlobalWarning = reloadWarning ?? globalSetWarning ?? globalLoad.warning;
		if (startupGlobalWarning && ctx.hasUI) {
			ctx.ui.notify(startupGlobalWarning, "warning");
		}

		if (ctx.isProjectTrusted()) {
			const projectPath = getProjectConfigPath(ctx.cwd);
			const projectLoad = loadJsonConfig(projectPath);
			const projectSetWarning = stateManager.setProjectConfig(projectLoad.config, projectPath);
			const projectWarning = projectLoad.warning ?? projectSetWarning;
			if (projectWarning && ctx.hasUI) {
				ctx.ui.notify(projectWarning, "warning");
			}
		} else {
			stateManager.setProjectConfig({});
		}

		stateManager.reconstructFromBranch(ctx.sessionManager.getBranch());

		const cli = readCliOverrides(pi);
		stateManager.setCliOverrides(cli);

		for (const id of stateManager.getExplicitConfigTargetIds()) {
			falHandle.ensureModel(id);
		}
		syncVirtualProfiles(ctx);

		if (cli.profile) {
			const profileModel = ctx.modelRegistry.find(FAL_PROVIDER_ID, cli.profile);
			if (profileModel) {
				await pi.setModel(profileModel);
			} else if (ctx.hasUI) {
				ctx.ui.notify(`FAL profile "${cli.profile}" was not found.`, "warning");
			}
		}

		updateFalStatusBar(ctx, stateManager, falHandle);
	});

	pi.on("session_tree", async (_event, ctx) => {
		stateManager.reconstructFromBranch(ctx.sessionManager.getBranch());
		syncVirtualProfiles(ctx);
		updateFalStatusBar(ctx, stateManager, falHandle);
	});

	pi.on("model_select", async (_event, ctx) => {
		stateManager.clearActiveProfileRoutes();
		updateFalStatusBar(ctx, stateManager, falHandle);
	});

	pi.on("thinking_level_select", async (_event, ctx) => {
		updateFalStatusBar(ctx, stateManager, falHandle);
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant") return;
		if (event.message.provider !== FAL_PROVIDER_ID) return;
		if (event.message.stopReason !== "error" || !event.message.errorMessage) return;
		if (isContextOverflow(event.message)) return;
		if (NON_OVERFLOW_GUARD.test(event.message.errorMessage)) return;
		if (!EXTRA_OVERFLOW_PATTERN.test(event.message.errorMessage)) return;

		return {
			message: {
				...event.message,
				errorMessage: `context_length_exceeded: ${event.message.errorMessage}`,
			},
		};
	});

	pi.on("session_shutdown", async () => {
		stateManager.clearActiveProfileRoutes();
	});
}
