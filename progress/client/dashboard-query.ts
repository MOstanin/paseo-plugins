import { useRpc } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type DashboardResult, getDashboard } from "../shared/rpc";

type FetchDashboard = (input: { workspaceId: string; agentId: string; since?: string }) => Promise<RpcOutput<typeof getDashboard>>;

export const POLL_MS = 3_000;

// `previous` is what the cache already holds. Polls send its version, and an
// "unchanged" reply keeps that same object, so nothing re-renders.
// The key is the host and the chat. Two chats in one checkout do not share it.
export function dashboardQueryOptions(
  fetchDashboard: FetchDashboard,
  hostId: string,
  workspaceId: string,
  agentId: string | null,
  previous?: () => DashboardResult | undefined,
) {
  return {
    queryKey: ["progress", "dashboard", hostId, agentId],
    queryFn: async (): Promise<DashboardResult> => {
      const last = previous?.();
      const result = await fetchDashboard({ workspaceId, agentId: agentId!, ...(last ? { since: last.version } : {}) });
      return "unchanged" in result && last ? last : (result as DashboardResult);
    },
    enabled: Boolean(agentId),
    staleTime: POLL_MS,
    refetchInterval: POLL_MS,
  };
}

export function useDashboard(hostId: string, workspaceId: string, agentId: string | null) {
  const fetchDashboard = useRpc(getDashboard);
  const queryClient = useQueryClient();
  const options = dashboardQueryOptions(fetchDashboard, hostId, workspaceId, agentId, () => queryClient.getQueryData<DashboardResult>(options.queryKey));
  return useQuery(options);
}
