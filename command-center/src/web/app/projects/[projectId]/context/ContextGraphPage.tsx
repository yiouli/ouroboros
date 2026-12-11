import type { FC } from "react";
import { Loading, ReadError } from "./PageState";
import { useContextGraph } from "./queries";

/** The main pane of the Context tab: Neo4j Browser on the project's context graph, in a frame. */
export const ContextGraphPage: FC<{ projectId: string }> = ({ projectId }) => {
  const { data, error, isPending } = useContextGraph(projectId);
  if (isPending) return <Loading />;
  if (error !== null) return <ReadError error={error} />;
  return (
    <iframe
      src={data.url}
      title="Neo4j Browser"
      className="h-full w-full border-0"
      data-testid="context-graph-frame"
    />
  );
};
