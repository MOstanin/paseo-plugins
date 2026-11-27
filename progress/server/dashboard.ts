import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { hasTicketsAndAllSettled, type Dashboard } from "../shared/dashboard.ts";
import { PROGRESS_FILE_NAME } from "../shared/events.ts";
import type { AttentionResult, DashboardResult, RunState } from "../shared/rpc.ts";
import type { FileLink } from "../shared/events.ts";
import { type AnswerQueue, withAnswers } from "./answers.ts";
import { markPanelOpened, readProgress } from "./progress-file.ts";
import { chatPrimary, ensurePrimary, findChatStore, readPrimary, resolveRecordedFile } from "./scope.ts";
import { historyFolder, inGitRepo, listFolders, setHistoryFolder } from "./store.ts";

const versions = new WeakMap<Dashboard, { key: string; version: string }>();

export async function handleMarkPanelOpened(input: { workspaceId: string; agentId: string }, _context: PluginHandlerContext) {
  await markPanelOpened(findChatStore(input.agentId).directory);
  return {};
}

// The panel polls with the version it already has; when nothing it shows has
// changed, the reply is just "unchanged" instead of the whole dashboard again.
export async function handleGetDashboard(
  input: { workspaceId: string; agentId: string; since?: string },
  context: PluginHandlerContext,
  answers?: AnswerQueue,
): Promise<DashboardResult | { unchanged: true; version: string }> {
  answers?.capture(context.paseo);
  const store = findChatStore(input.agentId);
  const root = await chatPrimary(input.agentId, context.paseo).catch(() => "");
  const result = await readProgress(store.directory);
  const file = join(store.shown, PROGRESS_FILE_NAME);
  const savedTo = root ? await historyFolder(root) : null;
  const inRepo = root ? await inGitRepo(root) : false;
  const answered = withAnswers(await annotate(result.dashboard, root), input.agentId, answers);
  const key = JSON.stringify([result.panelOpened, file, savedTo, inRepo, answered.key, answered.dashboard]);
  let cached = versions.get(result.dashboard);
  if (!cached || cached.key !== key) {
    cached = {
      key,
      version: createHash("sha1")
        .update(JSON.stringify(result) + key)
        .digest("base64url"),
    };
    versions.set(result.dashboard, cached);
  }
  const { version } = cached;
  return input.since === version ? { unchanged: true, version } : { ...result, dashboard: answered.dashboard, file, savedTo, inRepo, root, version };
}

// Just what a message-box pill needs. The chat's own file is enough; no checkout is opened.
export async function handleGetAttention(input: { workspaceId: string; agentId: string }, _context: PluginHandlerContext): Promise<AttentionResult> {
  const { configured, dashboard, panelOpened } = await readProgress(findChatStore(input.agentId).directory);
  return {
    configured,
    questions: dashboard.questions.open.length,
    stuck: dashboard.stuck.length,
    run: runState(dashboard),
    panelOpened,
  };
}

function runState(dashboard: Dashboard): RunState {
  if (!dashboard.run || dashboard.run.finished) return "closed";
  return hasTicketsAndAllSettled(dashboard.tickets) ? "ticketsSettled" : "ticketsLeft";
}

export async function handleListFolders(input: { workspaceId: string; agentId: string; folder: string }, context: PluginHandlerContext) {
  return listFolders(await chatPrimary(input.agentId, context.paseo), input.folder);
}

// Runs only when the user picks a folder, or stops saving, in the panel.
// The first choice records the primary checkout, and later commands keep it.
export async function handleSetHistoryFolder(
  input: { workspaceId: string; agentId: string; folder: string | null },
  context: PluginHandlerContext,
) {
  const directory = findChatStore(input.agentId).directory;
  const recorded = await readPrimary(directory);
  const root = recorded ? await chatPrimary(input.agentId, context.paseo) : await ensurePrimary(directory, await liveCwd(input.agentId, context.paseo));
  return { savedTo: await setHistoryFolder(root, input.folder) };
}

async function liveCwd(agentId: string, paseo: PluginHandlerContext["paseo"]): Promise<string> {
  const agent = paseo.agents.ref(agentId);
  const found = await agent.refresh();
  if (!found || !agent.cwd) throw new Error("This chat has no checkout.");
  return agent.cwd;
}

// Shown fields for the panel only. They are not stored, so a log cannot mark
// its own file as safe to open in a tab.
async function annotate(dashboard: Dashboard, primary: string): Promise<Dashboard> {
  const hasPath =
    dashboard.tickets.some((ticket) => ticket.source?.path) ||
    dashboard.deliverables.some((deliverable) => deliverable.path) ||
    [...dashboard.questions.open, ...dashboard.questions.answered].some((question) => question.files.some((file) => file.path));
  if (!primary || !hasPath) return dashboard;
  const show = async (file: FileLink): Promise<FileLink & { absolute?: string; tab?: boolean; unavailable?: boolean; revision?: string }> => {
    if (!file.path) return file;
    try {
      const resolved = await resolveRecordedFile(primary, file.path, file.origin, file.originId, "");
      const directory = /[\\/]$/.test(file.path);
      return { ...file, absolute: resolved.realTarget, tab: resolved.inPrimary && !directory, revision: resolved.identity };
    } catch {
      return { ...file, tab: false, unavailable: true };
    }
  };
  const tickets = await Promise.all(dashboard.tickets.map(async (ticket) => ({ ...ticket, source: ticket.source ? await show(ticket.source) : undefined })));
  const questions = {
    open: await Promise.all(dashboard.questions.open.map(async (question) => ({ ...question, files: await Promise.all(question.files.map(show)) }))),
    answered: await Promise.all(dashboard.questions.answered.map(async (question) => ({ ...question, files: await Promise.all(question.files.map(show)) }))),
  };
  const deliverables = await Promise.all(
    dashboard.deliverables.map(async (deliverable) => {
      if (!deliverable.path) return deliverable;
      const shown = await show({ path: deliverable.path, origin: deliverable.origin, originId: deliverable.originId });
      return { ...deliverable, absolute: shown.absolute, tab: shown.tab, unavailable: shown.unavailable, revision: shown.revision };
    }),
  );
  return { ...dashboard, tickets, questions, deliverables };
}
