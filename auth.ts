import { join } from "node:path";
import type {
	ApiKeyCredential,
	AuthContext,
	Credential,
	ProviderAuthInteraction,
	ProviderEnv,
	ProviderHeaders,
} from "@earendil-works/pi-ai";
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { FAL_PROVIDER_ID } from "./types.ts";

export const DEFAULT_FAL_ENV_VARS = ["FAL_API_KEY", "FAL_KEY"] as const;
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_REF_RE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;

export type FalAuthOrigin = "stored:env" | "stored:manual" | "config:env" | "ambient:env";

export type FalAuthResolution =
	| {
			ok: true;
			apiKey: string;
			headers: ProviderHeaders;
			env?: ProviderEnv;
			source: string;
			origin: FalAuthOrigin;
			envVar?: string;
	  }
	| {
			ok: false;
			reason: "stored_unresolved" | "config_env_unset" | "unconfigured";
			envVar?: string;
	  };

export interface FalAuthConfigState {
	getEffectiveApiKeyEnv(): { envVar?: string; source?: "project" | "global"; warning?: string };
}

export interface FalAuthStatusReport {
	configured: boolean;
	resolution: FalAuthResolution;
	summary: string;
	warnings: string[];
	configEnvVar?: string;
	configEnvSource?: "project" | "global";
	hasStoredCredential: boolean;
}

export function normalizeEnvVarName(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	let name = trimmed;
	const refMatch = trimmed.match(ENV_REF_RE);
	if (refMatch) {
		name = refMatch[1] ?? refMatch[2] ?? "";
	}
	return ENV_VAR_NAME_RE.test(name) ? name : undefined;
}

export function encodeAuthStorageEnvRef(envVar: string): string {
	return `$${envVar}`;
}

/**
 * Encode a literal key for Pi's auth.json so `resolveConfigValue()` decodes
 * the exact original characters without env interpolation or `!command` execution.
 */
export function encodeAuthStorageLiteral(key: string): string {
	let encoded = key.replaceAll("$", () => "$$");
	if (encoded.startsWith("!")) {
		encoded = `$${encoded}`;
	}
	return encoded;
}

function decodeAuthStorageLiteral(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === "$" && (raw[i + 1] === "$" || raw[i + 1] === "!")) {
			out += raw[i + 1];
			i++;
		} else {
			out += raw[i];
		}
	}
	return out;
}

export function extractEnvRefFromStoredKey(rawKey: string | undefined): string | undefined {
	if (typeof rawKey !== "string") return undefined;
	const match = rawKey.trim().match(ENV_REF_RE);
	if (!match) return undefined;
	return match[1] ?? match[2];
}

export function maskApiKey(key: string): string {
	if (key.length <= 8) return "****";
	return `****${key.slice(-4)}`;
}

export function buildFalAuthHeader(apiKey: string): string {
	return `Key ${apiKey}`;
}

function findHeaderKey(headers: Record<string, string | null>, targetLower: string): string | undefined {
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === targetLower) return key;
	}
	return undefined;
}

export function normalizeFalAuthHeaders(
	headers: ProviderHeaders | undefined,
	apiKey: string | undefined,
): { headers: ProviderHeaders | undefined; passApiKey: string | undefined } {
	const merged: Record<string, string | null> = headers ? { ...headers } : {};
	const authKey = findHeaderKey(merged, "authorization");
	const existingAuth = authKey ? merged[authKey] : undefined;

	if (existingAuth === null) {
		return { headers: merged, passApiKey: apiKey };
	}

	if (typeof existingAuth === "string" && existingAuth.trim().length > 0) {
		if (apiKey && existingAuth.trim() === `Bearer ${apiKey}`) {
			if (authKey && authKey !== "Authorization") delete merged[authKey];
			merged.Authorization = buildFalAuthHeader(apiKey);
		}
		return { headers: merged, passApiKey: undefined };
	}

	if (apiKey && apiKey.trim().length > 0) {
		merged.Authorization = buildFalAuthHeader(apiKey.trim());
		return { headers: merged, passApiKey: undefined };
	}

	return { headers: Object.keys(merged).length > 0 ? merged : undefined, passApiKey: apiKey };
}

/**
 * Single Source of Truth for FAL API key resolution.
 *
 * Precedence:
 * 1. Pi-managed credential (`--api-key`, `auth.json` from `/login`, or `models.json`).
 *    When present, it owns the provider (no silent fallback if unresolved).
 * 2. Configured non-secret `apiKeyEnv` from `fal-provider.json` (project -> global).
 *    When set, only that env var is checked (no silent fallback to defaults).
 * 3. Default ambient env vars (`FAL_API_KEY`, then `FAL_KEY`).
 */
export async function resolveFalAuth(input: {
	ctx: AuthContext;
	credential?: ApiKeyCredential;
	configApiKeyEnv?: string;
	rawStoredCredential?: Credential;
	signal: AbortSignal;
}): Promise<FalAuthResolution> {
	const { ctx, credential, configApiKeyEnv, rawStoredCredential, signal } = input;
	signal.throwIfAborted();

	if (credential !== undefined) {
		const storedEnvVar =
			rawStoredCredential?.type === "api_key"
				? extractEnvRefFromStoredKey(rawStoredCredential.key)
				: undefined;
		const key = credential.key?.trim();
		if (key && key.length > 0) {
			return {
				ok: true,
				apiKey: key,
				headers: { Authorization: buildFalAuthHeader(key) },
				env: credential.env,
				source: storedEnvVar ?? "stored credential",
				origin: storedEnvVar ? "stored:env" : "stored:manual",
				...(storedEnvVar ? { envVar: storedEnvVar } : {}),
			};
		}
		return {
			ok: false,
			reason: "stored_unresolved",
			...(storedEnvVar ? { envVar: storedEnvVar } : {}),
		};
	}

	const configuredEnvVar = normalizeEnvVarName(configApiKeyEnv);
	if (configuredEnvVar) {
		const val = await ctx.env(configuredEnvVar);
		signal.throwIfAborted();
		const key = val?.trim();
		if (key && key.length > 0) {
			return {
				ok: true,
				apiKey: key,
				headers: { Authorization: buildFalAuthHeader(key) },
				source: configuredEnvVar,
				origin: "config:env",
				envVar: configuredEnvVar,
			};
		}
		return {
			ok: false,
			reason: "config_env_unset",
			envVar: configuredEnvVar,
		};
	}

	for (const envVar of DEFAULT_FAL_ENV_VARS) {
		const val = await ctx.env(envVar);
		signal.throwIfAborted();
		const key = val?.trim();
		if (key && key.length > 0) {
			return {
				ok: true,
				apiKey: key,
				headers: { Authorization: buildFalAuthHeader(key) },
				source: envVar,
				origin: "ambient:env",
				envVar,
			};
		}
	}

	return { ok: false, reason: "unconfigured" };
}

/**
 * Shared `/login` and Pi Web flow for saving a FAL credential:
 * - Method 1: Environment variable name (`$VAR_NAME` stored in `auth.json`, no secret on disk)
 * - Method 2: Manual full key entry (escaped literal stored in `auth.json` with mode 0600)
 */
export async function runFalApiKeyLogin(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
	interaction.signal.throwIfAborted();
	const method = await interaction.prompt({
		type: "select",
		message: "Choose how to configure the FAL API key",
		options: [
			{
				id: "env",
				label: "Environment variable",
				description: "Specify an env var name (e.g. FAL_API_KEY) — no secret written to disk",
			},
			{
				// Pi Web auto-selects this ID before supplying the submitted key.
				id: "api-key",
				label: "Enter full API key manually",
				description: "Store the full key in Pi's auth.json (mode 0600)",
			},
		],
	});
	interaction.signal.throwIfAborted();

	if (method === "env") {
		const rawName = await interaction.prompt({
			type: "text",
			message: "Enter environment variable name",
			placeholder: "FAL_API_KEY",
		});
		interaction.signal.throwIfAborted();
		const envVar = normalizeEnvVarName(rawName);
		if (!envVar) {
			throw new Error(
				"Invalid environment variable name. Use letters, digits, and underscores (e.g. FAL_API_KEY).",
			);
		}
		return { type: "api_key", key: encodeAuthStorageEnvRef(envVar) };
	}

	const rawKey = await interaction.prompt({
		type: "secret",
		message: "Enter full FAL API key or $VAR environment reference",
	});
	interaction.signal.throwIfAborted();
	const key = rawKey.trim();
	if (!key) {
		throw new Error("FAL API key must not be empty.");
	}
	const envVar = extractEnvRefFromStoredKey(key);
	return { type: "api_key", key: envVar ? encodeAuthStorageEnvRef(envVar) : encodeAuthStorageLiteral(key) };
}

export async function inspectFalAuthStatus(input: {
	stateManager: FalAuthConfigState;
	agentDir?: string;
	env?: (name: string) => Promise<string | undefined> | string | undefined;
	signal?: AbortSignal;
}): Promise<FalAuthStatusReport> {
	const agentDir = input.agentDir ?? getAgentDir();
	const signal = input.signal ?? new AbortController().signal;
	const envReader = input.env ?? ((name: string) => process.env[name]);
	const rawStored = readStoredCredential(FAL_PROVIDER_ID, join(agentDir, "auth.json"));
	const configEnv = input.stateManager.getEffectiveApiKeyEnv();
	const warnings: string[] = [];
	if (configEnv.warning) warnings.push(configEnv.warning);

	let credentialForResolution: ApiKeyCredential | undefined;
	let isCommandCredential = false;
	if (rawStored?.type === "api_key") {
		const rawKey = rawStored.key;
		const envRef = extractEnvRefFromStoredKey(rawKey);
		if (envRef) {
			const resolved = await envReader(envRef);
			credentialForResolution = {
				type: "api_key",
				key: resolved?.trim() ? resolved.trim() : undefined,
				env: rawStored.env,
			};
		} else if (typeof rawKey === "string" && rawKey.startsWith("!")) {
			isCommandCredential = true;
			credentialForResolution = { type: "api_key", key: "<command>", env: rawStored.env };
		} else if (typeof rawKey === "string" && rawKey.trim().length > 0) {
			credentialForResolution = {
				type: "api_key",
				key: decodeAuthStorageLiteral(rawKey.trim()),
				env: rawStored.env,
			};
		} else {
			credentialForResolution = { type: "api_key", key: undefined, env: rawStored.env };
		}
	}

	const resolution = await resolveFalAuth({
		ctx: {
			env: async (name) => {
				if (credentialForResolution?.env?.[name]) return credentialForResolution.env[name];
				const v = await envReader(name);
				return v || undefined;
			},
			fileExists: async () => false,
		},
		credential: credentialForResolution,
		configApiKeyEnv: configEnv.envVar,
		rawStoredCredential: rawStored,
		signal,
	});

	const hasStoredCredential = rawStored !== undefined;
	if (hasStoredCredential && configEnv.envVar) {
		warnings.push(
			`Pi's auth.json entry for "fal" takes precedence over apiKeyEnv (${configEnv.envVar}) in fal-provider.json. Run /logout if you want fal-provider.json to control it.`,
		);
	}

	let summary: string;
	if (resolution.ok) {
		switch (resolution.origin) {
			case "stored:env":
				summary = `configured via auth.json (env: ${resolution.envVar})`;
				break;
			case "stored:manual":
				summary = isCommandCredential
					? "configured via auth.json (!command)"
					: `configured via auth.json (manual key, ${maskApiKey(resolution.apiKey)})`;
				break;
			case "config:env":
				summary = `configured via fal-provider.json (env: ${resolution.envVar})`;
				break;
			case "ambient:env":
				summary = `configured via default env (${resolution.envVar})`;
				break;
		}
	} else if (resolution.reason === "stored_unresolved") {
		summary = resolution.envVar
			? `not resolved — auth.json references env var ${resolution.envVar}, which is not set`
			: "not resolved — stored entry in auth.json is empty";
	} else if (resolution.reason === "config_env_unset") {
		summary = `not configured — apiKeyEnv (${resolution.envVar}) in fal-provider.json is not set`;
	} else {
		summary = "not configured — run /login (select FAL), /fal api-key env <VAR>, or set FAL_API_KEY";
	}

	return {
		configured: resolution.ok,
		resolution,
		summary,
		warnings,
		configEnvVar: configEnv.envVar,
		configEnvSource: configEnv.source,
		hasStoredCredential,
	};
}
