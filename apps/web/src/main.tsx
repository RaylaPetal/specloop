import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import "./styles.css";
import { initTheme } from "./theme";
import { Shell } from "./components/Shell";
import { Board, boardSearch } from "./pages/Board";
import { ChangePage } from "./pages/ChangePage";
import { Projects } from "./pages/Projects";
import { Settings } from "./pages/Settings";

initTheme();

const rootRoute = createRootRoute({ component: Shell });
const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: Board, validateSearch: boardSearch }),
  createRoute({ getParentRoute: () => rootRoute, path: "/projects", component: Projects }),
  createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: Settings }),
];
const changeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/changes/$id",
  component: function ChangeRoute() {
    const { id } = changeRoute.useParams();
    return <ChangePage key={id} id={id} />;
  },
});
const router = createRouter({ routeTree: rootRoute.addChildren([...routes, changeRoute]) });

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
