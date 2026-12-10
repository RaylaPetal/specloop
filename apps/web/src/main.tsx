import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import "./styles.css";
import { initTheme } from "./theme";
import { Shell } from "./components/Shell";
import { Agents, agentsSearch } from "./pages/Agents";
import { Board, boardSearch } from "./pages/Board";
import { ChangePage, changeSearch } from "./pages/ChangePage";
import { Inbox, inboxSearch } from "./pages/Inbox";
import { Insights, insightsSearch } from "./pages/Insights";
import { Projects } from "./pages/Projects";
import { RepoChangePage } from "./pages/RepoChange";
import { Settings } from "./pages/Settings";
import { Specs, specsSearch } from "./pages/Specs";

initTheme();

const rootRoute = createRootRoute({ component: Shell });
const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/inbox", component: Inbox, validateSearch: inboxSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: Board, validateSearch: boardSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/insights", component: Insights, validateSearch: insightsSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/specs", component: Specs, validateSearch: specsSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/agents", component: Agents, validateSearch: agentsSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/projects", component: Projects }),
  createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: Settings }),
];
const changeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/changes/$id",
  validateSearch: changeSearch,
  component: function ChangeRoute() {
    const { id } = changeRoute.useParams();
    const { tab } = changeRoute.useSearch();
    return <ChangePage key={id} id={id} initialTab={tab} />;
  },
});
const repoChangeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$id/changes/$slug",
  component: function RepoChangeRoute() {
    const { id, slug } = repoChangeRoute.useParams();
    return <RepoChangePage key={`${id}/${slug}`} projectId={id} slug={slug} />;
  },
});
const router = createRouter({ routeTree: rootRoute.addChildren([...routes, changeRoute, repoChangeRoute]) });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const qc = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1 } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
