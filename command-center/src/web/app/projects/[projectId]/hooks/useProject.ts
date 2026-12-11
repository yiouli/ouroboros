import { useSuspenseQuery } from "@tanstack/react-query";
import { projectDetailQuery } from "@/web/lib/api/queries";

export const useProject = (projectId: string) =>
  useSuspenseQuery({ ...projectDetailQuery(projectId), refetchOnReconnect: true });
