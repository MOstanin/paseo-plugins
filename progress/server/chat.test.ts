// One dashboard per chat, and a file keeps the checkout it was recorded in.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { AnswerQueue } from "./answers.ts";
import { runCli } from "./cli.ts";
import { handleGetDashboard } from "./dashboard.ts";
import { handlePreviewDeliverable, handleReadDeliverablePiece, handleResolveDeliverablePath } from "./open.ts";
import { findChatStore, readPrimary, samePath } from "./scope.ts";
import { git, outsideDirectory, runFileName } from "./store.ts";
import { linkFolderIn } from "./system.ts";
import { progressTools } from "./tool.ts";

const NOW = new Date("2026-09-27T19:59:00.000Z");

function host(cwd: string): PluginHandlerContext {
  return { paseo: { agents: { ref: () => ({ cwd, refresh: async () => ({}), workspaceId: "w" }) } } } as unknown as PluginHandlerContext;
}

async function repo(t: TestContext, name: string) {
  const directory = await mkdtemp(join(tmpdir(), `progress-${name}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal((await git(directory, ["init", "-q"])).code, 0);
  return directory;
}

function forget(t: TestContext, agentId: string) {
  t.after(() => rm(findChatStore(agentId).directory, { recursive: true, force: true }));
}

async function command(agentId: string, cwd: string, args: string[], filesFrom?: string, now = NOW) {
  const flagged = filesFrom ? [...args, `--files-from=${filesFrom}`] : args;
  return runCli(flagged, { cwd, agentId, now: () => now, out() {} });
}

test("two chats in one checkout keep separate runs, and Q1 routes to the chat that asked", async (t) => {
  const directory = await repo(t, "two-chats");
  forget(t, "scope-a");
  forget(t, "scope-b");
  assert.equal(await command("scope-a", directory, ["start", "Chat A"]), 0);
  assert.equal(await command("scope-b", directory, ["start", "Chat B"]), 0);
  assert.equal(await command("scope-a", directory, ["question", "ask", "A", "Which?", "--option", "A=One", "--option", "B=Two", "--recommend", "A"]), 0);
  assert.equal(await command("scope-b", directory, ["question", "ask", "B", "Which?", "--option", "A=One", "--option", "B=Two", "--recommend", "A"], undefined, new Date(NOW.getTime() + 1000)), 0);
  const left = await handleGetDashboard({ workspaceId: "w", agentId: "scope-a" }, host(directory));
  const right = await handleGetDashboard({ workspaceId: "w", agentId: "scope-b" }, host(directory));
  assert.ok("dashboard" in left && "dashboard" in right);
  assert.equal(left.dashboard.run?.title, "Chat A");
  assert.equal(right.dashboard.run?.title, "Chat B");
  assert.equal(left.dashboard.questions.open[0]?.id, "Q1");
  assert.equal(right.dashboard.questions.open[0]?.id, "Q1");
  assert.notEqual(left.dashboard.questions.open[0]?.askedAt, right.dashboard.questions.open[0]?.askedAt);

  const sends: string[] = [];
  const home = await mkdtemp(join(tmpdir(), "progress-route-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const queue = new AnswerQueue(async () => "now", home);
  queue.capture({
    agents: {
      ref: (id: string) => ({
        workspaceId: "w",
        status: "idle",
        archivedAt: null,
        pendingPermissions: [],
        refresh: async () => ({}),
        send: async (text: string) => {
          sends.push(`${id}:${text}`);
        },
      }),
    },
  } as never);
  const ask = left.dashboard.questions.open[0]!;
  assert.equal(await queue.send({ workspaceId: "w", agentId: "scope-a", questionId: "Q1", askedAt: ask.askedAt }, { choice: "B" }, true), "sent");
  assert.deepEqual(sends, ["scope-a:Q1 B"]);
  assert.equal(await queue.send({ workspaceId: "w", agentId: "scope-b", questionId: "Q1", askedAt: ask.askedAt }, { choice: "A" }, true), "closed");
});

test("one chat reads the same relative path from the checkout it was recorded in", async (t) => {
  const primary = await repo(t, "primary");
  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-files");
  await writeFile(join(primary, "note.txt"), "primary");
  assert.equal((await git(primary, ["add", "-A"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "note.txt"), "linked");
  assert.equal(await command("scope-files", primary, ["start", "Files"]), 0);
  assert.equal(await command("scope-files", primary, ["deliverable", "add", "Here", "note.txt"]), 0);
  assert.equal(await command("scope-files", primary, ["deliverable", "add", "There", "note.txt"], linked), 0);
  const context = host(primary);
  const dashboard = await handleGetDashboard({ workspaceId: "w", agentId: "scope-files" }, context);
  if (!("dashboard" in dashboard)) throw new Error("missing dashboard");
  // Newest deliverable first: the linked checkout, then the primary.
  const [there, here] = dashboard.dashboard.deliverables;
  assert.equal(here?.path, "note.txt");
  assert.equal(here?.origin, undefined);
  assert.equal(there?.path, "note.txt");
  assert.equal(there?.tab, false);
  assert.ok(there?.origin);
  const herePreview = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-files", ref: "D1" }, context);
  const therePreview = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-files", ref: "D2" }, context);
  assert.deepEqual(herePreview, { kind: "text", text: "primary", bytes: 7, truncated: false });
  assert.deepEqual(therePreview, { kind: "text", text: "linked", bytes: 6, truncated: false });
  assert.equal((await handleResolveDeliverablePath({ workspaceId: "w", agentId: "scope-files", ref: "D1" }, context)).path, join(await readPrimary(findChatStore("scope-files").directory).then((root) => root!), "note.txt"));
});

test("a tool and the command write the same chat, and --worktree stays on the old file", async (t) => {
  const directory = await repo(t, "parity");
  forget(t, "scope-tool");
  const tool = progressTools.find((candidate) => candidate.name === "progress_start")!;
  const parsed = tool.input.parse({ title: "From the tool" });
  const result = await tool.execute(parsed, { agent: { id: "scope-tool", cwd: directory }, signal: new AbortController().signal } as never);
  assert.equal(result.isError, false);
  assert.equal(await runCli(["activity", "add", "From the command"], { cwd: directory, agentId: "scope-tool", now: () => NOW, out() {} }), 0);
  const dashboard = await handleGetDashboard({ workspaceId: "w", agentId: "scope-tool" }, host(directory));
  assert.ok("dashboard" in dashboard);
  assert.equal(dashboard.dashboard.run?.title, "From the tool");
  assert.equal(dashboard.dashboard.activity[0]?.text, "From the command");
  assert.equal(await runCli(["--worktree", "start", "Old"], { cwd: directory, agentId: "scope-tool", now: () => NOW, out() {} }), 0);
  const again = await handleGetDashboard({ workspaceId: "w", agentId: "scope-tool" }, host(directory));
  assert.ok("dashboard" in again);
  assert.equal(again.dashboard.run?.title, "From the tool", "the older file is not this chat");
  assert.equal((await readFile(join(outsideDirectory(directory), "progress.jsonl"), "utf8")).includes("Old"), true);
  t.after(() => rm(outsideDirectory(directory), { recursive: true, force: true }));
});

test("a missing checkout is not replaced, and a nested git dir is not its own checkout", async (t) => {
  const primary = await repo(t, "gone");
  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-gone");
  await writeFile(join(primary, "keep.txt"), "keep");
  assert.equal((await git(primary, ["add", "-A"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "keep.txt"), "other");
  assert.equal(await command("scope-gone", primary, ["start", "Gone"]), 0);
  assert.equal(await command("scope-gone", primary, ["deliverable", "add", "Other", "keep.txt"], linked), 0);
  await rm(linked, { recursive: true, force: true });
  const context = host(primary);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-gone", ref: "D1" }, context), { kind: "outside" });
  await assert.rejects(handleResolveDeliverablePath({ workspaceId: "w", agentId: "scope-gone", ref: "D1" }, context), /no longer available/);
  await writeFile(join(primary, "keep.txt"), "still here");
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-gone", ref: "D1" }, context), { kind: "outside" });

  const vendor = await mkdtemp(join(tmpdir(), "progress-vendor-"));
  t.after(() => rm(vendor, { recursive: true, force: true }));
  assert.equal((await git(vendor, ["init", "-q"])).code, 0);
  await writeFile(join(vendor, "own.txt"), "nested");
  // A git repo that is not a linked worktree of the primary stays outside this chat.
  assert.equal(await command("scope-gone", primary, ["deliverable", "add", "Nested", join(vendor, "own.txt")]), 0);
  const listed = await handleGetDashboard({ workspaceId: "w", agentId: "scope-gone" }, context);
  if (!("dashboard" in listed)) throw new Error("missing dashboard");
  const nested = listed.dashboard.deliverables[0];
  assert.equal(nested?.origin, undefined);
  assert.equal(nested?.tab, false);
});

test("a saved run is portable, and two chats in one second do not share a file", async (t) => {
  const directory = await repo(t, "export");
  const linked = `${directory}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-export-a");
  forget(t, "scope-export-b");
  await writeFile(join(directory, "here.txt"), "here");
  assert.equal((await git(directory, ["add", "-A"])).code, 0);
  assert.equal((await git(directory, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(directory, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "there.txt"), "there");
  assert.equal((await git(directory, ["config", "--local", "paseo-progress.saveRuns", "history"])).code, 0);
  assert.equal(await command("scope-export-a", directory, ["start", "First"]), 0);
  assert.equal(await command("scope-export-a", directory, ["deliverable", "add", "Here", "here.txt"]), 0);
  assert.equal(await command("scope-export-a", directory, ["deliverable", "add", "There", "there.txt"], linked), 0);
  assert.equal(await command("scope-export-b", directory, ["start", "First"]), 0);
  const names = (await readdir(join(directory, "history"))).toSorted();
  assert.equal(names.length, 2);
  const left = runFileName(NOW.toISOString(), "First", "scope-export-a");
  const right = runFileName(NOW.toISOString(), "First", "scope-export-b");
  assert.notEqual(left, right);
  assert.deepEqual(names, [left, right].toSorted());
  const saved = await readFile(join(directory, "history", left), "utf8");
  assert.equal(saved.includes(linked), false);
  assert.equal(saved.includes('"origin"'), false);
  assert.match(saved, /unresolved:there\.txt/);
  assert.match(saved, /here\.txt/);
});

test("a later piece has to be the file the preview named, and a sibling page is source text", async (t) => {
  const primary = await repo(t, "piece");
  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-piece");
  await writeFile(join(primary, "clip.pdf"), "abcdef");
  assert.equal((await git(primary, ["add", "-A"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "page.html"), "<p>Hi</p>");
  assert.equal(await command("scope-piece", primary, ["start", "Pieces"]), 0);
  assert.equal(await command("scope-piece", primary, ["deliverable", "add", "Clip", "clip.pdf", "--kind", "file"]), 0);
  assert.equal(await command("scope-piece", primary, ["deliverable", "add", "Page", "page.html"], linked), 0);
  const context = host(primary);
  const preview = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-piece", ref: "D1" }, context);
  assert.equal(preview.kind, "pdf");
  const identity = "identity" in preview ? preview.identity : "";
  await assert.rejects(handleReadDeliverablePiece({ workspaceId: "w", agentId: "scope-piece", ref: "D1", offset: 0 }, context), /changed/);
  const piece = await handleReadDeliverablePiece({ workspaceId: "w", agentId: "scope-piece", ref: "D1", offset: 1, identity }, context);
  assert.equal(piece.identity, identity);
  await assert.rejects(
    handleReadDeliverablePiece({ workspaceId: "w", agentId: "scope-piece", ref: "D1", offset: 1, identity: `${identity}x` }, context),
    /changed/,
  );
  const page = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-piece", ref: "D2" }, context);
  assert.deepEqual(page, { kind: "text", text: "<p>Hi</p>", bytes: 9, truncated: false });
  const shown = await handleGetDashboard({ workspaceId: "w", agentId: "scope-piece" }, context);
  if (!("dashboard" in shown)) throw new Error("missing dashboard");
  assert.equal(shown.dashboard.deliverables.find((item) => item.title === "Page")?.tab, false);
});

test("a command without a chat does not guess a checkout", async () => {
  const lines: string[] = [];
  assert.equal(await runCli(["start", "Guess"], { cwd: tmpdir(), now: () => NOW, out: (line) => lines.push(line) }), 1);
  assert.match(lines.join("\n"), /does not guess a checkout/);
});

test("a --chat command does not record the shell folder as the checkout", async (t) => {
  const directory = await repo(t, "manual-chat");
  forget(t, "scope-manual");
  const lines: string[] = [];
  assert.equal(await runCli(["--chat", "scope-manual", "start", "Nope"], { cwd: directory, now: () => NOW, out: (line) => lines.push(line) }), 1);
  assert.match(lines.join("\n"), /no checkout yet/);
  assert.equal(await readPrimary(findChatStore("scope-manual").directory), null);
});

test("a junction cannot stand in for a recorded folder, and a stale checkout id is not read", async (t) => {
  const primary = await repo(t, "junction");
  const outsideDir = await mkdtemp(join(tmpdir(), "progress-junction-"));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  forget(t, "scope-junction");
  await mkdir(join(primary, "box"), { recursive: true });
  await writeFile(join(primary, "box", "note.txt"), "inside");
  assert.equal(await command("scope-junction", primary, ["start", "Box"]), 0);
  assert.equal(await command("scope-junction", primary, ["deliverable", "add", "Note", "box/note.txt"]), 0);
  await rm(join(primary, "box"), { recursive: true, force: true });
  await writeFile(join(outsideDir, "note.txt"), "swapped");
  await linkFolderIn(primary, "box", outsideDir);
  const context = host(primary);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-junction", ref: "D1" }, context), { kind: "outside" });

  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  await writeFile(join(primary, "keep.txt"), "keep");
  assert.equal((await git(primary, ["add", "keep.txt"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "keep.txt"), "other");
  assert.equal(await command("scope-junction", primary, ["deliverable", "add", "Other", "keep.txt"], linked), 0);
  const log = join(findChatStore("scope-junction").directory, "progress.jsonl");
  const text = await readFile(log, "utf8");
  assert.match(text, /"originId":"[^"]+"/);
  await writeFile(log, text.replace(/"originId":"[^"]+"/, '"originId":"0:0"'));
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-junction", ref: "D2" }, context), { kind: "outside" });
});

test("export after a second run keeps that run and drops a bad line", async (t) => {
  const directory = await repo(t, "portable-run");
  forget(t, "scope-export-run");
  assert.equal(await command("scope-export-run", directory, ["start", "First"]), 0);
  assert.equal(await command("scope-export-run", directory, ["activity", "add", "Old"]), 0);
  assert.equal(await command("scope-export-run", directory, ["start", "Second"]), 0);
  const log = join(findChatStore("scope-export-run").directory, "progress.jsonl");
  await writeFile(log, `${await readFile(log, "utf8")}not json\n`);
  assert.equal((await git(directory, ["config", "--local", "paseo-progress.saveRuns", "history"])).code, 0);
  assert.equal(await command("scope-export-run", directory, ["activity", "add", "New"]), 0);
  const names = await readdir(join(directory, "history"));
  assert.equal(names.length, 1);
  const saved = await readFile(join(directory, "history", names[0]!), "utf8");
  assert.equal(saved.includes("Old"), false);
  assert.equal(saved.includes("not json"), false);
  assert.equal(saved.includes("First"), false);
  assert.match(saved, /Second/);
  assert.match(saved, /New/);
});

test("a stale worktree registration is not that checkout", async (t) => {
  const primary = await repo(t, "stale-admin");
  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-stale-admin");
  await writeFile(join(primary, "keep.txt"), "keep");
  assert.equal((await git(primary, ["add", "keep.txt"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "keep.txt"), "other");
  assert.equal(await command("scope-stale-admin", primary, ["start", "Stale"]), 0);
  assert.equal(await command("scope-stale-admin", primary, ["deliverable", "add", "Other", "keep.txt"], linked), 0);
  const context = host(primary);
  const preview = () => handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-stale-admin", ref: "D1" }, context);
  const healthy = await preview();
  assert.equal(healthy.kind, "text");
  assert.equal(healthy.kind === "text" ? healthy.text : "", "other");
  const log = await readFile(join(findChatStore("scope-stale-admin").directory, "progress.jsonl"), "utf8");
  assert.match(log, /"originId":"\d+:\d+\|\d+:\d+"/);
  const pointed = /^gitdir:\s*(.+)$/im.exec(await readFile(join(linked, ".git"), "utf8"))?.[1]?.trim() ?? "";
  const admin = resolveGitPath(linked, pointed);
  const gitdir = join(admin, "gitdir");
  const back = await readFile(gitdir, "utf8");
  await writeFile(gitdir, `${join(primary, "not-the-checkout")}\n`);
  assert.deepEqual(await preview(), { kind: "outside" });
  await writeFile(gitdir, back);
  assert.equal((await preview()).kind, "text", "the restored registry reads the linked file again");
  const kept = `${admin}-kept`;
  await rename(admin, kept);
  await cp(kept, admin, { recursive: true });
  assert.deepEqual(await preview(), { kind: "outside" });
});

function resolveGitPath(checkout: string, pointed: string): string {
  return isAbsolute(pointed) ? pointed : join(checkout, pointed);
}

test("a chat started in a linked checkout reads a file in the main checkout", async (t) => {
  const main = await repo(t, "main-from-linked");
  const linked = `${main}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-linked-main");
  await writeFile(join(main, "note.txt"), "from-main");
  assert.equal((await git(main, ["add", "note.txt"])).code, 0);
  assert.equal((await git(main, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(main, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "note.txt"), "from-linked");
  assert.equal(await command("scope-linked-main", linked, ["start", "Linked"]), 0);
  assert.equal(samePath((await readPrimary(findChatStore("scope-linked-main").directory)) ?? "", linked), true);
  assert.equal(await command("scope-linked-main", linked, ["deliverable", "add", "Main", "note.txt"], main), 0);
  const context = host(linked);
  const dashboard = await handleGetDashboard({ workspaceId: "w", agentId: "scope-linked-main" }, context);
  if (!("dashboard" in dashboard)) throw new Error("missing dashboard");
  const item = dashboard.dashboard.deliverables[0];
  assert.equal(item?.path, "note.txt");
  assert.equal(samePath(item?.origin ?? "", main), true);
  assert.match(item?.originId ?? "", /^\d+:\d+\|\d+:\d+$/);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-linked-main", ref: "D1" }, context), {
    kind: "text",
    text: "from-main",
    bytes: 9,
    truncated: false,
  });
});

test("a linked file with no saved identity is not opened", async (t) => {
  const primary = await repo(t, "missing-id");
  const linked = `${primary}-linked`;
  t.after(() => rm(linked, { recursive: true, force: true }));
  forget(t, "scope-missing-id");
  await writeFile(join(primary, "note.txt"), "primary");
  assert.equal((await git(primary, ["add", "note.txt"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "note.txt"), "linked");
  assert.equal(await command("scope-missing-id", primary, ["start", "Missing"]), 0);
  assert.equal(await command("scope-missing-id", primary, ["deliverable", "add", "Here", "note.txt"]), 0);
  assert.equal(await command("scope-missing-id", primary, ["deliverable", "add", "There", "note.txt"], linked), 0);
  const logPath = join(findChatStore("scope-missing-id").directory, "progress.jsonl");
  const lines = (await readFile(logPath, "utf8")).split("\n").filter((line) => line.length > 0);
  const next = lines.map((line) => {
    const event = JSON.parse(line) as { origin?: string; originId?: string };
    if (!event.origin) return line;
    assert.match(event.originId ?? "", /^\d+:\d+\|\d+:\d+$/);
    delete event.originId;
    return JSON.stringify(event);
  });
  await writeFile(logPath, `${next.join("\n")}\n`);
  const context = host(primary);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-missing-id", ref: "D1" }, context), {
    kind: "text",
    text: "primary",
    bytes: 7,
    truncated: false,
  });
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-missing-id", ref: "D2" }, context), { kind: "outside" });
});

test("the checkout root is a folder, and a redirected worktree is not read", async (t) => {
  const primary = await repo(t, "root-folder");
  const linked = `${primary}-linked`;
  const outsideDir = await mkdtemp(join(tmpdir(), "progress-redirect-"));
  t.after(() => Promise.all([linked, outsideDir].map((path) => rm(path, { recursive: true, force: true }))));
  forget(t, "scope-root");
  await writeFile(join(primary, "keep.txt"), "keep");
  assert.equal((await git(primary, ["add", "keep.txt"])).code, 0);
  assert.equal((await git(primary, ["commit", "-qm", "init"])).code, 0);
  assert.equal((await git(primary, ["worktree", "add", "-q", linked])).code, 0);
  await writeFile(join(linked, "keep.txt"), "other");
  assert.equal(await command("scope-root", primary, ["start", "Root"]), 0);
  assert.equal(await command("scope-root", primary, ["deliverable", "add", "Root", "./"]), 0);
  assert.equal(await command("scope-root", primary, ["deliverable", "add", "Other", "keep.txt"], linked), 0);
  const context = host(primary);
  const root = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-root", ref: "D1" }, context);
  assert.equal(root.kind, "folder");
  await rm(linked, { recursive: true, force: true });
  await writeFile(join(outsideDir, "keep.txt"), "redirected");
  await linkFolderIn(dirname(linked), basename(linked), outsideDir);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-root", ref: "D2" }, context), { kind: "outside" });
  assert.equal(await command("scope-root", primary, ["deliverable", "add", "Redirected", "keep.txt"], outsideDir), 0);
  const listed = await handleGetDashboard({ workspaceId: "w", agentId: "scope-root" }, context);
  if (!("dashboard" in listed)) throw new Error("missing dashboard");
  assert.equal(listed.dashboard.deliverables.find((item) => item.title === "Redirected")?.origin, undefined);
  assert.deepEqual(await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-root", ref: "D3" }, context), { kind: "outside" });
});

test("a same-size rewrite is not the opened file", async (t) => {
  const primary = await repo(t, "rewrite");
  forget(t, "scope-rewrite");
  await writeFile(join(primary, "clip.pdf"), "abcd");
  assert.equal(await command("scope-rewrite", primary, ["start", "Clip"]), 0);
  assert.equal(await command("scope-rewrite", primary, ["deliverable", "add", "Clip", "clip.pdf"]), 0);
  const context = host(primary);
  const preview = await handlePreviewDeliverable({ workspaceId: "w", agentId: "scope-rewrite", ref: "D1" }, context);
  assert.equal(preview.kind, "pdf");
  const identity = "identity" in preview ? preview.identity : "";
  await writeFile(join(primary, "clip.pdf"), "wxyz");
  await assert.rejects(
    handleReadDeliverablePiece({ workspaceId: "w", agentId: "scope-rewrite", ref: "D1", offset: 0, identity }, context),
    /changed/,
  );
});
