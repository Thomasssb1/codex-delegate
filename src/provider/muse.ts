import {
  readSessionDurability,
  Session,
  spawnMspConnection,
  type ApprovalHandler,
  type ExitClassification,
  type SpawnedMspConnection,
} from "@muse-code/sdk";
import { toMuseApprovalMode, type ApprovalMode } from "../approval-mode.js";
import { rejectCancelledRun, RunCancelledError } from "../cancellation.js";
import { nestedWorkerEnv } from "../nesting.js";
import {
  ProviderRunError,
  type ApprovalRequest,
  type InteractionRequest,
  type InteractionResponse,
  type Provider,
  type ProviderRequest,
  type ProviderResult,
  type UserInputRequest,
} from "./provider.js";

export type MuseProviderOptions = {
  approvalMode: ApprovalMode;
  binary: string;
  model?: string;
};

type MuseTurnOutcome = {
  kind: string;
  params?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function museFailureMessage(outcome: MuseTurnOutcome): string {
  if (outcome.kind === "completed" && isRecord(outcome.params) && outcome.params.terminal === "failed") {
    const failure = outcome.params.error;
    if (isRecord(failure) && typeof failure.kind === "string" && typeof failure.message === "string") {
      return `Muse run failed (${failure.kind}): ${failure.message}`;
    }

    if (typeof outcome.params.reason === "string") {
      return `Muse did not complete the turn successfully: ${outcome.params.reason}`;
    }
  }

  return "Muse did not complete the turn successfully.";
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Muse run was aborted.");
}

const AUTH_FILE_READ_ERROR = /failed to read auth file/i;
const AUTH_FILE_ACCESS_BLOCKED = /operation not permitted|permission denied|\bEPERM\b|\bEACCES\b/i;
const AUTH_FILE_MISSING = /no such file or directory|\bENOENT\b/i;

export function museAuthFailureMessage(stderr: string): string | undefined {
  if (!AUTH_FILE_READ_ERROR.test(stderr)) {
    return undefined;
  }

  if (AUTH_FILE_ACCESS_BLOCKED.test(stderr)) {
    return (
      "Muse credentials could not be read in this environment (auth file access was blocked). " +
      "Run unsandboxed or allow access to the Muse config directory, then retry."
    );
  }

  if (AUTH_FILE_MISSING.test(stderr)) {
    return "Muse is not authenticated in this environment (no auth file found). Run `muse login` or set META_API_KEY, then retry.";
  }

  return "Muse could not read its credentials in this environment. Run `muse login` or set META_API_KEY, then retry.";
}

export function failWhenMuseDisconnects(connectionClosed: Promise<unknown>, hostExited: () => void): Promise<never> {
  return connectionClosed.then(() => {
    hostExited();
    throw new Error("Muse disconnected before the turn completed.");
  });
}

export function failWhenMuseExits(
  exit: Promise<ExitClassification>,
  hostExited: (classification: ExitClassification) => void,
): Promise<never> {
  return exit.then((classification) => {
    hostExited(classification);
    throw new Error(`Muse exited before the turn completed (${classification.kind}).`);
  });
}

function waitForConnection(connectionPromise: Promise<SpawnedMspConnection>, signal: AbortSignal): Promise<SpawnedMspConnection> {
  if (signal.aborted) {
    void connectionPromise.then((connection) => connection.close()).catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }

  return new Promise((resolve, reject) => {
    const abort = () => reject(abortReason(signal));

    signal.addEventListener("abort", abort, { once: true });
    connectionPromise.then(
      (connection) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          void connection.close().catch(() => undefined);
          reject(abortReason(signal));
          return;
        }

        resolve(connection);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function sessionIdFrom(result: Record<string, unknown>): string {
  const session = result.session;

  if (typeof session !== "object" || session === null || typeof (session as { sessionId?: unknown }).sessionId !== "string") {
    throw new Error("Muse returned an invalid session response.");
  }

  return (session as { sessionId: string }).sessionId;
}

export function toApprovalRequest(value: Parameters<ApprovalHandler>[0]): ApprovalRequest {
  return {
    approvalId: value.approvalId,
    choices: value.availableChoices,
    kind: "approval",
    rawArgs: value.rawArgs,
    requirementId: value.currentRequirementId,
    toolName: value.toolName,
    turnId: value.turnId,
  };
}

function toUserInputRequest(value: {
  questions: readonly {
    header: string;
    id: string;
    options: readonly { description?: string; label: string }[];
    question: string;
    selection: { maxSelections?: number; minSelections?: number; mode: "multiple" | "single" };
  }[];
  toolName: string;
  turnId: string;
  userInputId: string;
}): UserInputRequest {
  return {
    kind: "userInput",
    questions: value.questions.map((question) => ({
      header: question.header,
      id: question.id,
      options: question.options.map((option) => ({
        ...(option.description === undefined ? {} : { description: option.description }),
        label: option.label,
      })),
      question: question.question,
      selection: question.selection,
    })),
    toolName: value.toolName,
    turnId: value.turnId,
    userInputId: value.userInputId,
  };
}

function approvalResponse(request: ApprovalRequest, response: InteractionResponse): Extract<InteractionResponse, { kind: "approval" }> {
  if (response.kind !== "approval" || !request.choices.some((choice) => choice.choiceId === response.choiceId)) {
    throw new Error("The response does not match the pending Muse approval request.");
  }

  return response;
}

function userInputResponse(response: InteractionResponse): Extract<InteractionResponse, { kind: "userInput" }> {
  if (response.kind !== "userInput") {
    throw new Error("The response does not match the pending Muse input request.");
  }

  return response;
}

export class MuseProvider implements Provider {
  constructor(
    private readonly options: MuseProviderOptions = {
      approvalMode: "approveForMe",
      binary: "muse",
    },
  ) {}

  async run(request: ProviderRequest): Promise<ProviderResult> {
    const stderr: string[] = [];

    try {
      return await this.runTurn(request, stderr);
    } catch (error) {
      if (error instanceof RunCancelledError) {
        throw error;
      }

      rejectCancelledRun(request.signal);
      const collectedStderr = stderr.join("");
      throw new ProviderRunError(
        museAuthFailureMessage(collectedStderr) ?? (error instanceof Error ? error.message : String(error)),
        collectedStderr,
        { cause: error },
      );
    }
  }

  private async runTurn(request: ProviderRequest, stderr: string[]): Promise<ProviderResult> {
    rejectCancelledRun(request.signal);
    const handshake = spawnMspConnection({
      args: ["serve"],
      command: this.options.binary,
      cwd: request.workspaceRoot,
      env: nestedWorkerEnv({ ...process.env, PWD: request.workspaceRoot, OLDPWD: undefined, INIT_CWD: undefined }),
      onStderr: (chunk) => {
        stderr.push(chunk);
        request.onActivity?.();
      },
    });
    const client = await waitForConnection(
      handshake.initialize({ clientInfo: { name: "codex_delegate", version: "0.1.0" } }),
      request.signal,
    );

    let closePromise: Promise<unknown> | undefined;
    const closeClient = () => {
      closePromise ??= client.close();
      return closePromise;
    };
    const abort = () => {
      void closeClient();
    };
    request.signal.addEventListener("abort", abort, { once: true });
    let providerResult: ProviderResult | undefined;
    let closeError: unknown;

    try {
      const sessionId = request.resumeSessionId ?? client.connection.mintCommandId();
      const session = new Session({
        connection: client.connection,
        durability: readSessionDurability(client.initializeResult),
        sessionId,
      });
      const transportFailure = failWhenMuseDisconnects(client.connection.closed, () => {
        session.hostExited({ kind: "transportEof" });
      });
      const hostExitFailure = failWhenMuseExits(client.child.exit, (classification) => {
        session.hostExited(classification);
      });
      // This promise is raced below. Attach a handler now so a close during
      // shutdown cannot become an unhandled rejection after a completed turn.
      void transportFailure.catch(() => undefined);
      void hostExitFailure.catch(() => undefined);
      let interactionError: Error | undefined;
      let rejectInteraction: (error: Error) => void = () => undefined;
      const interactionFailure = new Promise<never>((_resolve, reject) => {
        rejectInteraction = reject;
      });
      void interactionFailure.catch(() => undefined);
      const failInteraction = (error: Error) => {
        if (interactionError !== undefined) {
          return;
        }

        interactionError = error;
        rejectInteraction(error);
        void closeClient();
      };
      const askCodex = async (interaction: InteractionRequest): Promise<InteractionResponse> => {
        if (request.requestInteraction === undefined) {
          throw new Error("Muse requested interaction, but the caller cannot respond.");
        }

        request.onActivity?.();
        return request.requestInteraction(interaction);
      };

      session.onApproval(async (approval) => {
        try {
          const interaction = toApprovalRequest(approval);
          const response = approvalResponse(interaction, await askCodex(interaction));
          request.onActivity?.();
          return {
            choiceId: response.choiceId,
            ...(response.feedback === undefined ? {} : { feedback: response.feedback }),
          };
        } catch (error) {
          const approvalError = error instanceof Error ? error : new Error(String(error));
          failInteraction(approvalError);
          throw approvalError;
        }
      });
      session.onApprovalError((failure) => {
        failInteraction(new Error(`Muse approval handling failed: ${failure.kind}.`));
      });
      client.connection.onNotification((notification) => {
        if (notification.params?.sessionId !== sessionId) {
          return;
        }

        request.onActivity?.();
        const applied = session.apply(notification);
        void applied.io.catch((error) => {
          failInteraction(error instanceof Error ? error : new Error(String(error)));
        });

        if (notification.method !== "userInput/requested") {
          return;
        }

        const input = toUserInputRequest(notification.params as Parameters<typeof toUserInputRequest>[0]);
        void askCodex(input)
          .then((response) => client.connection.command("userInput/answer", {
            answers: userInputResponse(response).answers,
            sessionId,
            userInputId: input.userInputId,
          }))
          .then(() => request.onActivity?.())
          .catch((error) => {
            failInteraction(error instanceof Error ? error : new Error(String(error)));
          });
      });
      const started = request.resumeSessionId
        ? await client.connection.command("session/resume", { sessionId, excludeItems: true })
        : await client.connection.command("session/start", {
            approvalMode: toMuseApprovalMode(this.options.approvalMode),
            modelId: this.options.model,
            sessionId,
            workspaceRoot: request.workspaceRoot,
          });
      if (sessionIdFrom(started) !== sessionId) {
        throw new Error("Muse did not honour the requested session ID.");
      }

      const turn = await session.sendUserTurn({ input: [{ text: request.prompt, type: "text" }] });
      const responses = new Map<string, string>();
      const collectResponses = async () => {
        for await (const item of turn.items()) {
          request.onActivity?.();
          if (item.kind === "agentMessage" && typeof item.text === "string") {
            responses.set(item.itemId, item.text);
          }
        }
      };

      await Promise.race([collectResponses(), interactionFailure, transportFailure, hostExitFailure]);
      const outcome = await Promise.race([turn.completed, interactionFailure, transportFailure, hostExitFailure]);
      if (outcome.kind !== "completed" || outcome.params.terminal !== "completed") {
        throw new Error(museFailureMessage(outcome));
      }

      providerResult = { response: [...responses.values()].join("\n"), sessionId, stderr: stderr.join("") };
    } finally {
      request.signal.removeEventListener("abort", abort);
      try {
        await closeClient();
      } catch (error) {
        if (!request.signal.aborted) {
          closeError = error;
        }
      }
    }

    rejectCancelledRun(request.signal);
    if (closeError !== undefined) {
      throw closeError;
    }
    if (providerResult === undefined) {
      throw new Error("Muse did not return a result.");
    }

    return providerResult;
  }
}
