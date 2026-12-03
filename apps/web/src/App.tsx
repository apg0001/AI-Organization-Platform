import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, lazy, Suspense, useEffect, useMemo, useState } from "react";
import { createBrowserRouter, Outlet } from "react-router";
// react-router/dom의 RouterProvider는 ReactDOM.flushSync를 연결한다. 대화 탭 이동은 flushSync로 URL과 화면을 함께 바꾼다(#96).
import { RouterProvider } from "react-router/dom";
import { Toaster } from "sonner";

import { LoadingState } from "@/components/common/states";
import { AppShell } from "@/components/layout/AppShell";
import { TooltipProvider } from "@/components/ui/overlay";
import { DashboardPage } from "@/features/dashboard/DashboardPage";
import { AuthGate } from "@/features/auth/AuthGate";
import { useLiveConnection } from "@/lib/live";
import { isMissing, nextOrg, shouldRetry } from "@/lib/missingOrg";
import { CURRENT_ORG_KEY, CurrentOrgContext, useOrganization, useOrganizations } from "@/lib/queries";

// Phaser(약 1.2MB)는 사무실 화면에 들어갈 때만 받는다.
const OfficePage = lazy(() => import("@/features/office/OfficePage"));
const UsagePage = lazy(() => import("@/features/usage/UsagePage").then((m) => ({ default: m.UsagePage })));
const ProjectsPage = lazy(() => import("@/features/projects/ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const OrganizationPage = lazy(() => import("@/features/organization/OrganizationPage").then((m) => ({ default: m.OrganizationPage })));
const CommandCenter = lazy(() => import("@/features/command/CommandCenter").then((m) => ({ default: m.CommandCenter })));
const CapabilitiesPage = lazy(() => import("@/features/capabilities/CapabilitiesPage").then((m) => ({ default: m.CapabilitiesPage })));
const BuilderWorkspace = lazy(() => import("@/features/builder/BuilderWorkspace").then((m) => ({ default: m.BuilderWorkspace })));
const BuilderHome = lazy(() => import("@/features/builder/BuilderHome").then((m) => ({ default: m.BuilderHome })));
const AgentDetailPage = lazy(() => import("@/features/agents/AgentDetailPage").then((m) => ({ default: m.AgentDetailPage })));

function page(node: ReactNode, label?: string) {
  return <Suspense fallback={<LoadingState label={label} className="p-6" />}>{node}</Suspense>;
}

const queryClient = new QueryClient({
  // 4xx(없음 등)는 다시 시도해도 같으므로 재시도하지 않는다(지운 조직을 거듭 조회하지 않게).
  defaultOptions: { queries: { staleTime: 5_000, retry: (count, error) => shouldRetry(count, error), refetchOnWindowFocus: false } },
});

const router = createBrowserRouter([
  {
    element: <Root />,
    children: [
      {
        element: <AppShell />,
        children: [
          { index: true, element: <DashboardPage /> },
          { path: "command", element: page(<CommandCenter />) },
          { path: "command/:conversationId", element: page(<CommandCenter />) },
          { path: "organization", element: page(<OrganizationPage />) },
          { path: "agents/:agentId", element: page(<AgentDetailPage />) },
          { path: "office", element: page(<OfficePage />, "사무실을 불러오는 중…") },
          { path: "projects", element: page(<ProjectsPage />) },
          { path: "usage", element: page(<UsagePage />) },
          { path: "capabilities", element: page(<CapabilitiesPage />) },
          { path: "builder", element: page(<BuilderHome />) },
          { path: "builder/:designId", element: page(<BuilderWorkspace />) },
        ],
      },
    ],
  },
]);

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <Toaster theme="dark" position="bottom-right" toastOptions={{ className: "!bg-surface-2 !border-border-strong !text-fg" }} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function Root() {
  return (
    <AuthGate>
      <Authenticated />
    </AuthGate>
  );
}

function Authenticated() {
  useLiveConnection();
  return (
    <CurrentOrgProvider>
      <Outlet />
    </CurrentOrgProvider>
  );
}

/** 현재 조직: localStorage에 기억하고, 없거나 지워졌으면 첫 조직을 고른다. */
function CurrentOrgProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const orgs = useOrganizations();
  const [orgId, setOrgIdState] = useState<string | null>(() => localStorage.getItem(CURRENT_ORG_KEY));
  const setOrgId = (id: string | null) => {
    setOrgIdState(id);
    if (id) localStorage.setItem(CURRENT_ORG_KEY, id);
    else localStorage.removeItem(CURRENT_ORG_KEY);
  };
  useEffect(() => {
    if (!orgs.data) return;
    if (!orgId || !orgs.data.some((o) => o.id === orgId)) {
      // 기억한 조직이 지워졌으면 저장값도 바꾼다(다음에 열 때 지운 조직을 다시 조회하지 않게).
      setOrgId(orgs.data[0]?.id ?? null);
    }
  }, [orgs.data, orgId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 다른 창·API로 현재 조직이 지워져 조회가 404면: 그 조직의 캐시를 버리고 목록을 다시 받아 남은 조직으로 옮긴다.
  const current = useOrganization(orgId);
  useEffect(() => {
    if (!orgId || !isMissing(current.error)) return;
    queryClient.removeQueries({ queryKey: ["organization", orgId] });
    void queryClient.invalidateQueries({ queryKey: ["organizations"] });
    setOrgId(nextOrg((orgs.data ?? []).map((o) => o.id), orgId));
  }, [current.error, orgId]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = useMemo(
    () => ({ orgId, setOrgId }),
    [orgId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return <CurrentOrgContext.Provider value={value}>{children}</CurrentOrgContext.Provider>;
}
