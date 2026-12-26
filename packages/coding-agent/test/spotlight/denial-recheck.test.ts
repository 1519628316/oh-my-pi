import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { forgetSpotlightDenial, SpotlightClient, spotlightAccess } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import { assistantMessage, useSessionHarness, userMessage } from "../helpers/agent-session-8";

/** A Spotlight endpoint that answers 403 `forbidden` until `granted`; `sent` lists the request methods it got. */
function spotlightEndpoint() {
	const endpoint = { granted: false, sent: [] as string[] };
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			endpoint.sent.push(request.method);
			if (!endpoint.granted) {
				return Response.json(
					{ error: "forbidden", message: "Spotlight needs an omp pass or Stencil Cloud credits." },
					{ status: 403 },
				);
			}
			if (request.method === "GET") return new Response(null, { status: 204 });
			const raw = await request.bytes();
			const zstd = request.headers.get("content-encoding") === "zstd";
			const body = JSON.parse(new TextDecoder().decode(zstd ? Bun.zstdDecompressSync(raw) : raw)) as {
				items: string[];
				questions: Record<string, unknown>;
			};
			const answers: Record<string, { scores: number[] }> = {};
			for (const id in body.questions) answers[id] = { scores: body.items.map(() => 0.1) };
			return Response.json({ answers, usage: { input_tokens: 1 } });
		},
	});
	return Object.assign(endpoint, { url: `${server.url}v1/spotlight`, [Symbol.dispose]: () => void server.stop(true) });
}

const RANKING = { state: {}, source: "test", items: ["line"], questions: { q: "probe" } };

describe("asking Spotlight again after a refusal", () => {
	const harness = useSessionHarness();
	afterEach(async () => {
		await harness.modelRegistry.authStorage.credentials.remove("stencil");
		vi.restoreAllMocks();
	});

	/** A session on `url` with a compactable tool result, and a client ranking in the background as shaping does. */
	async function sessionOn(url: string, key: string) {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendMessage(userMessage("old task"));
		sessionManager.appendMessage(
			assistantMessage([{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "list" } }], {
				stopReason: "toolUse",
			}),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bash",
			content: [{ type: "text", text: "old noisy log line ".repeat(600) }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistantMessage("done with old task"));
		sessionManager.appendMessage(userMessage("protected tail ".repeat(3_000)));
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"spotlight.url": url,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		await harness.modelRegistry.authStorage.credentials.set("stencil", [{ type: "api_key", key }]);
		const credential = new StencilCredential(harness.modelRegistry.authStorage);
		return { session, background: new SpotlightClient({ url, timeoutMs: 2_000, credential }) };
	}

	it("sends /compact spotlight despite a cached 403, while background rankings keep honoring it", async () => {
		using endpoint = spotlightEndpoint();
		const { session, background } = await sessionOn(endpoint.url, "compact-key");
		await expect(background.rank(RANKING)).rejects.toMatchObject({ status: 403, code: "forbidden" });

		// Still refused: the compaction asks once, and its refusal is cached again.
		await expect(session.compact(undefined, { mode: "spotlight" })).rejects.toThrow("forbidden");
		expect(endpoint.sent).toEqual(["POST", "POST"]);
		await expect(background.rank(RANKING)).rejects.toMatchObject({ status: 403, code: "forbidden" });
		expect(endpoint.sent).toHaveLength(2);

		endpoint.granted = true;
		const result = await session.compact(undefined, { mode: "spotlight" });
		expect(result.details).toMatchObject({ method: "spotlight", usedSpotlight: true });
		// The grant reaches background rankings too.
		expect((await background.rank(RANKING)).scores).toEqual({ q: [0.1] });
	});

	it("drops a cached 403 on a Stencil sign-in, not on another provider's", async () => {
		using endpoint = spotlightEndpoint();
		const { session, background } = await sessionOn(endpoint.url, "login-key");
		vi.spyOn(harness.modelRegistry, "refreshProvider").mockResolvedValue(undefined);
		await expect(background.rank(RANKING)).rejects.toMatchObject({ status: 403, code: "forbidden" });
		endpoint.granted = true;

		await session.refreshAfterLogin("anthropic");
		await expect(background.rank(RANKING)).rejects.toMatchObject({ status: 403, code: "forbidden" });
		expect(endpoint.sent).toHaveLength(1);

		await session.refreshAfterLogin("stencil");
		expect((await background.rank(RANKING)).scores).toEqual({ q: [0.1] });
	});

	it("clears a denial stored in agent.db for every process, and leaves a grant alone", async () => {
		using endpoint = spotlightEndpoint();
		const rows = new Map<string, { value: string; expiresAtSec: number }>();
		const open = () =>
			({
				getCache: (key: string) => {
					const row = rows.get(key);
					return row && row.expiresAtSec * 1000 > Date.now() ? row.value : null;
				},
				setCache: (key: string, value: string, expiresAtSec: number) => rows.set(key, { value, expiresAtSec }),
			}) as unknown as AgentStorageApi;
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue("stored-key");
		const storage = open();
		const client = new SpotlightClient({ url: endpoint.url, timeoutMs: 2_000, credential, storage });
		await client.probeAccess();
		expect(spotlightAccess(endpoint.url, "stored-key", open())).toBe("denied");

		forgetSpotlightDenial(endpoint.url, "stored-key", storage);
		expect(spotlightAccess(endpoint.url, "stored-key", storage)).toBe("unknown");
		expect(spotlightAccess(endpoint.url, "stored-key", open())).toBe("unknown");

		endpoint.granted = true;
		await client.rank(RANKING);
		forgetSpotlightDenial(endpoint.url, "stored-key", storage);
		expect(spotlightAccess(endpoint.url, "stored-key", open())).toBe("granted");
	});
});
