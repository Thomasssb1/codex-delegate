import { rejectCancelledRun, type RunCancellation } from "./cancellation.js";
import type { RunStore } from "./run-store.js";
import type { InteractionRequest, InteractionResponse } from "./provider/provider.js";

export function parseInteractionResponse(value: string, interaction: InteractionRequest): InteractionResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Codex must reply with a JSON object.");
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Codex must reply with a JSON object.");
  }

  if (interaction.kind === "approval") {
    const answer = parsed as { choiceId?: unknown; feedback?: unknown };
    if (typeof answer.choiceId !== "string" || !interaction.choices.some((choice) => choice.choiceId === answer.choiceId)) {
      throw new Error("Codex selected an approval choice Muse did not offer.");
    }
    if (answer.feedback !== undefined && typeof answer.feedback !== "string") {
      throw new Error("Codex approval feedback must be a string.");
    }

    return { ...(answer.feedback === undefined ? {} : { feedback: answer.feedback }), choiceId: answer.choiceId, kind: "approval" };
  }

  const answer = parsed as { answers?: unknown };
  if (!Array.isArray(answer.answers)) {
    throw new Error("Codex input answers must be an array.");
  }

  return {
    answers: answer.answers as Extract<InteractionResponse, { kind: "userInput" }>["answers"],
    kind: "userInput",
  };
}

// The CLI exposes one pending interaction per run. Keep concurrent tool
// requests in order so that a later request cannot hide an unanswered one.
export function createInteractionResponder(store: RunStore, cancellation: RunCancellation) {
  let previous = Promise.resolve();

  return (interaction: InteractionRequest): Promise<InteractionResponse> => {
    const response = previous.then(async () => {
      rejectCancelledRun(cancellation.signal);
      cancellation.pause();
      try {
        const event = store.setPendingInteraction(interaction);
        const answer = await store.waitForResponse(event.sequence, cancellation.signal);
        store.clearPendingInteraction(event.sequence);
        return answer;
      } finally {
        cancellation.resume();
      }
    });
    previous = response.then(() => undefined, () => undefined);
    return response;
  };
}
