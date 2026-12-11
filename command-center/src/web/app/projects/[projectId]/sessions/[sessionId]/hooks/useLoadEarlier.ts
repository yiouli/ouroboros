import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { shiftVirtualMessageCount } from "@/lib/virtual-messages/virtualMessageStore";
import { fetchSessionPart, sessionDetailQuery } from "@/web/lib/api/queries";
import type { SessionQueryData } from "./useSessionQuery";

/**
 * Loads the window before the oldest entry the page holds and puts it in front (GH-291). The
 * page never loads older entries on its own; the person asks for them.
 */
export const useLoadEarlier = (projectId: string, sessionId: string) => {
  const queryClient = useQueryClient();
  const [isLoading, setIsLoading] = useState(false);

  const loadEarlier = useCallback(async () => {
    const queryKey = sessionDetailQuery(projectId, sessionId).queryKey;
    // An update in flight was read from the entries before this prepend and would drop it.
    await queryClient.cancelQueries({ queryKey });
    const cursor = queryClient.getQueryData<SessionQueryData>(queryKey)?.window?.olderCursor;
    if (cursor === undefined || cursor === null) return 0;
    setIsLoading(true);
    try {
      const part = await fetchSessionPart(projectId, sessionId, { before: cursor });
      const older = part.session?.conversations ?? [];
      let added = 0;
      queryClient.setQueryData<SessionQueryData>(queryKey, (current) => {
        if (current === undefined || current.session === null) return current;
        if (current.window?.olderCursor !== cursor) return current;
        added = older.length;
        return {
          ...current,
          session: {
            ...current.session,
            conversations: [...older, ...current.session.conversations],
          },
          serverConversations: [...older, ...(current.serverConversations ?? [])],
          window: { ...current.window, olderCursor: part.window?.olderCursor ?? null },
        };
      });
      // The message just sent is recognized by the entry count growing; older entries don't count.
      shiftVirtualMessageCount(sessionId, added);
      return added;
    } finally {
      setIsLoading(false);
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [projectId, queryClient, sessionId]);

  return { loadEarlier, isLoading };
};
