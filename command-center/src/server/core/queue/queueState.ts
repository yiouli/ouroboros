/**
 * The machine's shared-resource queue: the requests in the order they arrived. The first one holds the resource;
 * the rest wait their turn. A request's id is known only to its requester, so the view others read leaves it out.
 */
export type QueueRequest = {
  id: string;
  pid: number;
  label: string;
  repo: string;
  session: string | null;
  at: string;
};

export type Holder = Omit<QueueRequest, "id">;

export type QueueAnswer =
  | { id: string; state: "granted" }
  | { id: string; state: "waiting"; ahead: number; holder: Holder }
  | { id: string; state: "gone" };

export type QueueView = { holder: Holder | null; waiting: Holder[] };

const holderOf = ({ id: _id, ...rest }: QueueRequest): Holder => rest;

export const answerFor = (queue: readonly QueueRequest[], id: string): QueueAnswer => {
  const at = queue.findIndex((r) => r.id === id);
  const first = queue[0];
  if (at < 0 || first === undefined) return { id, state: "gone" };
  if (at === 0) return { id, state: "granted" };
  return { id, state: "waiting", ahead: at, holder: holderOf(first) };
};

export const withoutDead = (
  queue: readonly QueueRequest[],
  alive: (pid: number) => boolean,
): QueueRequest[] => queue.filter((r) => alive(r.pid));

/** Whether a /proc/<pid>/stat line is a zombie's: its state, the field after the command's closing paren, is Z. */
export const zombie = (stat: string): boolean =>
  stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");

export const viewOf = (queue: readonly QueueRequest[]): QueueView => {
  const [first, ...rest] = queue;
  return { holder: first === undefined ? null : holderOf(first), waiting: rest.map(holderOf) };
};
