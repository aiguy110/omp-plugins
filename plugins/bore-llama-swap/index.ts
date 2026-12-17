/**
 * bore-llama-swap
 *
 * omp port of ~/.pi/agent/extensions/bore-llama-swap. Registers the
 * `bore-llama-swap` provider with models discovered live from the llama-swap
 * server on `bore` (the office LLM box) rather than a hardcoded list.
 *
 * llama-swap listens on 11434 and speaks the OpenAI-completions API. It is NOT
 * a llama.cpp server (`/props`, `/models/sse` 404), so omp's `llama.cpp`
 * discovery cannot drive it, and the generic `openai-models-list` discovery
 * ignores the `meta.llamaswap` block that carries the real context length,
 * quant, vision and reasoning flags. Hence a custom fetcher.
 *
 * Host defaults to bore's tailnet IP: MagicDNS (`bore.opswat-nac.local`) does
 * not resolve through this machine's system resolver. Override with
 * BORE_LLAMA_BASE_URL if needed.
 */

import type { ExtensionAPI, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";

const PROVIDER_ID = "bore-llama-swap";
const DEFAULT_BASE_URL = "http://100.64.0.69:11434/v1";
// Used only if llama-swap omits meta.llamaswap.context_length.
const DEFAULT_CONTEXT_WINDOW = 8192;
// llama-swap reports no output-token cap, so this is omp's own ceiling, clamped
// per model to the context window.
const DEFAULT_MAX_TOKENS = 32768;
// omp waits up to 15s for discovery while creating a session and never hands
// extension fetchers an abort signal. bore answers on the tailnet in well under
// a second, so give up fast when it is offline instead of stalling every spawn.
const DISCOVERY_TIMEOUT_MS = 2000;

interface LlamaSwapMeta {
	context_length?: number;
	downloaded?: boolean;
	quant?: string;
	// llama-swap reports the literal string "unknown" for models whose weights
	// aren't on disk yet, so these are not plain booleans.
	vision?: boolean | "unknown";
	reasoning?: boolean | "unknown";
}

interface LlamaSwapModel {
	id?: unknown;
	name?: unknown;
	meta?: { llamaswap?: LlamaSwapMeta };
}

const baseUrl = (process.env.BORE_LLAMA_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
const apiKey = process.env.BORE_LLAMA_API_KEY ?? "llama-swap";

/**
 * Capability flags come from the `metadata:` block of each model in bore's
 * llama-swap config, NOT from the model id. An entry missing a flag reads as
 * not-capable; fix it in bore's config.yaml rather than pattern-matching here.
 */
async function discoverModels(): Promise<ProviderModelConfig[]> {
	const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
	if (!response.ok) {
		throw new Error(`${baseUrl}/models returned ${response.status}`);
	}

	const payload = (await response.json()) as { data?: LlamaSwapModel[] };
	const entries = Array.isArray(payload?.data) ? payload.data : [];

	return entries.flatMap((entry): ProviderModelConfig[] => {
		if (typeof entry?.id !== "string" || entry.id.length === 0) {
			return [];
		}
		const meta = entry.meta?.llamaswap ?? {};
		const contextWindow = meta.context_length ?? DEFAULT_CONTEXT_WINDOW;
		// Identity checks: "unknown" is truthy.
		const hasVision = meta.vision === true;
		const hasReasoning = meta.reasoning === true;

		const displayName = typeof entry.name === "string" && entry.name ? entry.name : entry.id;

		const suffixes: string[] = [];
		// Several llama-swap names already mention vision; don't say it twice.
		if (hasVision && !/vision/i.test(displayName)) suffixes.push("(vision)");
		// Weights absent on the server: the first request triggers a multi-GB pull.
		if (meta.downloaded === false) suffixes.push("(needs download)");

		return [
			{
				id: entry.id,
				name: suffixes.length > 0 ? `${displayName} ${suffixes.join(" ")}` : displayName,
				reasoning: hasReasoning,
				input: hasVision ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: Math.min(DEFAULT_MAX_TOKENS, contextWindow),
				// llama-swap is not OpenAI: no `developer` role, no reasoning_effort.
				compat: {
					supportsDeveloperRole: false,
					supportsReasoningEffort: false,
				},
			},
		];
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl,
		apiKey,
		api: "openai-completions",
		// Runs through omp's model cache; refreshed by `/models` refresh or
		// `omp models --refresh`. discoverModels bounds its own fetch tighter
		// than omp's 15s discovery timeout.
		fetchDynamicModels: () => discoverModels(),
	});
}
