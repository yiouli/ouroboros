import { useQuery } from "@tanstack/react-query";
import { honoClient } from "@/web/lib/api/client";

/** The project pages read every 30 seconds while open, and again when the tab regains focus. */
/**
 * These routes answer `{ error }` with 404 or 502, and the page shows that message, so they skip the app
 * client's fetch, which throws a bare "HttpError" on any status that isn't ok before the body is read.
 */
const keepBody = { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) };
const fresh = { refetchInterval: 30_000, refetchOnWindowFocus: true } as const;

/** Where the Context tab opens Neo4j Browser on the project's context graph. */
export const useContextGraph = (projectId: string) =>
  useQuery({
    queryKey: ["projects", projectId, "context"],
    queryFn: async () => {
      const response = await honoClient.api.projects[":projectId"].context.$get(
        {
          param: { projectId },
        },
        keepBody,
      );
      const body = await response.json();
      if ("error" in body) throw new Error(body.error);
      return body.data;
    },
  });

export const useWorkRecords = (projectId: string) =>
  useQuery({
    queryKey: ["projects", projectId, "work"],
    queryFn: async () => {
      const response = await honoClient.api.projects[":projectId"].work.$get(
        {
          param: { projectId },
        },
        keepBody,
      );
      const body = await response.json();
      if ("error" in body) throw new Error(body.error);
      return body.data.records;
    },
    ...fresh,
  });
