import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

function hasPiRuntime(nodeModulesDir: string): boolean {
	return existsSync(join(nodeModulesDir, "@earendil-works", "pi-coding-agent", "dist", "index.js"));
}

function resolvePiNodeModules(): string {
	const explicit = process.env.PI_NODE_MODULES?.trim();
	if (explicit && hasPiRuntime(explicit)) {
		return explicit;
	}

	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const currentDir = join(agentDir, "install", "current", "node_modules");
	if (hasPiRuntime(currentDir)) {
		return currentDir;
	}

	const releasesDir = join(agentDir, "install", "releases");
	if (existsSync(releasesDir)) {
		const versions = readdirSync(releasesDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }));
		for (const version of versions) {
			const candidate = join(releasesDir, version, "node_modules");
			if (hasPiRuntime(candidate)) {
				return candidate;
			}
		}
	}

	try {
		const req = createRequire(import.meta.url);
		const pkgPath = req.resolve("@earendil-works/pi-coding-agent/package.json");
		return dirname(dirname(dirname(pkgPath)));
	} catch {
		throw new Error(
			"Could not locate Pi runtime modules. Set PI_NODE_MODULES or PI_CODING_AGENT_DIR before running tests.",
		);
	}
}

const PI_NODE_MODULES = resolvePiNodeModules();
const PI_AI_EXT_VIEW = pathToFileURL(
	join(PI_NODE_MODULES, "@earendil-works", "pi-coding-agent", "dist", "core", "extensions", "pi-ai-extension-view.js"),
).href;
const PI_CODING_AGENT = pathToFileURL(
	join(PI_NODE_MODULES, "@earendil-works", "pi-coding-agent", "dist", "index.js"),
).href;
const PI_TUI = pathToFileURL(
	join(PI_NODE_MODULES, "@earendil-works", "pi-tui", "dist", "index.js"),
).href;
const RESOLVE_CONFIG_VALUE = pathToFileURL(
	join(PI_NODE_MODULES, "@earendil-works", "pi-coding-agent", "dist", "core", "resolve-config-value.js"),
).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (!context.parentURL?.includes("/node_modules/")) {
			if (specifier === "@earendil-works/pi-ai" || specifier === "@earendil-works/pi-ai/compat") {
				return { url: PI_AI_EXT_VIEW, shortCircuit: true };
			}
			if (specifier === "@earendil-works/pi-coding-agent") {
				return { url: PI_CODING_AGENT, shortCircuit: true };
			}
			if (specifier === "@earendil-works/pi-tui") {
				return { url: PI_TUI, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	},
});

const {
	encodeAuthStorageEnvRef,
	encodeAuthStorageLiteral,
	extractEnvRefFromStoredKey,
	inspectFalAuthStatus,
	normalizeEnvVarName,
	resolveFalAuth,
	runFalApiKeyLogin,
} = await import("../auth.ts");
const { parseCatalogResponse, prioritizeFalModels, toFalCatalogEntry, openRouterPricingToModelCost } = await import("../catalog.ts");
const { isVirtualModel, updateFalStatusBar } = await import("../commands.ts");
const {
	FalStateManager,
	buildProviderRoutingObject,
	getGlobalConfigPath,
	loadJsonConfig,
	mergeRequestParams,
	reconstructSessionOverride,
} = await import("../config.ts");
const {
	applyFalPayloadTransforms,
	createFalProvider,
	normalizeFalAuthHeaders,
	sanitizeFalErrorMessage,
} = await import("../provider.ts");
const { createVirtualProfileController, isTransientRetryableError } = await import("../virtual-profiles.ts");
const { normalizeContext } = await import(PI_AI_EXT_VIEW);
const { ModelRuntime } = await import(PI_CODING_AGENT);
const { resolveConfigValue } = await import(RESOLVE_CONFIG_VALUE);

test("catalog parsing sets maxTokens = contextWindow = context_length and filters correctly", () => {
	const parsed = parseCatalogResponse({
		data: [
			{
				id: "qwen/qwen4-35b-a3b",
				name: "Qwen: Qwen4 35B A3B",
				context_length: 1048576,
				top_provider: { context_length: 1048576, max_completion_tokens: 65536 },
				architecture: { input_modalities: ["text", "image", "video"], output_modalities: ["text"] },
				pricing: { prompt: "0.00000006", completion: "0.00000036", input_cache_read: "0.000000003" },
				supported_parameters: ["reasoning", "reasoning_effort", "tools"],
				endpoints: ["/api/v1/chat/completions", "/api/v1/responses"],
				reasoning: {
					mandatory: false,
					default_enabled: true,
					supported_efforts: ["xhigh", "high", "low", "none"],
					default_effort: "high",
				},
			},
			{
				id: "openai/gpt-5.2-codex",
				name: "OpenAI: GPT-5.2-Codex",
				context_length: 400000,
				top_provider: { context_length: 400000, max_completion_tokens: 128000 },
				architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
				pricing: { prompt: "0.00000175", completion: "0.000014" },
				supported_parameters: ["reasoning", "verbosity", "tools"],
				endpoints: ["/api/v1/responses"],
				reasoning: {
					mandatory: true,
					supported_efforts: ["xhigh", "high", "medium", "low"],
				},
			},
			{
				id: "plain/text-only",
				name: "Plain Text",
				context_length: 32768,
				top_provider: { max_completion_tokens: 4096 },
				architecture: { input_modalities: ["text"], output_modalities: ["text"] },
				supported_parameters: ["temperature"],
				endpoints: ["/api/v1/responses"],
			},
			{
				id: "openai/gpt-6.2-sol:batch",
				name: "Batch Only",
				context_length: 400000,
				endpoints: ["/api/v1/responses"],
			},
			{
				id: "openrouter/auto",
				name: "OpenRouter: Auto",
				context_length: 200000,
				endpoints: ["/api/v1/responses"],
			},
			{
				id: "chat-only/model",
				name: "Chat Only",
				context_length: 64000,
				endpoints: ["/api/v1/chat/completions"],
			},
		],
	});

	assert.equal(parsed.models.length, 3);
	const qwen = parsed.models.find((m) => m.id === "qwen/qwen4-35b-a3b")!;
	assert.equal(qwen.provider, "fal");
	assert.equal(qwen.contextWindow, 1048576);
	assert.equal(qwen.maxTokens, 1048576);
	assert.deepEqual(qwen.input, ["text", "image"]);
	assert.equal(qwen.reasoning, true);
	assert.deepEqual(qwen.thinkingLevelMap, {
		off: "none",
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: "xhigh",
		max: null,
	});
	assert.equal(qwen.cost.input, 0.06);
	assert.equal(qwen.cost.output, 0.36);
	assert.equal(qwen.cost.cacheRead, 0.003);

	const codex = parsed.models.find((m) => m.id === "openai/gpt-5.2-codex")!;
	assert.equal(codex.contextWindow, 400000);
	assert.equal(codex.maxTokens, 400000);
	assert.equal(codex.thinkingLevelMap?.off, null);
	assert.equal(codex.compat?.supportsDeveloperRole, true);

	const plain = parsed.models.find((m) => m.id === "plain/text-only")!;
	assert.equal(plain.reasoning, false);
	assert.equal(plain.maxTokens, 32768);
	assert.deepEqual(plain.input, ["text"]);
});

test("pricing conversion includes prompt-length tiers and omits time-of-day tiers", () => {
	const cost = openRouterPricingToModelCost({
		prompt: "0.000003",
		completion: "0.000015",
		overrides: [
			{ min_prompt_tokens: 200000, prompt: "0.000006", completion: "0.0000225" },
			{ min_prompt_tokens: 100000, utc_start: "00:00", prompt: "0.000001" },
		],
	});
	assert.equal(cost.input, 3);
	assert.equal(cost.output, 15);
	assert.equal(cost.tiers?.length, 1);
	assert.equal(cost.tiers?.[0]?.inputTokensAbove, 200000);
	assert.equal(cost.tiers?.[0]?.input, 6);
});

test("auth header normalization uses Authorization: Key without Bearer", () => {
	const a = normalizeFalAuthHeaders(undefined, "fal-secret-123");
	assert.equal(a.headers?.Authorization, "Key fal-secret-123");
	assert.equal(a.passApiKey, undefined);

	const b = normalizeFalAuthHeaders({ Authorization: "Bearer fal-secret-123", "X-Test": "1" }, "fal-secret-123");
	assert.equal(b.headers?.Authorization, "Key fal-secret-123");
	assert.equal(b.headers?.["X-Test"], "1");
	assert.equal(b.passApiKey, undefined);

	const c = normalizeFalAuthHeaders({ authorization: "Key custom" }, undefined);
	assert.equal(c.headers?.authorization, "Key custom");
	assert.equal(c.passApiKey, undefined);
});

test("payload transforms inject provider routing, verbosity, reasoning, sampling, and extraParams", () => {
	const { model, meta } = toFalCatalogEntry({
		id: "anthropic/claude-sonnet-4.6",
		name: "Claude Sonnet 4.6",
		context_length: 1000000,
		supported_parameters: ["reasoning", "reasoning_effort", "verbosity"],
		reasoning: { mandatory: false, supported_efforts: ["max", "high", "medium", "low"] },
	})!;

	const routing = buildProviderRoutingObject({
		serviceProvider: ["anthropic", "bedrock"],
		providerRouting: { allow_fallbacks: false, zdr: true },
	});
	assert.deepEqual(routing, {
		only: ["anthropic", "bedrock"],
		allow_fallbacks: false,
		zdr: true,
	});

	const transformed = applyFalPayloadTransforms(
		{
			model: model.id,
			input: [],
			prompt_cache_retention: "24h",
			reasoning: { effort: "none" },
		},
		model,
		{
			serviceProvider: "anthropic",
			verbosity: "low",
			reasoningEffort: "high",
			reasoningSummary: "detailed",
			topP: 0.9,
			seed: 42,
			fallbackModels: ["openai/gpt-5.2-codex"],
			extraParams: { custom_flag: true, model: "must-not-override" },
		},
		meta,
		{ sessionId: "sess-123", cacheRetention: "short" },
	);

	assert.equal(transformed.prompt_cache_retention, undefined);
	assert.equal(transformed.session_id, "sess-123");
	assert.deepEqual(transformed.provider, { order: ["anthropic"] });
	assert.deepEqual(transformed.text, { verbosity: "low" });
	assert.deepEqual(transformed.reasoning, { effort: "high", summary: "detailed" });
	assert.ok(Array.isArray(transformed.include) && transformed.include.includes("reasoning.encrypted_content"));
	assert.equal(transformed.top_p, 0.9);
	assert.equal(transformed.seed, 42);
	assert.deepEqual(transformed.models, ["openai/gpt-5.2-codex"]);
	assert.equal(transformed.custom_flag, true);
	assert.equal(transformed.model, model.id);

	// Off when model doesn't support explicit "none" effort -> { enabled: false }
	const offTransformed = applyFalPayloadTransforms(
		{ model: model.id, input: [], reasoning: { effort: "none" } },
		model,
		{},
		meta,
	);
	assert.deepEqual(offTransformed.reasoning, { enabled: false });
});

test("end-to-end streamSimple through openAIResponsesApi sends Key auth, configured body, and captures fal usage.cost", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "fal-ext-test-"));
	try {
		const stateManager = new FalStateManager();
		stateManager.setGlobalConfig({
			defaults: {
				serviceProvider: "deepinfra",
				verbosity: "high",
				maxTokens: 2048,
			},
		});

		const { model, meta } = toFalCatalogEntry({
			id: "qwen/qwen4-35b-a3b",
			name: "Qwen4 35B A3B",
			context_length: 1048576,
			pricing: { prompt: "0.00000006", completion: "0.00000036" },
			supported_parameters: ["reasoning", "reasoning_effort", "verbosity"],
			reasoning: { supported_efforts: ["xhigh", "high", "low", "none"] },
		})!;

		const handle = createFalProvider({
			stateManager,
			initialModels: [model],
			initialMetaById: { [model.id]: meta },
			agentDir: tempDir,
		});

		let capturedUrl = "";
		let capturedHeaders: Record<string, string> = {};
		let capturedBody: Record<string, unknown> = {};

		const sseEvents = [
			{
				type: "response.created",
				response: { id: "resp_fal_1", status: "in_progress" },
			},
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", content: [] },
			},
			{
				type: "response.output_text.delta",
				output_index: 0,
				content_index: 0,
				delta: "Hello from FAL!",
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello from FAL!", annotations: [] }],
				},
			},
			{
				type: "response.completed",
				response: {
					id: "resp_fal_1",
					status: "completed",
					output: [],
					usage: {
						input_tokens: 12,
						input_tokens_details: { cached_tokens: 2 },
						output_tokens: 5,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: 17,
						cost: 0.004321,
					},
				},
			},
		];

		const sseText = sseEvents.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

		const mockFetch: typeof fetch = async (input, init) => {
			capturedUrl = String(input);
			capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
			capturedBody = JSON.parse(String(init?.body ?? "{}"));
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(sseText));
						controller.close();
					},
				}),
				{
					status: 200,
					headers: { "content-type": "text/event-stream" },
				},
			);
		};

		const transcript = normalizeContext({
			systemPrompt: "You are helpful.",
			messages: [{ role: "user", content: "Hi", timestamp: Date.now() }],
		});

		const stream = handle.provider.streamSimple(model, transcript, {
			apiKey: "fal-live-secret-key",
			fetch: mockFetch,
			sessionId: "session-abc",
			reasoning: "off",
		});

		const finalMsg = await stream.result();
		assert.equal(capturedUrl, "https://fal.run/openrouter/router/openai/v1/responses");
		assert.equal(capturedHeaders.authorization, "Key fal-live-secret-key");
		assert.equal(capturedBody.model, "qwen/qwen4-35b-a3b");
		assert.equal(capturedBody.max_output_tokens, 2048);
		assert.equal(capturedBody.session_id, "session-abc");
		assert.deepEqual(capturedBody.provider, { order: ["deepinfra"] });
		assert.deepEqual(capturedBody.text, { verbosity: "high" });
		assert.deepEqual(capturedBody.reasoning, { effort: "none" });

		assert.equal(finalMsg.stopReason, "stop");
		assert.equal(finalMsg.content[0]?.type, "text");
		assert.equal((finalMsg.content[0] as { text: string }).text, "Hello from FAL!");
		assert.equal(finalMsg.usage.cost.total, 0.004321);
		assert.equal(finalMsg.usage.cost.totalFromProvider, true);

		assert.equal(sanitizeFalErrorMessage("OpenRouter error: rate limit"), "FAL upstream error: rate limit");
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("config precedence and branch reconstruction order layers accurately", () => {
	const merged = mergeRequestParams(
		{ verbosity: "low", temperature: 0.7, providerRouting: { allow_fallbacks: true, ignore: ["a"] } },
		{ verbosity: "high", providerRouting: { order: ["b"] } },
		{ temperature: null as unknown as undefined },
	);
	assert.equal(merged.verbosity, "high");
	assert.equal(merged.temperature, undefined);
	assert.deepEqual(merged.providerRouting, { allow_fallbacks: true, ignore: ["a"], order: ["b"] });

	const branch = [
		{
			type: "custom" as const,
			id: "1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			customType: "fal-provider-config",
			data: { defaultModel: "qwen/qwen4-35b-a3b", defaults: { verbosity: "low", maxTokens: 4096 } },
		},
		{
			type: "custom" as const,
			id: "2",
			parentId: "1",
			timestamp: "2026-01-01T00:01:00Z",
			customType: "fal-provider-config",
			data: { defaults: { maxTokens: null } },
		},
	];
	const reconstructed = reconstructSessionOverride(branch);
	assert.equal(reconstructed.defaultModel, "qwen/qwen4-35b-a3b");
	assert.equal(reconstructed.defaults?.verbosity, "low");
	assert.equal(reconstructed.defaults?.maxTokens, undefined);
});

test("virtual profile routing handles sticky continuation, transient retry fallback, and state stability", async () => {
	const stateManager = new FalStateManager();
	stateManager.setGlobalConfig({
		defaultModel: "qwen/qwen4-35b-a3b",
		profiles: {
			coding: {
				model: "anthropic/claude-sonnet-4.6",
				reasoningEffort: "high",
				fallbackModels: ["openai/gpt-5.2-codex"],
			},
		},
	});

	const m1 = toFalCatalogEntry({
		id: "qwen/qwen4-35b-a3b",
		name: "Qwen4",
		context_length: 1048576,
		reasoning: { supported_efforts: ["high", "low", "none"] },
	})!.model;
	const m2 = toFalCatalogEntry({
		id: "anthropic/claude-sonnet-4.6",
		name: "Claude Sonnet 4.6",
		context_length: 1000000,
		reasoning: { supported_efforts: ["max", "high", "medium", "low"] },
	})!.model;
	const m3 = toFalCatalogEntry({
		id: "openai/gpt-5.2-codex",
		name: "GPT-5.2-Codex",
		context_length: 400000,
		reasoning: { mandatory: true, supported_efforts: ["xhigh", "high", "medium", "low"] },
	})!.model;

	const falHandle = createFalProvider({
		stateManager,
		initialModels: [m1, m2, m3],
		initialMetaById: {},
	});

	const registeredVirtuals = new Map<string, any>();
	const fakePi = {
		registerVirtualModel(def: any) {
			registeredVirtuals.set(def.id, def);
		},
		unregisterVirtualModel(_provider: string, id: string) {
			registeredVirtuals.delete(id);
		},
	} as any;

	const { syncVirtualProfiles } = createVirtualProfileController(fakePi, stateManager, falHandle);
	syncVirtualProfiles();

	assert.ok(registeredVirtuals.has("default"));
	assert.ok(registeredVirtuals.has("coding"));

	const codingDef = registeredVirtuals.get("coding");
	const fakeCtx = {
		modelRegistry: {
			find(provider: string, id: string) {
				if (provider !== "fal") return undefined;
				return [m1, m2, m3].find((m) => m.id === id);
			},
		},
		sessionManager: { getSessionId: () => "sess-1" },
	} as any;

	// User turn routes to primary coding model
	const r1 = await codingDef.route(
		{
			model: codingDef,
			thinkingLevel: "low",
			reason: "user",
			messages: [],
		},
		fakeCtx,
	);
	assert.equal(r1.model.id, "anthropic/claude-sonnet-4.6");
	assert.equal(r1.thinkingLevel, "high");
	assert.equal(stateManager.consumeActiveProfileRoute("sess-1", "anthropic/claude-sonnet-4.6"), "coding");

	// Continuation keeps previous model and exact state reference
	const prevState = r1.state;
	const r2 = await codingDef.route(
		{
			model: codingDef,
			thinkingLevel: "low",
			reason: "continuation",
			previous: { model: m2, thinkingLevel: "high" },
			state: prevState,
			messages: [],
		},
		fakeCtx,
	);
	assert.equal(r2.model.id, "anthropic/claude-sonnet-4.6");
	assert.equal(r2.state, prevState);

	// Transient 503 retry rotates to fallback model
	const r3 = await codingDef.route(
		{
			model: codingDef,
			thinkingLevel: "low",
			reason: "retry",
			failed: {
				model: m2,
				thinkingLevel: "high",
				message: {
					role: "assistant",
					content: [],
					api: "openai-responses",
					provider: "fal",
					model: m2.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "error",
					errorMessage: "FAL API error (503): service unavailable",
					timestamp: Date.now(),
				},
			},
			state: prevState,
			messages: [],
		},
		fakeCtx,
	);
	assert.equal(r3.model.id, "openai/gpt-5.2-codex");

	// Context overflow must NOT be treated as transient fallback error
	assert.equal(
		isTransientRetryableError(
			{
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "fal",
				model: m2.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error",
				errorMessage: "This endpoint's maximum context length is 1000000 tokens",
				timestamp: Date.now(),
			},
			1000000,
		),
		false,
	);
});

test("env var normalization, env-ref extraction, and Pi auth.json literal round-trip", () => {
	assert.equal(normalizeEnvVarName("MY_FAL_KEY"), "MY_FAL_KEY");
	assert.equal(normalizeEnvVarName("$MY_FAL_KEY"), "MY_FAL_KEY");
	assert.equal(normalizeEnvVarName("${MY_FAL_KEY}"), "MY_FAL_KEY");
	assert.equal(normalizeEnvVarName("123_INVALID"), undefined);
	assert.equal(normalizeEnvVarName("bad-name"), undefined);
	assert.equal(normalizeEnvVarName(""), undefined);

	assert.equal(extractEnvRefFromStoredKey("$CUSTOM_FAL"), "CUSTOM_FAL");
	assert.equal(extractEnvRefFromStoredKey("${CUSTOM_FAL}"), "CUSTOM_FAL");
	assert.equal(extractEnvRefFromStoredKey("$$CUSTOM_FAL"), undefined);
	assert.equal(extractEnvRefFromStoredKey("literal-key"), undefined);

	assert.equal(encodeAuthStorageEnvRef("MY_FAL_KEY"), "$MY_FAL_KEY");

	for (const secret of [
		"fal_plain_key_123",
		"!leading_bang_secret",
		"key_with_$VAR_and_${BRACE}",
		"$!combo_key$123",
	]) {
		const encoded = encodeAuthStorageLiteral(secret);
		const decoded = resolveConfigValue(encoded, { VAR: "SHOULD_NOT_EXPAND", BRACE: "NOPE" });
		assert.equal(decoded, secret);
	}
});

test("runFalApiKeyLogin supports both env var and manual full key methods", async () => {
	const envCred = await runFalApiKeyLogin({
		signal: new AbortController().signal,
		async prompt(p) {
			if (p.type === "select") return "env";
			return "$CUSTOM_FAL_ENV";
		},
		notify() {},
	});
	assert.deepEqual(envCred, { type: "api_key", key: "$CUSTOM_FAL_ENV" });

	const manualCred = await runFalApiKeyLogin({
		signal: new AbortController().signal,
		async prompt(p) {
			if (p.type === "select") return "api-key";
			return "!my$secret";
		},
		notify() {},
	});
	assert.deepEqual(manualCred, { type: "api_key", key: "$!my$$secret" });

	await assert.rejects(() =>
		runFalApiKeyLogin({
			signal: new AbortController().signal,
			async prompt(p) {
				if (p.type === "select") return "env";
				return "not-valid-name";
			},
			notify() {},
		}),
	);
});

test("Pi Web can save a FAL key or env reference and the runtime reports its auth status", async (t) => {
	const env = {
		...process.env,
		FAL_API_KEY: "",
		FAL_KEY: "",
		FAL_TEST_CONFIG_KEY: "configured-key",
		FAL_TEST_STORED_KEY: "stored-env-key",
	};
	t.mock.property(process, "env", env);
	const agentDir = mkdtempSync(join(tmpdir(), "fal-web-auth-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const authPath = join(agentDir, "auth.json");
	writeFileSync(authPath, "{}");
	const stateManager = new FalStateManager();
	const { provider } = createFalProvider({ stateManager, initialModels: [], initialMetaById: {}, agentDir });
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
	runtime.registerNativeProvider(provider);
	const refresh = () => runtime.refresh({ allowNetwork: false });
	const status = () => runtime.getProviderAuthStatus("fal");
	const key = async () => (await runtime.getAuth("fal"))?.auth.apiKey;
	await refresh();
	assert.deepEqual(status(), { configured: false });

	stateManager.setGlobalConfig({ apiKeyEnv: "FAL_TEST_CONFIG_KEY" });
	env.FAL_API_KEY = "ambient-key";
	await refresh();
	assert.deepEqual(status(), { configured: true, source: "environment", label: "FAL_TEST_CONFIG_KEY" });
	assert.equal(await key(), "configured-key");
	stateManager.setGlobalConfig({});
	await refresh();
	assert.deepEqual(status(), { configured: true, source: "environment", label: "FAL_API_KEY" });
	assert.equal(await key(), "ambient-key");

	const login = runtime.getProvider("fal")?.auth.apiKey?.login;
	assert.ok(login);
	for (const [input, storedKey, resolvedKey] of [
		[" !my$secret ", "$!my$$secret", "!my$secret"],
		[" ${FAL_TEST_STORED_KEY} ", "$FAL_TEST_STORED_KEY", "stored-env-key"],
	]) {
		let promptedForSecret = false;
		const credential = await login({
			signal: new AbortController().signal,
			notify() {},
			async prompt(prompt) {
				// Pi Web supplies one secret and only auto-selects these built-in option IDs.
				if (prompt.type === "select") {
					const option = prompt.options.find(({ id }) => id === "api-key" || id === "bearer-token");
					assert.ok(option, "Pi Web cannot answer this FAL login selection");
					return option.id;
				}
				assert.equal(prompt.type, "secret");
				assert.equal(promptedForSecret, false);
				promptedForSecret = true;
				return input.trim();
			},
		});
		assert.equal(promptedForSecret, true);
		assert.deepEqual(credential, { type: "api_key", key: storedKey });
		// Pi Web writes the returned credential to auth.json before refreshing the runtime.
		writeFileSync(authPath, JSON.stringify({ fal: credential }));
		await refresh();
		assert.deepEqual(status(), { configured: true, source: "stored" });
		assert.equal((await runtime.listCredentials()).find(({ providerId }) => providerId === "fal")?.type, "api_key");
		assert.equal(await key(), resolvedKey);
	}

	env.FAL_TEST_STORED_KEY = "";
	assert.equal(await runtime.checkAuth("fal"), undefined);
	assert.equal(await key(), undefined);
});

test("resolveFalAuth enforces SSOT precedence with no silent fallback on unresolved entries", async () => {
	const makeCtx = (vars: Record<string, string | undefined>) => ({
		async env(name: string) {
			return vars[name];
		},
		async fileExists() {
			return false;
		},
	});
	const signal = new AbortController().signal;

	// 1. Stored auth.json $ENV_VAR resolved -> source is env var name
	const rStoredEnv = await resolveFalAuth({
		ctx: makeCtx({ MY_FAL: "key-1", FAL_API_KEY: "ambient-key" }),
		credential: { type: "api_key", key: "key-1" },
		rawStoredCredential: { type: "api_key", key: "$MY_FAL" },
		configApiKeyEnv: "CFG_FAL",
		signal,
	});
	assert.equal(rStoredEnv.ok, true);
	if (rStoredEnv.ok) {
		assert.equal(rStoredEnv.origin, "stored:env");
		assert.equal(rStoredEnv.source, "MY_FAL");
		assert.equal(rStoredEnv.headers.Authorization, "Key key-1");
	}

	// 2. Stored auth.json $ENV_VAR unset -> unresolved, NO fallback to ambient FAL_API_KEY
	const rStoredUnresolved = await resolveFalAuth({
		ctx: makeCtx({ FAL_API_KEY: "ambient-key" }),
		credential: { type: "api_key", key: undefined },
		rawStoredCredential: { type: "api_key", key: "$MY_FAL" },
		signal,
	});
	assert.deepEqual(rStoredUnresolved, {
		ok: false,
		reason: "stored_unresolved",
		envVar: "MY_FAL",
	});

	// 3. Stored auth.json manual key -> source is "stored credential"
	const rStoredManual = await resolveFalAuth({
		ctx: makeCtx({}),
		credential: { type: "api_key", key: "manual-key" },
		rawStoredCredential: { type: "api_key", key: "manual-key" },
		signal,
	});
	assert.equal(rStoredManual.ok, true);
	if (rStoredManual.ok) {
		assert.equal(rStoredManual.origin, "stored:manual");
		assert.equal(rStoredManual.source, "stored credential");
	}

	// 4. fal-provider.json apiKeyEnv set -> resolves from that env var
	const rConfigEnv = await resolveFalAuth({
		ctx: makeCtx({ CFG_FAL: "cfg-key", FAL_API_KEY: "ambient-key" }),
		configApiKeyEnv: "CFG_FAL",
		signal,
	});
	assert.equal(rConfigEnv.ok, true);
	if (rConfigEnv.ok) {
		assert.equal(rConfigEnv.origin, "config:env");
		assert.equal(rConfigEnv.source, "CFG_FAL");
		assert.equal(rConfigEnv.apiKey, "cfg-key");
	}

	// 5. fal-provider.json apiKeyEnv unset -> NO silent fallback to FAL_API_KEY
	const rConfigUnset = await resolveFalAuth({
		ctx: makeCtx({ FAL_API_KEY: "ambient-key" }),
		configApiKeyEnv: "CFG_FAL",
		signal,
	});
	assert.deepEqual(rConfigUnset, {
		ok: false,
		reason: "config_env_unset",
		envVar: "CFG_FAL",
	});

	// 6. Ambient fallback FAL_API_KEY -> FAL_KEY
	const rAmbient = await resolveFalAuth({
		ctx: makeCtx({ FAL_KEY: "fallback-fal-key" }),
		signal,
	});
	assert.equal(rAmbient.ok, true);
	if (rAmbient.ok) {
		assert.equal(rAmbient.origin, "ambient:env");
		assert.equal(rAmbient.source, "FAL_KEY");
		assert.equal(rAmbient.apiKey, "fallback-fal-key");
	}
});

test("plaintext apiKey in fal-provider.json is rejected and external apiKeyEnv edits hot-reload cleanly", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "fal-auth-cfg-"));
	try {
		const globalPath = getGlobalConfigPath(tempDir);
		writeFileSync(globalPath, JSON.stringify({ apiKey: "plaintext-should-be-ignored", apiKeyEnv: "CUSTOM_ENV" }), "utf8");
		const loaded = loadJsonConfig(globalPath);
		assert.ok(loaded.warning?.includes("Ignored plaintext \"apiKey\""));
		assert.equal((loaded.config as Record<string, unknown>).apiKey, undefined);
		assert.equal(loaded.config.apiKeyEnv, "CUSTOM_ENV");

		const stateManager = new FalStateManager();
		stateManager.setGlobalConfig(loaded.config, globalPath);
		const projWarn = stateManager.setProjectConfig({ apiKey: "secret" } as any, "project.json");
		assert.ok(projWarn?.includes("Ignored plaintext \"apiKey\""));

		const falHandle = createFalProvider({
			stateManager,
			initialModels: [],
			initialMetaById: {},
			agentDir: tempDir,
		});

		const envMap: Record<string, string> = { CUSTOM_ENV: "v1", OTHER_ENV: "v2" };
		const authCtx = { env: async (n: string) => envMap[n], fileExists: async () => false };
		const r1 = await falHandle.provider.auth.apiKey!.resolve({
			ctx: authCtx,
			signal: new AbortController().signal,
		});
		assert.equal(r1?.source, "CUSTOM_ENV");
		assert.equal(r1?.auth.apiKey, "v1");

		// External edit to fal-provider.json is picked up without /reload
		writeFileSync(globalPath, JSON.stringify({ apiKeyEnv: "OTHER_ENV" }), "utf8");
		const r2 = await falHandle.provider.auth.apiKey!.resolve({
			ctx: authCtx,
			signal: new AbortController().signal,
		});
		assert.equal(r2?.source, "OTHER_ENV");
		assert.equal(r2?.auth.apiKey, "v2");

		// inspectFalAuthStatus also reflects the SSOT status and warns when auth.json shadows apiKeyEnv
		writeFileSync(join(tempDir, "auth.json"), JSON.stringify({ fal: { type: "api_key", key: "stored-k" } }), "utf8");
		const report = await inspectFalAuthStatus({
			stateManager,
			agentDir: tempDir,
			env: (n) => envMap[n],
		});
		assert.equal(report.configured, true);
		assert.ok(report.summary.includes("auth.json"));
		assert.ok(report.warnings.some((w) => w.includes("takes precedence")));
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("updateFalStatusBar works in interactive UI mode for physical, virtual, and non-FAL models", () => {
	assert.equal(isVirtualModel({ api: "pi-virtual" }), true);
	assert.equal(isVirtualModel({ api: "openai-responses" }), false);

	const stateManager = new FalStateManager();
	stateManager.setGlobalConfig({
		defaultModel: "qwen/qwen4-35b-a3b",
		defaults: {
			serviceProvider: "deepinfra",
			reasoningEffort: "high",
			verbosity: "medium",
			maxTokens: 4096,
		},
	});

	const qwen = toFalCatalogEntry({
		id: "qwen/qwen4-35b-a3b",
		name: "Qwen4 35B A3B",
		context_length: 1048576,
		endpoints: ["/api/v1/responses"],
	})!;

	const falHandle = createFalProvider({
		stateManager,
		initialModels: [qwen.model],
		initialMetaById: { [qwen.model.id]: qwen.meta },
	});

	const recordedStatuses: Array<{ key: string; value: string | undefined }> = [];
	const makeCtx = (model: any) =>
		({
			hasUI: true,
			model,
			ui: {
				setStatus(key: string, value: string | undefined) {
					recordedStatuses.push({ key, value });
				},
			},
		}) as any;

	// Physical FAL model
	updateFalStatusBar(makeCtx(qwen.model), stateManager, falHandle);
	assert.equal(recordedStatuses.at(-1)?.key, "fal");
	assert.ok(recordedStatuses.at(-1)?.value?.startsWith("FAL["));
	assert.ok(recordedStatuses.at(-1)?.value?.includes("prefer deepinfra"));

	// Virtual FAL model (api === "pi-virtual")
	updateFalStatusBar(makeCtx({ provider: "fal", id: "default", api: "pi-virtual" }), stateManager, falHandle);
	assert.equal(recordedStatuses.at(-1)?.key, "fal");
	assert.ok(recordedStatuses.at(-1)?.value?.includes("default->qwen/qwen4-35b-a3b"));

	// Non-FAL model clears status
	updateFalStatusBar(makeCtx({ provider: "openai", id: "gpt-6.2-sol", api: "openai-responses" }), stateManager, falHandle);
	assert.equal(recordedStatuses.at(-1)?.key, "fal");
	assert.equal(recordedStatuses.at(-1)?.value, undefined);
});

test("catalog filtering excludes stealth/* by default and prioritizes default and curated models first", () => {
	const parsedDefault = parseCatalogResponse({
		data: [
			{ id: "stealth/tinsel-alpha", name: "Tinsel Alpha", context_length: 200000, endpoints: ["/api/v1/responses"] },
			{ id: "some/model:free", name: "Free Model", context_length: 32000, endpoints: ["/api/v1/responses"] },
			{ id: "zeta/paid-model", name: "Paid Model", context_length: 128000, endpoints: ["/api/v1/responses"] },
			{ id: "google/gemini-4-argon", name: "Gemini 4 Argon", context_length: 1048576, endpoints: ["/api/v1/responses"] },
			{ id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B A3B", context_length: 1048576, endpoints: ["/api/v1/responses"] },
			{ id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", context_length: 1000000, endpoints: ["/api/v1/responses"] },
		],
	});
	assert.equal(parsedDefault.models.some((m) => m.id === "stealth/tinsel-alpha"), false);
	assert.deepEqual(
		parsedDefault.models.map((m) => m.id),
		["anthropic/claude-opus-5.5", "google/gemini-4-argon", "qwen/qwen4-35b-a3b", "zeta/paid-model", "some/model:free"],
	);

	const parsedWithStealth = parseCatalogResponse(
		{
			data: [
				{ id: "stealth/tinsel-alpha", name: "Tinsel Alpha", context_length: 200000, endpoints: ["/api/v1/responses"] },
				{ id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B A3B", context_length: 1048576, endpoints: ["/api/v1/responses"] },
				{ id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", context_length: 1000000, endpoints: ["/api/v1/responses"] },
			],
		},
		{ includeStealthModels: true },
	);
	assert.equal(parsedWithStealth.models.some((m) => m.id === "stealth/tinsel-alpha"), true);

	const prioritized = prioritizeFalModels(parsedWithStealth.models, "stealth/tinsel-alpha");
	assert.equal(prioritized[0]?.id, "stealth/tinsel-alpha");

	const stateManager = new FalStateManager();
	const stealthEntry = parsedWithStealth.models.find((m) => m.id === "stealth/tinsel-alpha")!;
	const qwenEntry = parsedWithStealth.models.find((m) => m.id === "qwen/qwen4-35b-a3b")!;
	const opusEntry = parsedWithStealth.models.find((m) => m.id === "anthropic/claude-opus-5.5")!;
	const freeEntry = parsedDefault.models.find((m) => m.id === "some/model:free")!;
	const handle = createFalProvider({
		stateManager,
		initialModels: [stealthEntry, freeEntry, qwenEntry, opusEntry],
		initialMetaById: {},
	});
	const listed = handle.provider.getModels();
	assert.equal(listed.some((m) => m.id === "stealth/tinsel-alpha"), false);
	assert.equal(listed[0]?.id, "anthropic/claude-opus-5.5");
	assert.equal(listed.at(-1)?.id, "some/model:free");

	const customDefaultState = new FalStateManager();
	customDefaultState.setGlobalConfig({ defaultModel: "some/model:free" });
	const customHandle = createFalProvider({
		stateManager: customDefaultState,
		initialModels: [stealthEntry, freeEntry, qwenEntry, opusEntry],
		initialMetaById: {},
	});
	assert.equal(customHandle.provider.getModels()[0]?.id, "some/model:free");
});

test("sanitizeFalErrorMessage handles ZDR/provisional errors cleanly without mangling URLs", () => {
	const zdrError =
		'fal API error (404): {"message":"0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\\nZDR violation (account settings): 1 endpoint excluded; configurable at https://openrouter.ai/settings/privacy","code":404}';
	const sanitizedZdr = sanitizeFalErrorMessage(zdrError)!;
	assert.ok(sanitizedZdr.startsWith("fal API error (404): "));
	assert.match(sanitizedZdr, /Zero Data Retention \(ZDR\)/);
	assert.equal(/openrouter/i.test(sanitizedZdr), false);
	assert.equal(sanitizedZdr.includes("FAL upstream.ai"), false);

	const provisionalError =
		'fal API error (404): {"error":{"message":"No eligible endpoint remains for this request outside provisional providers, which your account settings exclude. To change this, visit: https://openrouter.ai/settings/privacy","code":404}}';
	const sanitizedProvisional = sanitizeFalErrorMessage(provisionalError)!;
	assert.ok(sanitizedProvisional.startsWith("fal API error (404): "));
	assert.match(sanitizedProvisional, /provisional providers/);
	assert.equal(/openrouter/i.test(sanitizedProvisional), false);
	assert.equal(sanitizedProvisional.includes("FAL upstream.ai"), false);

	const retiredError =
		'fal API error (404): {"error":{"message":"google/gemini-2.5-pro is no longer available on OpenRouter: no provider serves this model anymore. See available models at https://openrouter.ai/models","code":404}}';
	const sanitizedRetired = sanitizeFalErrorMessage(retiredError)!;
	assert.ok(sanitizedRetired.startsWith("fal API error (404): "));
	assert.ok(sanitizedRetired.includes("FAL upstream"));
	assert.equal(/openrouter/i.test(sanitizedRetired), false);
	assert.equal(sanitizedRetired.includes("FAL upstream.ai"), false);
	const jsonPart = sanitizedRetired.slice("fal API error (404): ".length);
	const parsedJson = JSON.parse(jsonPart);
	assert.equal(parsedJson.error.code, 404);
	assert.equal(/openrouter/i.test(parsedJson.error.message), false);

	assert.equal(sanitizeFalErrorMessage("OpenRouter error: rate limit"), "FAL upstream error: rate limit");
});
