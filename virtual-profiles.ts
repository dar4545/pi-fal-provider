import { isContextOverflow, type AssistantMessage, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { FalStateManager } from "./config.ts";
import type { FalProviderHandle } from "./provider.ts";
import {
	ALL_THINKING_LEVELS,
	FAL_DEFAULT_PROFILE_ID,
	FAL_PROVIDER_ID,
	type FalReasoningEffort,
} from "./types.ts";

export interface FalVirtualRouteState {
	targetModelId: string;
	activeModelId: string;
}

const TRANSIENT_RETRY_PATTERN =
	/\b(?:429|500|502|503|504)\b|rate[- ]?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|upstream error|try again/i;

export function isTransientRetryableError(message: AssistantMessage, contextWindow?: number): boolean {
	if (message.stopReason === "aborted") return false;
	if (isContextOverflow(message, contextWindow)) return false;
	if (message.stopReason !== "error") return false;
	const text = message.errorMessage ?? "";
	return TRANSIENT_RETRY_PATTERN.test(text);
}

export function mapEffortToThinkingLevel(
	effort: FalReasoningEffort | undefined,
	fallback: ModelThinkingLevel,
): ModelThinkingLevel {
	if (!effort || effort === "auto") return fallback;
	if (effort === "none") return "off";
	return effort as ModelThinkingLevel;
}

export function createVirtualProfileController(
	pi: ExtensionAPI,
	stateManager: FalStateManager,
	falHandle: FalProviderHandle,
) {
	const registeredProfileIds = new Set<string>();

	const syncVirtualProfiles = (ctx?: ExtensionContext): string[] => {
		const snapshots = falHandle.getModelsSnapshot();
		const physicalIds = new Set(snapshots.map((m) => m.id));
		const profiles = stateManager.getProfiles(snapshots);
		const warnings: string[] = [];

		// Unregister any profiles that were removed.
		for (const prevId of [...registeredProfileIds]) {
			if (!Object.hasOwn(profiles, prevId) || physicalIds.has(prevId)) {
				pi.unregisterVirtualModel(FAL_PROVIDER_ID, prevId);
				registeredProfileIds.delete(prevId);
			}
		}

		for (const [profileId, profile] of Object.entries(profiles)) {
			if (!profileId || physicalIds.has(profileId)) {
				if (physicalIds.has(profileId)) {
					warnings.push(`Skipped FAL virtual profile "${profileId}" because it matches a physical model ID.`);
				}
				continue;
			}

			const targetModel = falHandle.ensureModel(profile.model);
			const displayName =
				profile.name ??
				(profileId === FAL_DEFAULT_PROFILE_ID ? "FAL Default" : `FAL: ${profileId}`);

			pi.registerVirtualModel<FalVirtualRouteState>({
				provider: FAL_PROVIDER_ID,
				id: profileId,
				name: displayName,
				thinkingLevels: ALL_THINKING_LEVELS,
				contextWindow: targetModel.contextWindow,
				maxTokens: targetModel.maxTokens,
				input: targetModel.input,
				route(request: ModelRouteRequest<FalVirtualRouteState>, routeCtx: ExtensionContext) {
					const latestProfiles = stateManager.getProfiles(falHandle.getModelsSnapshot());
					const liveProfile = latestProfiles[profileId] ?? profile;
					const targetModelId =
						liveProfile?.model ?? stateManager.getDefaultModelId(falHandle.getModelsSnapshot());

					let resolvedTarget = routeCtx.modelRegistry.find(FAL_PROVIDER_ID, targetModelId);
					if (!resolvedTarget) {
						falHandle.ensureModel(targetModelId);
						resolvedTarget = routeCtx.modelRegistry.find(FAL_PROVIDER_ID, targetModelId);
					}
					if (!resolvedTarget) {
						throw new Error(`FAL target model "${targetModelId}" could not be resolved.`);
					}

					const effectiveParams = stateManager.resolveEffectiveParams(resolvedTarget.id, profileId);
					const desiredThinking = mapEffortToThinkingLevel(
						effectiveParams.reasoningEffort,
						request.thinkingLevel,
					);
					const sessionId = routeCtx.sessionManager.getSessionId();

					// Sticky continuation preserves prompt caches and thinking signatures.
					const targetUnchanged =
						!request.state?.targetModelId || request.state.targetModelId === resolvedTarget.id;

					if (
						request.reason === "continuation" &&
						liveProfile?.sticky !== false &&
						request.previous &&
						request.previous.model.provider === FAL_PROVIDER_ID &&
						targetUnchanged
					) {
						stateManager.recordActiveProfileRoute(sessionId, request.previous.model.id, profileId);
						return {
							model: request.previous.model,
							thinkingLevel: request.previous.thinkingLevel ?? desiredThinking,
							state: request.state,
						};
					}

					// Retry: optionally rotate to fallbackModels on transient upstream errors.
					if (request.reason === "retry" && request.failed && request.failed.model.provider === FAL_PROVIDER_ID) {
						const fallbacks = effectiveParams.fallbackModels ?? [];
						if (fallbacks.length > 0 && isTransientRetryableError(request.failed.message, request.failed.model.contextWindow)) {
							const chain = [resolvedTarget.id, ...fallbacks];
							const failedIdx = chain.indexOf(request.failed.model.id);
							const candidates = failedIdx >= 0 ? chain.slice(failedIdx + 1) : chain.filter((id) => id !== request.failed!.model.id);
							for (const candidateId of candidates) {
								let candidate = routeCtx.modelRegistry.find(FAL_PROVIDER_ID, candidateId);
								if (!candidate) {
									falHandle.ensureModel(candidateId);
									candidate = routeCtx.modelRegistry.find(FAL_PROVIDER_ID, candidateId);
								}
								if (candidate) {
									stateManager.recordActiveProfileRoute(sessionId, candidate.id, profileId);
									return {
										model: candidate,
										thinkingLevel: desiredThinking,
										state: {
											targetModelId: resolvedTarget.id,
											activeModelId: candidate.id,
										},
									};
								}
							}
						}
						stateManager.recordActiveProfileRoute(sessionId, request.failed.model.id, profileId);
						return {
							model: request.failed.model,
							thinkingLevel: request.failed.thinkingLevel ?? desiredThinking,
							state: request.state,
						};
					}

					stateManager.recordActiveProfileRoute(sessionId, resolvedTarget.id, profileId);
					const shouldUpdateState =
						request.reason !== "direct" &&
						(request.state?.targetModelId !== resolvedTarget.id ||
							request.state?.activeModelId !== resolvedTarget.id);

					return {
						model: resolvedTarget,
						thinkingLevel: desiredThinking,
						state: shouldUpdateState
							? { targetModelId: resolvedTarget.id, activeModelId: resolvedTarget.id }
							: request.state,
					};
				},
			});
			registeredProfileIds.add(profileId);
		}

		if (warnings.length > 0 && ctx?.hasUI) {
			ctx.ui.notify(warnings.join("\n"), "warning");
		}
		return warnings;
	};

	return { syncVirtualProfiles };
}
