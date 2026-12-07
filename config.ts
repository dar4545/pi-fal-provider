import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { normalizeEnvVarName } from "./auth.ts";
import {
	FAL_CONFIG_ENTRY_TYPE,
	FAL_DEFAULT_MODEL_ID,
	FAL_DEFAULT_PROFILE_ID,
	type FalConfigFile,
	type FalModelMeta,
	type FalProfileConfig,
	type FalProviderRouting,
	type FalRequestParams,
	type FalResponsesModel,
	type FalSessionOverride,
} from "./types.ts";

export const GLOBAL_CONFIG_FILENAME = "fal-provider.json";
const ACTIVE_ROUTE_TTL_MS = 30_000;

export function getGlobalConfigPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, GLOBAL_CONFIG_FILENAME);
}

export function getProjectConfigPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, GLOBAL_CONFIG_FILENAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeLoadedConfig(
	rawObj: Record<string, unknown>,
	filePath?: string,
): { config: FalConfigFile; warning?: string } {
	const clone: Record<string, unknown> = { ...rawObj };
	const warnings: string[] = [];
	const label = filePath ?? "config";

	if (Object.hasOwn(clone, "apiKey")) {
		delete clone.apiKey;
		warnings.push(
			`Ignored plaintext "apiKey" in ${label}: Pi keeps sensitive keys in auth.json via /login (FAL), or set non-secret "apiKeyEnv".`,
		);
	}

	if (Object.hasOwn(clone, "apiKeyEnv") && clone.apiKeyEnv !== undefined) {
		if (typeof clone.apiKeyEnv !== "string") {
			delete clone.apiKeyEnv;
			warnings.push(`Ignored invalid "apiKeyEnv" in ${label}: expected an environment variable name string.`);
		} else {
			const normalized = normalizeEnvVarName(clone.apiKeyEnv);
			if (!normalized) {
				delete clone.apiKeyEnv;
				warnings.push(
					`Ignored invalid "apiKeyEnv" (${clone.apiKeyEnv}) in ${label}: use letters, digits, and underscores (e.g. "FAL_API_KEY").`,
				);
			} else {
				clone.apiKeyEnv = normalized;
			}
		}
	}

	return {
		config: clone as FalConfigFile,
		...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
	};
}

function getFileRevision(filePath: string): string | undefined {
	try {
		if (!existsSync(filePath)) return undefined;
		const st = statSync(filePath);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return undefined;
	}
}

export function loadJsonConfig(filePath: string): { config: FalConfigFile; warning?: string } {
	if (!existsSync(filePath)) return { config: {} };
	try {
		const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
		if (!raw.trim()) return { config: {} };
		const parsed = JSON.parse(raw);
		if (!isPlainObject(parsed)) {
			return { config: {}, warning: `Ignored invalid config at ${filePath}: root must be a JSON object.` };
		}
		return sanitizeLoadedConfig(parsed, filePath);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { config: {}, warning: `Failed to read config ${filePath}: ${message}` };
	}
}

export function saveGlobalConfig(config: FalConfigFile, agentDir: string = getAgentDir()): string {
	const targetPath = getGlobalConfigPath(agentDir);
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmpPath = `${targetPath}.${process.pid}.tmp`;
	writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	renameSync(tmpPath, targetPath);
	return targetPath;
}

/**
 * Merge FalRequestParams layers from lowest to highest precedence.
 * An explicit `null` in a higher layer clears a value set by a lower layer.
 */
export function mergeRequestParams(...layers: Array<FalRequestParams | Record<string, unknown> | undefined>): FalRequestParams {
	const merged: Record<string, unknown> = {};
	let routing: Record<string, unknown> = {};
	let hasRouting = false;
	let extra: Record<string, unknown> = {};
	let hasExtra = false;

	for (const layer of layers) {
		if (!layer || !isPlainObject(layer)) continue;
		for (const [key, value] of Object.entries(layer)) {
			if (value === undefined) continue;
			if (key === "providerRouting") {
				if (value === null) {
					routing = {};
					hasRouting = false;
				} else if (isPlainObject(value)) {
					hasRouting = true;
					for (const [rk, rv] of Object.entries(value)) {
						if (rv === undefined) continue;
						if (rv === null) delete routing[rk];
						else routing[rk] = rv;
					}
				}
				continue;
			}
			if (key === "extraParams") {
				if (value === null) {
					extra = {};
					hasExtra = false;
				} else if (isPlainObject(value)) {
					hasExtra = true;
					for (const [ek, ev] of Object.entries(value)) {
						if (ev === undefined) continue;
						if (ev === null) delete extra[ek];
						else extra[ek] = ev;
					}
				}
				continue;
			}
			if (value === null) {
				delete merged[key];
			} else {
				merged[key] = value;
			}
		}
	}

	if (hasRouting && Object.keys(routing).length > 0) {
		merged.providerRouting = routing as FalProviderRouting;
	}
	if (hasExtra && Object.keys(extra).length > 0) {
		merged.extraParams = extra;
	}
	return merged as FalRequestParams;
}

export function normalizeSlugList(value: string | string[] | undefined): string[] {
	if (!value) return [];
	const items = Array.isArray(value) ? value : value.split(",");
	return items.map((s) => s.trim()).filter((s) => s.length > 0);
}

export function buildProviderRoutingObject(params: FalRequestParams): FalProviderRouting | undefined {
	const routing: Record<string, unknown> = {};
	if (params.providerRouting && isPlainObject(params.providerRouting)) {
		for (const [key, value] of Object.entries(params.providerRouting)) {
			if (value === undefined || value === null) continue;
			if (Array.isArray(value) && value.length === 0) continue;
			routing[key] = value;
		}
	}

	const serviceSlugs = normalizeSlugList(params.serviceProvider);
	if (serviceSlugs.length > 0 && !routing.only && !routing.order) {
		if (routing.allow_fallbacks === false) {
			routing.only = serviceSlugs;
		} else {
			routing.order = serviceSlugs;
		}
	}

	return Object.keys(routing).length > 0 ? (routing as FalProviderRouting) : undefined;
}

function mergeProfile(
	base: FalProfileConfig | undefined,
	override: FalProfileConfig | undefined,
): FalProfileConfig | undefined {
	if (!base && !override) return undefined;
	const mergedParams = mergeRequestParams(base, override);
	const model = override?.model ?? base?.model;
	if (!model) return undefined;
	const name = override?.name ?? base?.name;
	const sticky = override?.sticky ?? base?.sticky;
	return {
		...mergedParams,
		...(name !== undefined ? { name } : {}),
		...(sticky !== undefined ? { sticky } : {}),
		model,
	};
}

export function reconstructSessionOverride(branch: readonly SessionEntry[]): FalSessionOverride {
	let current: FalSessionOverride = {};
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== FAL_CONFIG_ENTRY_TYPE) continue;
		const data = entry.data as FalSessionOverride | undefined;
		if (!data || !isPlainObject(data)) continue;
		if (data.reset) {
			current = {};
			continue;
		}
		const nextModelOverrides: Record<string, FalRequestParams> = { ...(current.modelOverrides ?? {}) };
		if (isPlainObject(data.modelOverrides)) {
			for (const [modelId, ov] of Object.entries(data.modelOverrides)) {
				nextModelOverrides[modelId] = mergeRequestParams(nextModelOverrides[modelId], ov);
			}
		}
		const nextProfiles: Record<string, FalProfileConfig> = { ...(current.profiles ?? {}) };
		if (Array.isArray(data.deletedProfiles)) {
			for (const id of data.deletedProfiles) {
				delete nextProfiles[id];
			}
		}
		if (isPlainObject(data.profiles)) {
			for (const [id, profile] of Object.entries(data.profiles)) {
				if ((profile as unknown) === null) {
					delete nextProfiles[id];
				} else {
					const merged = mergeProfile(nextProfiles[id], profile);
					if (merged) nextProfiles[id] = merged;
				}
			}
		}

		current = {
			defaultModel: (data.defaultModel as unknown) === null ? undefined : (data.defaultModel ?? current.defaultModel),
			defaults: data.defaults ? mergeRequestParams(current.defaults, data.defaults) : current.defaults,
			...(Object.keys(nextModelOverrides).length > 0 ? { modelOverrides: nextModelOverrides } : {}),
			...(Object.keys(nextProfiles).length > 0 ? { profiles: nextProfiles } : {}),
			...(data.deletedProfiles ? { deletedProfiles: [...new Set([...(current.deletedProfiles ?? []), ...data.deletedProfiles])] } : current.deletedProfiles ? { deletedProfiles: current.deletedProfiles } : {}),
		};
	}
	return current;
}

export class FalStateManager {
	private globalConfig: FalConfigFile = {};
	private globalConfigPath?: string;
	private globalConfigRevision?: string;
	private projectConfig: FalConfigFile = {};
	private sessionOverride: FalSessionOverride = {};
	private cliOverrides: {
		model?: string;
		profile?: string;
		params?: FalRequestParams;
	} = {};
	private activeProfileRoutes = new Map<string, { profileId: string; recordedAt: number }>();

	setGlobalConfig(config: FalConfigFile, configPath?: string): string | undefined {
		const sanitized = sanitizeLoadedConfig((config ?? {}) as Record<string, unknown>, configPath ?? "global config");
		this.globalConfig = sanitized.config;
		if (configPath !== undefined) {
			this.globalConfigPath = configPath;
			this.globalConfigRevision = getFileRevision(configPath);
		}
		return sanitized.warning;
	}

	refreshGlobalConfigIfChanged(): string | undefined {
		if (!this.globalConfigPath) return undefined;
		const currentRev = getFileRevision(this.globalConfigPath);
		if (currentRev === this.globalConfigRevision) return undefined;
		if (currentRev === undefined) {
			this.globalConfig = {};
			this.globalConfigRevision = undefined;
			return undefined;
		}
		const loaded = loadJsonConfig(this.globalConfigPath);
		this.globalConfig = loaded.config;
		this.globalConfigRevision = currentRev;
		return loaded.warning;
	}

	getGlobalConfig(): FalConfigFile {
		this.refreshGlobalConfigIfChanged();
		return this.globalConfig;
	}

	setProjectConfig(config: FalConfigFile, configPath?: string): string | undefined {
		const sanitized = sanitizeLoadedConfig((config ?? {}) as Record<string, unknown>, configPath ?? "project config");
		this.projectConfig = sanitized.config;
		return sanitized.warning;
	}

	getProjectConfig(): FalConfigFile {
		return this.projectConfig;
	}

	getEffectiveApiKeyEnv(): { envVar?: string; source?: "project" | "global"; warning?: string } {
		const warning = this.refreshGlobalConfigIfChanged();
		const projEnv = normalizeEnvVarName(this.projectConfig.apiKeyEnv);
		if (projEnv) return { envVar: projEnv, source: "project", ...(warning ? { warning } : {}) };
		const globalEnv = normalizeEnvVarName(this.globalConfig.apiKeyEnv);
		if (globalEnv) return { envVar: globalEnv, source: "global", ...(warning ? { warning } : {}) };
		return warning ? { warning } : {};
	}

	setGlobalApiKeyEnv(envVar: string | undefined, agentDir: string = getAgentDir()): string {
		this.refreshGlobalConfigIfChanged();
		const next: FalConfigFile = { ...this.globalConfig };
		if (envVar === undefined) {
			delete next.apiKeyEnv;
		} else {
			const normalized = normalizeEnvVarName(envVar);
			if (!normalized) {
				throw new Error(
					`Invalid environment variable name "${envVar}". Use letters, digits, and underscores (e.g. FAL_API_KEY).`,
				);
			}
			next.apiKeyEnv = normalized;
		}
		const savedPath = saveGlobalConfig(next, agentDir);
		this.globalConfig = next;
		this.globalConfigPath = savedPath;
		this.globalConfigRevision = getFileRevision(savedPath);
		return savedPath;
	}

	setSessionOverride(override: FalSessionOverride): void {
		this.sessionOverride = override ?? {};
	}

	getSessionOverride(): FalSessionOverride {
		return this.sessionOverride;
	}

	reconstructFromBranch(branch: readonly SessionEntry[]): void {
		this.sessionOverride = reconstructSessionOverride(branch);
	}

	setCliOverrides(overrides: { model?: string; profile?: string; params?: FalRequestParams }): void {
		this.cliOverrides = overrides ?? {};
	}

	getCliOverrides(): { model?: string; profile?: string; params?: FalRequestParams } {
		return this.cliOverrides;
	}

	getCatalogSettings(): {
		refreshIntervalMs?: number;
		includeMetaRouters?: boolean;
		includeStealthModels?: boolean;
	} {
		return {
			...(this.globalConfig.catalog ?? {}),
			...(this.projectConfig.catalog ?? {}),
		};
	}

	getDefaultModelId(availableModels: readonly FalResponsesModel[] = []): string {
		const configured =
			this.cliOverrides.model ??
			this.sessionOverride.defaultModel ??
			this.projectConfig.defaultModel ??
			this.globalConfig.defaultModel;
		if (configured && configured.trim().length > 0) return configured.trim();
		if (availableModels.some((m) => m.id === FAL_DEFAULT_MODEL_ID)) return FAL_DEFAULT_MODEL_ID;
		return availableModels[0]?.id ?? FAL_DEFAULT_MODEL_ID;
	}

	getProfiles(availableModels: readonly FalResponsesModel[] = []): Record<string, FalProfileConfig> {
		const result: Record<string, FalProfileConfig> = {};
		const deletedInSession = new Set(this.sessionOverride.deletedProfiles ?? []);
		const defaultModel = this.getDefaultModelId(availableModels);

		const applyLayer = (profiles: Record<string, FalProfileConfig> | undefined) => {
			if (!profiles) return;
			for (const [id, profile] of Object.entries(profiles)) {
				const merged = mergeProfile(result[id], profile);
				if (merged) result[id] = merged;
			}
		};

		applyLayer(this.globalConfig.profiles);
		applyLayer(this.projectConfig.profiles);
		for (const id of deletedInSession) {
			delete result[id];
		}
		applyLayer(this.sessionOverride.profiles);

		const existingDefault = result[FAL_DEFAULT_PROFILE_ID];
		result[FAL_DEFAULT_PROFILE_ID] = {
			...(existingDefault ?? {}),
			name: existingDefault?.name ?? "FAL Default",
			model:
				this.cliOverrides.model ??
				this.sessionOverride.defaultModel ??
				existingDefault?.model ??
				defaultModel,
		};

		return result;
	}

	getTargetModelIdForProfile(profileId: string, availableModels: readonly FalResponsesModel[] = []): string {
		const profiles = this.getProfiles(availableModels);
		return profiles[profileId]?.model ?? this.getDefaultModelId(availableModels);
	}

	resolveEffectiveParams(modelId: string, profileId?: string): FalRequestParams {
		const profile = profileId ? this.getProfiles()[profileId] : undefined;
		return mergeRequestParams(
			this.globalConfig.defaults,
			this.projectConfig.defaults,
			this.globalConfig.modelOverrides?.[modelId],
			this.projectConfig.modelOverrides?.[modelId],
			profile,
			this.sessionOverride.defaults,
			this.sessionOverride.modelOverrides?.[modelId],
			this.cliOverrides.params,
		);
	}

	getExplicitConfigTargetIds(): string[] {
		const ids = new Set<string>();
		const defaultId = this.getDefaultModelId();
		if (defaultId) ids.add(defaultId);
		for (const profile of Object.values(this.getProfiles())) {
			if (profile.model) ids.add(profile.model);
			for (const fb of profile.fallbackModels ?? []) ids.add(fb);
		}
		return [...ids];
	}

	buildMergedGlobalConfigForSave(): FalConfigFile {
		this.refreshGlobalConfigIfChanged();
		const next: FalConfigFile = {
			...this.globalConfig,
		};
		const defaultModel = this.sessionOverride.defaultModel ?? this.globalConfig.defaultModel;
		if (defaultModel) next.defaultModel = defaultModel;
		const mergedDefaults = mergeRequestParams(this.globalConfig.defaults, this.sessionOverride.defaults);
		if (Object.keys(mergedDefaults).length > 0) next.defaults = mergedDefaults;
		else delete next.defaults;

		const mergedModelOverrides: Record<string, FalRequestParams> = { ...(this.globalConfig.modelOverrides ?? {}) };
		for (const [id, ov] of Object.entries(this.sessionOverride.modelOverrides ?? {})) {
			const merged = mergeRequestParams(mergedModelOverrides[id], ov);
			if (Object.keys(merged).length > 0) mergedModelOverrides[id] = merged;
			else delete mergedModelOverrides[id];
		}
		if (Object.keys(mergedModelOverrides).length > 0) next.modelOverrides = mergedModelOverrides;
		else delete next.modelOverrides;

		const mergedProfiles: Record<string, FalProfileConfig> = { ...(this.globalConfig.profiles ?? {}) };
		for (const deleted of this.sessionOverride.deletedProfiles ?? []) {
			delete mergedProfiles[deleted];
		}
		for (const [id, prof] of Object.entries(this.sessionOverride.profiles ?? {})) {
			const merged = mergeProfile(mergedProfiles[id], prof);
			if (merged) mergedProfiles[id] = merged;
		}
		if (Object.keys(mergedProfiles).length > 0) next.profiles = mergedProfiles;
		else delete next.profiles;

		return next;
	}

	recordActiveProfileRoute(sessionId: string | undefined, modelId: string, profileId: string): void {
		const key = `${sessionId ?? ""}\0${modelId}`;
		this.activeProfileRoutes.set(key, { profileId, recordedAt: Date.now() });
	}

	consumeActiveProfileRoute(sessionId: string | undefined, modelId: string): string | undefined {
		const exactKey = `${sessionId ?? ""}\0${modelId}`;
		const exact = this.activeProfileRoutes.get(exactKey);
		if (exact) {
			this.activeProfileRoutes.delete(exactKey);
			if (Date.now() - exact.recordedAt <= ACTIVE_ROUTE_TTL_MS) {
				return exact.profileId;
			}
		}
		if (sessionId === undefined) {
			const suffix = `\0${modelId}`;
			for (const [k, entry] of this.activeProfileRoutes.entries()) {
				if (k.endsWith(suffix)) {
					this.activeProfileRoutes.delete(k);
					if (Date.now() - entry.recordedAt <= ACTIVE_ROUTE_TTL_MS) {
						return entry.profileId;
					}
				}
			}
		}
		return undefined;
	}

	clearActiveProfileRoutes(): void {
		this.activeProfileRoutes.clear();
	}
}

export function formatTokenCompact(tokens: number): string {
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
	}
	if (tokens >= 1_000) {
		const k = tokens / 1_000;
		return Number.isInteger(k) ? `${k}k` : `${Math.round(k)}k`;
	}
	return String(tokens);
}

export function formatStatusBadge(
	modelId: string,
	profileId: string | undefined,
	params: FalRequestParams,
	_meta?: FalModelMeta,
): string | undefined {
	const parts: string[] = [];
	const routing = buildProviderRoutingObject(params);
	if (routing?.only?.length) {
		parts.push(`via ${routing.only.join(",")}`);
	} else if (routing?.order?.length) {
		parts.push(`prefer ${routing.order.join(",")}`);
	} else if (typeof routing?.sort === "string") {
		parts.push(`sort:${routing.sort}`);
	}
	if (params.reasoningEffort && params.reasoningEffort !== "auto") {
		parts.push(`r:${params.reasoningEffort}`);
	}
	if (params.verbosity) {
		parts.push(`v:${params.verbosity}`);
	}
	if (params.maxTokens !== undefined) {
		parts.push(`max:${formatTokenCompact(params.maxTokens)}`);
	}
	if (params.temperature !== undefined) {
		parts.push(`t:${params.temperature}`);
	}
	if (parts.length === 0 && !profileId) return undefined;
	const targetLabel = profileId ? `${profileId}->${modelId}` : "";
	const summary = [targetLabel, ...parts].filter(Boolean).join(" · ");
	return summary ? `FAL[${summary}]` : undefined;
}
