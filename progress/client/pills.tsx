import type { PluginButtonContentProps, PluginButtonIconProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { type AttentionResult, getAttention } from "../shared/rpc";
import { isIdle, type Pill, pillFor } from "./pill-state";
import { observeDirectory, type PaseoAgentUpdate } from "./directory";
import { onPanelOpened } from "./panel-opened";
import { IconSwap } from "./motion";
import { Spinner } from "./spinner";
import { messagesFor, resolveLocale } from "./i18n";
import { ProgressLanguageProvider, useProgressLanguage } from "./language";
import { AttentionPopover } from "./pill-popover";

export const PILL_POLL_MS = 5_000;
// A worktree with nothing going on (no file, or a closed run with nothing
// waiting) is checked on every 6th poll, 30 seconds. Its agents' updates
// still trigger a check, at most once a poll interval.
export const IDLE_POLL_EVERY = 6;

export function progressPanel(): { id: "progress"; location: "explorer" } {
  return { id: "progress", location: "explorer" };
}

type ListedAgent = { id: string; workspaceId?: string | null; hostId?: string; status?: string };

// A pill above the message box for every agent that has something to show;
// pill-state.ts decides what. Questions or something stuck open a popover.
// The other pills open that agent's panel.
export function contributePills(client: PluginClientContext) {
  // One report per agent. This client is one host; the panel event still names its host.
  const reports = new Map<string, AttentionResult>();
  const running = new Set<string>();
  let locale = resolveLocale("system");
  const phone = Platform.OS !== "web";
  const pillOf = (workspaceId: string) => pillFor(reports.get(workspaceId), { phone, running: running.has(workspaceId) }, messagesFor(locale));
  // Per chat, so opening one panel cannot retire another chat's in-flight poll.
  const openedGeneration = new Map<string, number>();
  const listeners = new Set<() => void>();
  const pills = new Map<string, { workspaceId: string; label: string; title: string; mode: Pill["mode"]; pill: PluginButtonRegistration }>();
  const pending = new Set<string>();
  // Polls left before an idle workspace is checked again, and when each was last checked.
  const idleWait = new Map<string, number>();
  const checkedAt = new Map<string, number>();
  let agents: ListedAgent[] = [];
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // The rule doesn't count <LocalizedPillIcon />, which closes over this scope, as a use of it.
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  function PillIcon(props: PluginButtonIconProps) {
    return (
      <ProgressLanguageProvider>
        <LocalizedPillIcon {...props} />
      </ProgressLanguageProvider>
    );
  }

  function LocalizedPillIcon(props: PluginButtonIconProps) {
    const language = useProgressLanguage();
    useEffect(() => {
      if (stopped || locale === language.locale) return;
      locale = language.locale;
      publish();
    }, [language.locale]);
    const icon = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      () => ("agentId" in props && props.agentId ? pillOf(props.agentId)?.icon : undefined) ?? "checklist",
    );
    return (
      <IconSwap swapKey={icon} size={props.size}>
        {icon === "stuck" ? (
          <Icon name="OctagonAlert" size={props.size} color={props.theme.colors.statusDanger} />
        ) : icon === "questions" ? (
          <Icon name="MessageCircleQuestion" size={props.size} color={props.color} />
        ) : icon === "working" ? (
          <Spinner color={props.color} size={props.size} />
        ) : (
          <Icon name="ListChecks" size={props.size} color={props.color} />
        )}
      </IconSwap>
    );
  }

  const panel = progressPanel();
  const openPanel = (workspaceId: string, agentId: string) => {
    client.openPanel(panel.id, { workspaceId, agentId, location: panel.location });
  };

  const buttonFor = (agent: ListedAgent, mode: Pill["mode"], label: string) =>
    mode === "attention"
      ? { title: messagesFor(locale).needsYou, icon: PillIcon, label, behavior: { kind: "popover" as const, Content: PillContent } }
      : {
          title: messagesFor(locale).openProgress,
          icon: PillIcon,
          label,
          behavior: { kind: "action" as const, onPress: () => openPanel(agent.workspaceId ?? "", agent.id) },
        };

  function PillContent(props: PluginButtonContentProps) {
    const agentId = "agentId" in props ? props.agentId : "";
    return (
      <ProgressLanguageProvider>
        <AttentionPopover {...props} openPanel={() => openPanel(props.workspaceId, agentId)} />
      </ProgressLanguageProvider>
    );
  }

  const publish = () => {
    if (stopped) return;
    const seen = new Set<string>();
    for (const agent of agents) {
      const workspaceId = agent.workspaceId;
      if (!workspaceId) continue;
      const wanted = pillOf(agent.id);
      if (!wanted) continue;
      const { mode, label } = wanted;
      const title = mode === "attention" ? messagesFor(locale).needsYou : messagesFor(locale).openProgress;
      seen.add(agent.id);
      const existing = pills.get(agent.id);
      if (existing && existing.workspaceId !== workspaceId) {
        existing.pill.remove();
        pills.delete(agent.id);
      }
      const entry = pills.get(agent.id);
      if (!entry) {
        const pill = client.addComposerPill({ id: "progress-attention", workspaceId, agentId: agent.id, button: buttonFor(agent, mode, label) });
        pills.set(agent.id, { workspaceId, title, label, mode, pill });
      } else if (entry.mode !== mode) {
        entry.pill.update(buttonFor(agent, mode, label));
        Object.assign(entry, { mode, label, title });
      } else if (entry.label !== label || entry.title !== title) {
        entry.pill.update({ label, title });
        Object.assign(entry, { label, title });
      }
    }
    for (const [agentId, entry] of pills) {
      if (!seen.has(agentId)) {
        entry.pill.remove();
        pills.delete(agentId);
      }
    }
  };

  const redrawIcons = () => {
    for (const listener of listeners) listener();
  };
  const setReport = (agentId: string, next: AttentionResult | undefined) => {
    if (next) reports.set(agentId, next);
    else reports.delete(agentId);
    redrawIcons();
  };
  const setRunning = (agent: ListedAgent) => {
    const isRunning = agent.status === "running";
    if (running.has(agent.id) === isRunning) return;
    if (isRunning) running.add(agent.id);
    else running.delete(agent.id);
    redrawIcons();
  };

  const refresh = async (agentId: string) => {
    const agent = agents.find((item) => item.id === agentId);
    if (stopped || !agent?.workspaceId || pending.has(agentId)) return;
    pending.add(agentId);
    checkedAt.set(agentId, Date.now());
    const generation = openedGeneration.get(agentId) ?? 0;
    try {
      const result = await client.rpc(getAttention, { workspaceId: agent.workspaceId, agentId });
      if (stopped || !agents.some((item) => item.id === agentId && item.workspaceId === agent.workspaceId)) return;
      // The panel was opened while this poll was in flight: its answer is already out of date.
      const openedSince = (openedGeneration.get(agentId) ?? 0) !== generation;
      setReport(agentId, openedSince ? { ...result, panelOpened: true } : result);
      if (isIdle(result)) idleWait.set(agentId, IDLE_POLL_EVERY - 1);
      else idleWait.delete(agentId);
      publish();
    } catch {
      /* Try again on the next poll. */
    } finally {
      pending.delete(agentId);
    }
  };
  const watched = () => agents.flatMap((agent) => (agent.workspaceId ? [agent.id] : []));
  const due = (agentId: string) => {
    const wait = idleWait.get(agentId);
    if (!wait) return true;
    idleWait.set(agentId, wait - 1);
    return false;
  };
  // An agent update can mean a new run; check soon, but not on every update.
  const nudge = (agentId: string) => {
    if (Date.now() - (checkedAt.get(agentId) ?? 0) >= PILL_POLL_MS) void refresh(agentId);
  };
  // The next poll doesn't wait on this one: a slow chat can't hold up every pill.
  const sync = () => {
    for (const agentId of watched().filter(due)) void refresh(agentId);
    if (!stopped) timer = setTimeout(sync, PILL_POLL_MS);
  };

  const stopAgents = observeDirectory({
    list: (options) => client.paseo.agents.list({ ...options, filter: { includeArchived: false } }),
    select: (message) => (message.type === "agent_update" ? message.payload : undefined),
    snapshot: (entries) => {
      agents = entries.map(({ agent }) => agent);
      for (const agent of agents) setRunning(agent);
      for (const id of watched()) if (!reports.has(id)) void refresh(id);
      publish();
    },
    update: (update: PaseoAgentUpdate) => {
      const id = update.kind === "remove" ? update.agentId : update.agent.id;
      agents = agents.filter((agent) => agent.id !== id);
      if (update.kind === "remove") {
        idleWait.delete(id);
        checkedAt.delete(id);
        running.delete(id);
        setReport(id, undefined);
      } else {
        agents.push(update.agent);
        setRunning(update.agent);
        if (update.agent.workspaceId) nudge(update.agent.id);
      }
      publish();
    },
  });
  const stopOpened = onPanelOpened((hostId, agentId) => {
    const agent = agents.find((item) => item.id === agentId);
    if (agent?.hostId && hostId && agent.hostId !== hostId) return;
    openedGeneration.set(agentId, (openedGeneration.get(agentId) ?? 0) + 1);
    const report = reports.get(agentId);
    if (report) setReport(agentId, { ...report, panelOpened: true });
    publish();
  });
  timer = setTimeout(sync, PILL_POLL_MS);

  return () => {
    stopped = true;
    stopAgents();
    stopOpened();
    if (timer) clearTimeout(timer);
    for (const { pill } of pills.values()) pill.remove();
    pills.clear();
    listeners.clear();
  };
}
