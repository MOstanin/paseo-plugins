// One Progress dashboard per Paseo chat, kept outside every repo. A file's
// checkout is recorded on the file. It is never the checkout the panel is
// showing, and a missing checkout is not replaced with another one.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Stats } from "node:fs";
import { latestRun, parseProgress } from "../shared/dashboard.ts";
import type { FileLink } from "../shared/events.ts";
import { findRoot, inGitFolder, outside } from "./paths.ts";
import { git, historyFolder, runFileName, stateRoot, type Store } from "./store.ts";
import { makeFoldersIn, writeFileIn } from "./system.ts";

const PRIMARY_NAME = "primary.json";
const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function encodeChatId(agentId: string): string {
  const id = agentId.trim();
  if (!id || id === "." || id === ".." || id.split(/[\\/]/).includes("..")) throw new Error("This chat has no id.");
  if (SAFE_CHAT_ID.test(id)) return id;
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 20);
  const slug = id.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 24);
  return `${slug ? `${slug}-` : ""}${hash}`;
}

// Disjoint from the older per-checkout folders, which sit directly under the state root.
export function chatDirectory(agentId: string, home = homedir()): string {
  return join(stateRoot(home), "chats", encodeChatId(agentId));
}

export function findChatStore(agentId: string, home = homedir()): Store {
  const directory = chatDirectory(agentId, home);
  return { directory, shown: directory.startsWith(home) ? `~${directory.slice(home.length)}` : directory };
}

export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function canonicalDirectory(directory: string): Promise<string> {
  const info = await lstat(directory).catch(() => null);
  if (!info) throw new Error(`${directory} is not available.`);
  const real = await realpath(directory);
  if (!(await stat(real)).isDirectory()) throw new Error(`${directory} is not a checkout.`);
  return real;
}

// The checkout this chat records into. A primary already on disk wins, and
// the panel does not ask Paseo again. The first look uses the agent's checkout.
export async function chatPrimary(agentId: string, paseo: PluginHandlerContext["paseo"]): Promise<string> {
  const recorded = await readPrimaryRecord(findChatStore(agentId).directory);
  if (recorded) return assertRecordedCheckout(recorded);
  const agent = paseo.agents.ref(agentId);
  const found = await agent.refresh();
  if (!found || !agent.cwd) throw new Error("This chat has no checkout.");
  return canonicalDirectory(findRoot(agent.cwd));
}

type PrimaryRecord = { root: string; id?: string };

async function readPrimaryRecord(directory: string): Promise<PrimaryRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, PRIMARY_NAME), "utf8")) as { root?: unknown; id?: unknown };
    if (typeof parsed.root !== "string" || !parsed.root) return null;
    return { root: parsed.root, id: typeof parsed.id === "string" ? parsed.id : undefined };
  } catch {
    return null;
  }
}

export async function readPrimary(directory: string): Promise<string | null> {
  return (await readPrimaryRecord(directory))?.root ?? null;
}

// dev:ino of a checkout directory. A new folder at the same path does not keep it.
export async function checkoutId(directory: string): Promise<string> {
  const info = await stat(directory);
  return `${info.dev}:${info.ino}`;
}

// The stored checkout, or an error when that folder now points somewhere else.
async function assertRecordedCheckout(record: PrimaryRecord): Promise<string> {
  let canonical: string;
  try {
    canonical = await canonicalDirectory(record.root);
  } catch {
    throw new Error(`${record.root} is no longer available.`);
  }
  if (!samePath(canonical, record.root) || (record.id && record.id !== (await checkoutId(canonical)))) {
    throw new Error(`${record.root} no longer points at that checkout.`);
  }
  return canonical;
}

// The first checkout this chat records stays its primary. A later command from
// another checkout does not move it, and a missing primary is not replaced.
export async function ensurePrimary(directory: string, cwd: string): Promise<string> {
  const existing = await readPrimaryRecord(directory);
  if (existing) return assertRecordedCheckout(existing);
  const root = await canonicalDirectory(findRoot(cwd));
  await writeFileIn(directory, PRIMARY_NAME, `${JSON.stringify({ root, id: await checkoutId(root) })}\n`, { atomic: true, mode: 0o600 });
  const saved = await readPrimaryRecord(directory);
  return saved ? assertRecordedCheckout(saved) : root;
}

// Linked checkouts git itself lists for the primary. A `.git` entry or a
// common-dir printed by some other directory is not a source.
export async function registeredWorktrees(primary: string): Promise<string[]> {
  const { code, stdout } = await git(primary, ["worktree", "list", "--porcelain"]);
  if (code !== 0) return [];
  const roots: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length).trim();
    const path = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/g, "$1") : raw;
    if (path) roots.push(path);
  }
  return roots;
}

async function gitCommonDir(directory: string): Promise<string | null> {
  const { code, stdout } = await git(directory, ["rev-parse", "--git-common-dir"]);
  if (code !== 0) return null;
  const raw = stdout.trim();
  if (!raw) return null;
  // Asked of the primary only. A path from another checkout is not used.
  const absolute = isAbsolute(raw) ? raw : resolve(directory, raw);
  return realpath(absolute).catch(() => null);
}

function regularFile(info: Stats | null): info is Stats {
  return info !== null && info.isFile() && !info.isSymbolicLink();
}

// The primary's registry names each linked checkout's admin directory. The
// checkout `.git` is a regular file, not a link, and the admin `gitdir` names
// that same file. Returns the admin directory's dev:ino, or null.
async function registryOwns(common: string, checkout: string): Promise<string | null> {
  const dotGit = join(checkout, ".git");
  const info = await lstat(dotGit).catch(() => null);
  if (!regularFile(info)) return null;
  const text = await readFile(dotGit, "utf8").catch(() => "");
  const pointed = /^gitdir:\s*(.+)$/im.exec(text)?.[1]?.trim();
  if (!pointed) return null;
  const adminPath = resolve(isAbsolute(pointed) ? pointed : resolve(checkout, pointed));
  const adminInfo = await lstat(adminPath).catch(() => null);
  const adminReal = await realpath(adminPath).catch(() => null);
  // A junction or symlink has a different real path. The registry entry itself is the directory.
  if (!adminInfo?.isDirectory() || adminInfo.isSymbolicLink() || !adminReal || !samePath(adminReal, adminPath)) return null;
  const parent = dirname(adminReal);
  if (!samePath(parent, join(common, "worktrees"))) return null;
  const name = basename(adminReal);
  if (!name || name === "." || name === ".." || inGitFolder(name)) return null;
  let names: string[] = [];
  try {
    names = await readdir(parent);
  } catch {
    return null;
  }
  if (!names.some((entry) => samePath(join(parent, entry), adminReal))) return null;
  const backText = (await readFile(join(adminPath, "gitdir"), "utf8").catch(() => "")).trim();
  if (!backText) return null;
  const backPath = resolve(isAbsolute(backText) ? backText : resolve(adminPath, backText));
  const backInfo = await lstat(backPath).catch(() => null);
  // The registry path is this file. A link that lands on it is not this file.
  if (!regularFile(backInfo) || !samePath(backPath, dotGit) || backInfo.dev !== info.dev || backInfo.ino !== info.ino) return null;
  return `${adminInfo.dev}:${adminInfo.ino}`;
}

// The main checkout in the trusted listing. Its `.git` is the common directory, not a linked admin file.
async function mainGitDirectoryId(common: string, checkout: string): Promise<string | null> {
  const dotGit = join(checkout, ".git");
  const info = await lstat(dotGit).catch(() => null);
  const real = await realpath(dotGit).catch(() => null);
  if (!info?.isDirectory() || info.isSymbolicLink() || !real || !samePath(real, dotGit) || !samePath(real, common)) return null;
  return `${info.dev}:${info.ino}`;
}

// Checkout dev:ino and the registry directory's dev:ino. Both are checked again on open.
async function linkedOriginId(checkout: string, common: string): Promise<string | null> {
  const adminId = (await registryOwns(common, checkout)) ?? (await mainGitDirectoryId(common, checkout));
  return adminId ? `${await checkoutId(checkout)}|${adminId}` : null;
}

async function trustedRoots(primary: string): Promise<string[]> {
  const canonical = await canonicalDirectory(primary);
  if (!samePath(canonical, primary)) throw new AttachmentUnavailable(`${primary} no longer points at that checkout.`);
  const common = await gitCommonDir(canonical);
  const roots = new Set<string>([canonical]);
  if (!common) return [...roots];
  for (const listed of await registeredWorktrees(canonical)) {
    const real = await canonicalDirectory(listed).catch(() => null);
    // A listed path that now redirects is not that checkout, so its target is not trusted.
    if (!real || !samePath(real, listed) || samePath(real, canonical)) continue;
    if ((await registryOwns(common, real)) || (await mainGitDirectoryId(common, real))) roots.add(real);
  }
  return [...roots];
}

function lexicalInside(root: string, absolute: string): string | null {
  const inside = relative(root, absolute);
  if (outside(inside) || inGitFolder(inside)) return null;
  return inside;
}

async function existingAncestor(path: string): Promise<string | null> {
  let current = path;
  while (true) {
    if (await lstat(current).then(() => true, () => false)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// A local path recorded for this chat: relative to the trusted checkout that
// contains it. Anything else stays absolute and is not given an origin, so it
// cannot be opened later.
export async function locateNewFile(target: string, cwd: string, primary: string): Promise<{ path: string; origin?: string; originId?: string }> {
  const absolute = resolve(cwd, target);
  const directory = target.endsWith("/") || target.endsWith(sep) || (await stat(absolute).catch(() => null))?.isDirectory();
  const suffix = directory ? "/" : "";
  const trusted = await trustedRoots(primary);
  const primaryReal = trusted[0];
  const ancestor = await existingAncestor(absolute);
  const realAncestor = ancestor ? await realpath(ancestor).catch(() => null) : null;
  if (ancestor && !realAncestor) return { path: absolute + suffix };
  const match = trusted
    .filter((root) => lexicalInside(root, absolute) !== null && (realAncestor === null || lexicalInside(root, realAncestor) !== null))
    .toSorted((a, b) => b.length - a.length)[0];
  if (!match) return { path: absolute + suffix };
  if (ancestor) {
    const rest = relative(ancestor, absolute);
    if (outside(rest) || inGitFolder(rest)) return { path: absolute + suffix };
  }
  const inside = lexicalInside(match, absolute)!;
  const path = (inside ? inside.split(sep).join("/") : "./") + suffix;
  if (samePath(match, primaryReal)) return { path };
  const common = await gitCommonDir(primaryReal);
  const originId = common ? await linkedOriginId(match, common) : null;
  return originId ? { path, origin: match, originId } : { path: absolute + suffix };
}

function recordedPath(path: string): string {
  const bare = path.replace(/[\\/]+$/, "");
  return bare === "" || bare === "." ? "." : bare;
}

function insideCheckout(root: string, target: string): boolean {
  const inside = relative(root, target);
  return inside === "" || (!outside(inside) && !inGitFolder(inside));
}

export function fileIdentity(info: Stats, realTarget: string): string {
  return `${resolve(realTarget)}\0${info.dev}:${info.ino}:${info.size}:${Math.trunc(info.mtimeMs)}:${Math.trunc(info.ctimeMs)}`;
}

export class AttachmentUnavailable extends Error {}

// The recorded checkout and the leaf, checked again at open time. A gone
// checkout, a checkout git no longer lists, or a path that leaves the
// recorded folder does not fall back to another file.
export async function resolveRecordedFile(
  primary: string,
  storedPath: string,
  origin: string | undefined,
  originId: string | undefined,
  inner: string,
): Promise<{ path: string; realTarget: string; origin: string; identity: string; inPrimary: boolean }> {
  if (!storedPath || isAbsolute(storedPath) || outside(storedPath)) {
    throw new AttachmentUnavailable(`${storedPath || "This file"} is outside this chat's checkouts.`);
  }
  const recorded = origin ?? primary;
  let canonical: string;
  try {
    canonical = await canonicalDirectory(recorded);
  } catch {
    throw new AttachmentUnavailable(`${storedPath} was recorded in ${recorded}, which is no longer available.`);
  }
  // A file outside this chat's primary keeps the checkout and registry identities from when it was recorded.
  // A missing identity is not this primary and is not another checkout.
  const common = await gitCommonDir(primary);
  const originNow = common ? await linkedOriginId(canonical, common) : null;
  const nonPrimary = !samePath(canonical, primary);
  if (!samePath(canonical, recorded) || (nonPrimary && originId !== originNow)) {
    throw new AttachmentUnavailable(`${storedPath} was recorded in ${recorded}, which no longer points at that checkout.`);
  }
  const trusted = await trustedRoots(primary);
  if (!trusted.some((root) => samePath(root, canonical))) {
    throw new AttachmentUnavailable(`${storedPath} is not in a checkout of this chat.`);
  }
  const folder = storedPath;
  const path = inner ? join(folder, inner) : folder;
  if (inGitFolder(path) || (inner && (outside(inner) || inGitFolder(inner)))) {
    throw new AttachmentUnavailable(`${path} is outside ${folder}.`);
  }
  if (outside(relative(resolve(canonical, folder), resolve(canonical, path)))) {
    throw new AttachmentUnavailable(`${path} is outside ${folder}.`);
  }
  const logical = resolve(canonical, recordedPath(path));
  const realTarget = await realpath(logical).catch(() => null);
  if (!realTarget) throw new AttachmentUnavailable(`${path} no longer exists.`);
  // The recorded folder and the leaf, each real, both inside the checkout.
  // The checkout root has no parent inside itself, and that is still this checkout.
  const baseReal = await realpath(resolve(canonical, recordedPath(folder))).catch(() => null);
  if (!baseReal) throw new AttachmentUnavailable(`${path} is outside this checkout.`);
  if (!insideCheckout(canonical, baseReal)) throw new AttachmentUnavailable(`${path} is outside this checkout.`);
  if (!insideCheckout(baseReal, realTarget)) throw new AttachmentUnavailable(`${path} is outside ${folder}.`);
  if (!insideCheckout(canonical, realTarget)) throw new AttachmentUnavailable(`${path} is outside this checkout.`);
  const info = await stat(realTarget);
  return { path, realTarget, origin: canonical, identity: fileIdentity(info, realTarget), inPrimary: samePath(canonical, trusted[0]) };
}

function portableFile(file: FileLink, primary: string): FileLink {
  if (file.url) return { url: file.url, ...(file.label ? { label: file.label } : {}) };
  const path = file.path ?? "";
  const primaryFile = (!file.origin || samePath(file.origin, primary)) && path && !isAbsolute(path) && !outside(path) && !inGitFolder(path);
  if (primaryFile) return { path, ...(file.label ? { label: file.label } : {}) };
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "file";
  return { path: `unresolved:${name}`, label: file.label ?? "other checkout" };
}

function portableEvent(event: Record<string, unknown>, primary: string): Record<string, unknown> {
  const next = { ...event };
  delete next.origin;
  delete next.originId;
  if (Array.isArray(event.files)) next.files = event.files.map((file) => portableFile(file as FileLink, primary));
  if (event.source && typeof event.source === "object") next.source = portableFile(event.source as FileLink, primary);
  if (typeof event.path === "string" || event.origin) {
    const file = portableFile({ path: typeof event.path === "string" ? event.path : undefined, url: typeof event.url === "string" ? event.url : undefined, label: typeof event.label === "string" ? event.label : undefined, origin: typeof event.origin === "string" ? event.origin : undefined }, primary);
    delete next.path;
    delete next.url;
    if (file.path) next.path = file.path;
    if (file.url) next.url = file.url;
    if (file.label && event.label) next.label = file.label;
    else if (file.label && file.path?.startsWith("unresolved:")) next.label = file.label;
  }
  return next;
}

// A copy safe to commit: paths in the primary checkout stay relative to it,
// and every other checkout becomes a label. Machine paths are not included.
export function portableLog(text: string, primary: string): string {
  // Validated events of the latest run only. A bad line and an earlier run are left out.
  const run = latestRun(parseProgress(text).events);
  if (run[0]?.event.type !== "run.start") return "";
  const lines = run.map(({ event }) => JSON.stringify(portableEvent({ ...event }, primary)));
  return lines.length ? `${lines.join("\n")}\n` : "";
}

// Saves into the primary checkout only, under the repo's existing opt-in.
// The file name distinguishes chats that start in the same second.
export async function saveChatCopy(primary: string, text: string, chatId: string): Promise<void> {
  const folder = await historyFolder(primary);
  if (!folder) return;
  const portable = portableLog(text, primary);
  const [start] = latestRun(parseProgress(portable).events);
  if (start?.event.type !== "run.start") return;
  const real = await realpath(primary).catch(() => null);
  if (!real || !samePath(real, primary)) return;
  const directory = await makeFoldersIn(real, folder.split("/").join(sep));
  if (!directory) return;
  const body = portable.endsWith("\n") ? portable : `${portable}\n`;
  await writeFileIn(directory, runFileName(start.event.ts, start.event.title, chatId), body, { atomic: true });
}
