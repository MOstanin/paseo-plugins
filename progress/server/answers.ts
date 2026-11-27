// Answers on their way from the dashboard to the agent that asked. Answers for a
// working agent wait here until its turn ends.
// COMPAT(humanQueue): Paseo 0.17 queues messages between agents only, and the
// app's own queue isn't open to plugins. Once Paseo takes `queue` from plugins,
// deliver() can hand it the message and this queue can go.
import type { PluginHandlerContext, PluginSettings, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type Answer, answerMessage, answerSchema, type AnswerState, ANSWER_STATES, type GivenAnswer, sameAnswer, type SendResult } from "../shared/answers.ts";
import type { Dashboard, Question } from "../shared/dashboard.ts";
import type { answerSettings } from "../shared/settings.ts";
import { readProgress } from "./progress-file.ts";
import { findChatStore } from "./scope.ts";
import { stateRoot } from "./store.ts";
import { writeFileIn } from "./system.ts";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;

type Trigger = "press" | "press-now" | "turn-ended" | "turn-canceled";

// Separate from the older per-checkout answers.json, which this queue never reads or writes.
const FILE_NAME = "answers-by-chat.json";
// Catches a turn that ended while the plugin wasn't listening.
export const RETRY_MS = 10_000;

const savedSchema = z.strictObject({
  ownerId: z.string(),
  workspaceId: z.string(),
  questionId: z.string(),
  askedAt: z.string(),
  answer: answerSchema,
  state: z.enum(ANSWER_STATES),
});
type Entry = z.infer<typeof savedSchema>;

export type AnswerTarget = { workspaceId: string; agentId: string; questionId: string; askedAt: string };

export class AnswerQueue {
  private entries: Entry[] = [];
  private paseo: Paseo | null = null;
  // One thing at a time, so an answer is never sent twice.
  private work: Promise<unknown>;
  private readonly whenWorking: () => Promise<"queue" | "now">;
  private readonly home: string;

  constructor(whenWorking: () => Promise<"queue" | "now">, home = homedir()) {
    this.whenWorking = whenWorking;
    this.home = home;
    this.work = this.load();
  }

  // Paseo hands its API to handlers and hooks only; the retry borrows the last one.
  capture(paseo: Paseo): void {
    this.paseo = paseo;
  }

  // `now` skips the wait for the turn to end.
  send(target: AnswerTarget, answer: Answer, now = false): Promise<SendResult> {
    return this.run(async () => {
      const question = await openQuestion(target.agentId, target);
      if (!question) return "closed";
      // The author is whoever the open question names now, and that has to be this chat.
      if (question.agentId !== target.agentId || !answerMessage(question, answer)) return "gone";
      const before = this.find(target.agentId, target);
      if (before?.state === "sent" && sameAnswer(before.answer, answer)) return "sent";
      const entry: Entry = {
        ownerId: target.agentId,
        workspaceId: target.workspaceId,
        questionId: target.questionId,
        askedAt: target.askedAt,
        answer,
        state: "queued",
      };
      this.entries = [...this.entries.filter((other) => other !== before), entry];
      const result = await this.deliver([entry], now || (await this.whenWorking()) === "now" ? "press-now" : "press");
      await this.save();
      return result;
    });
  }

  cancel(target: AnswerTarget): Promise<void> {
    return this.run(async () => {
      const entry = this.find(target.agentId, target);
      if (!entry || entry.state === "sent") return;
      this.drop(entry);
      await this.save();
    });
  }

  turnEnded(agentId: string, outcome: PluginTurnOutcome["kind"]): Promise<void> {
    return this.run(async () => {
      const waiting = this.waitingFor(agentId);
      if (!waiting.length) return;
      await this.deliver(waiting, outcome === "canceled" ? "turn-canceled" : "turn-ended");
      await this.save();
    });
  }

  agentGone(agentId: string): Promise<void> {
    return this.run(async () => {
      const waiting = this.waitingFor(agentId);
      for (const entry of waiting) entry.state = "held";
      if (waiting.length) await this.save();
    });
  }

  retry(): Promise<void> {
    if (!this.paseo || !this.entries.some((entry) => entry.state === "queued")) return Promise.resolve();
    return this.run(async () => {
      const owners = new Set(this.entries.flatMap((entry) => (entry.state === "queued" ? [entry.ownerId] : [])));
      for (const ownerId of owners) await this.deliver(this.waitingFor(ownerId), "turn-ended");
      await this.save();
    });
  }

  given(ownerId: string, question: Question): GivenAnswer | undefined {
    const entry = this.find(ownerId, { questionId: question.id, askedAt: question.askedAt });
    return entry && { answer: entry.answer, state: entry.state };
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.work.then(work);
    this.work = result.catch(() => {});
    return result;
  }

  private find(ownerId: string, { questionId, askedAt }: Pick<AnswerTarget, "questionId" | "askedAt">): Entry | undefined {
    return this.entries.find((entry) => entry.ownerId === ownerId && entry.questionId === questionId && entry.askedAt === askedAt);
  }

  private waitingFor(ownerId: string): Entry[] {
    return this.entries.filter((entry) => entry.state === "queued" && entry.ownerId === ownerId);
  }

  private drop(entry: Entry): void {
    this.entries = this.entries.filter((other) => other !== entry);
  }

  // Sends one agent's answers as one message, or leaves them queued while it works.
  private async deliver(entries: Entry[], trigger: Trigger): Promise<SendResult> {
    const messages: string[] = [];
    const going: Entry[] = [];
    for (const entry of entries) {
      // Answered in the chat, withdrawn, or left behind by a new run meanwhile.
      const question = await openQuestion(entry.ownerId, entry);
      // A turn ending in this chat only sends a question that chat still owns.
      const message = question?.agentId === entry.ownerId && question ? answerMessage(question, entry.answer) : null;
      if (message) {
        messages.push(message);
        going.push(entry);
      } else this.drop(entry);
    }
    if (!going.length) return "closed";
    const set = (state: AnswerState) => {
      for (const entry of going) entry.state = state;
      return state;
    };
    try {
      if (!this.paseo) return "queued";
      const agent = this.paseo.agents.ref(going[0].ownerId);
      const found = await agent.refresh();
      // Paseo would bring an archived agent back. The progress file names the
      // agent, and another workspace's agent has no business with this answer.
      if (!found || agent.archivedAt || going.some((entry) => entry.workspaceId !== agent.workspaceId)) {
        for (const entry of going) this.drop(entry);
        return "gone";
      }
      const next = nextStep(agent, trigger);
      if (next !== "send") return set(next);
      // Joins a running turn instead of interrupting it, where the provider can.
      await agent.send(messages.join("\n\n"), { activeTurnBehavior: "steer" });
      return set("sent");
    } catch {
      return set("held");
    }
  }

  // What was waiting when the plugin stopped is held, not sent: the file sits
  // where any program of the user's can write, so the user sees each answer first.
  private async load(): Promise<void> {
    try {
      const saved = z.array(savedSchema).parse(JSON.parse(await readFile(join(stateRoot(this.home), FILE_NAME), "utf8")));
      this.entries = saved.map((entry) => (entry.state === "queued" ? { ...entry, state: "held" } : entry));
    } catch {
      this.entries = [];
    }
  }

  private async save(): Promise<void> {
    const open = await Promise.all(this.entries.map((entry) => openQuestion(entry.ownerId, entry).catch(() => undefined)));
    // An answer is done with once the agent has recorded it or a new run left its question behind.
    this.entries = this.entries.filter((_, index) => open[index]);
    // Only for this user to read. The answer still goes out when it can't be saved.
    await writeFileIn(stateRoot(this.home), FILE_NAME, `${JSON.stringify(this.entries)}\n`, { atomic: true, mode: 0o600 }).catch(() => {});
  }
}

function nextStep({ status, pendingPermissions }: Pick<AgentHandle, "status" | "pendingPermissions">, trigger: Trigger): "send" | "queued" | "held" {
  // A message would drop the permission request the agent is waiting on.
  if (pendingPermissions?.length) return "queued";
  if (status === "running" || status === "initializing") return trigger === "press-now" ? "send" : "queued";
  if (trigger === "press" || trigger === "press-now") return "send";
  // Paseo cancels a turn with the same reason for Stop and for a replacing
  // message, but a replaced turn still reads as running. Sending to a closed
  // agent reopens it.
  return trigger === "turn-canceled" || status === "closed" ? "held" : "send";
}

async function openQuestion(ownerId: string, { questionId, askedAt }: Pick<AnswerTarget, "questionId" | "askedAt">): Promise<Question | undefined> {
  const { dashboard } = await readProgress(findChatStore(ownerId).directory);
  return dashboard.questions.open.find((question) => question.id === questionId && question.askedAt === askedAt);
}

// The dashboard with the user's answer on each open question that has one.
export function withAnswers(dashboard: Dashboard, ownerId: string, queue?: AnswerQueue): { dashboard: Dashboard; key: string } {
  const given = dashboard.questions.open.map((question) => queue?.given(ownerId, question));
  if (!given.some(Boolean)) return { dashboard, key: "" };
  const open = dashboard.questions.open.map((question, index) => (given[index] ? { ...question, given: given[index] } : question));
  return { dashboard: { ...dashboard, questions: { ...dashboard.questions, open } }, key: JSON.stringify(given) };
}

type Settings = Pick<PluginSettings<(typeof answerSettings)["schema"]>, "read">;

// Waiting is the default, also when the settings can't be read.
export function whenWorkingFrom(settings: Settings): () => Promise<"queue" | "now"> {
  return async () => {
    const state = await settings.read().catch(() => null);
    return state?.status === "ready" ? state.values.whenWorking : "queue";
  };
}
