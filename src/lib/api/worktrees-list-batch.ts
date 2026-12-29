/**
 * Requests for the worktree list that share a read (Issue #5022).
 *
 * One read costs the whole list, whoever asks, so requests with the same key share
 * one. They share only a read that has not begun: a read already under way may
 * have passed over what the caller has just written.
 */

/** How long a read waits for others to join it: a burst of requests is a few milliseconds wide. */
const GATHER_MS = 20;

/** The longest a request waits for the read under way before one begins beside it. */
const LONGEST_WAIT_MS = 15_000;

/** A read that has not begun, and the requests waiting for it (they all hold `answer`). */
interface PendingRead<T> {
  read: () => Promise<T>;
  answer: Promise<T>;
  resolve: (answer: T) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The reads of one key. */
interface Lane<T> {
  /** The last read begun, until it ends. An overtaken one is no longer here. */
  running: PendingRead<T> | null;
  next: PendingRead<T> | null;
}

export interface WorktreesListBatch<T> {
  /** The answer of a read of `key` that begins after this call. */
  request: (key: string, read: () => Promise<T>) => Promise<T>;
  /** How many keys are held; none once every read has ended. */
  size: () => number;
}

/**
 * A read that never ends does not stop the ones after it, and their number is not
 * capped: while requests keep coming, one more read can be under way every 15
 * seconds. A cap would have to make a request wait longer or hand it an old read.
 */
export function createWorktreesListBatch<T>(): WorktreesListBatch<T> {
  const lanes = new Map<string, Lane<T>>();

  /** Synchronous up to the call of `read`: no request can join a read that has begun. */
  function beginNext(key: string, lane: Lane<T>): void {
    const begun = lane.next;
    if (begun === null) return;
    clearTimeout(begun.timer);
    lane.next = null;
    lane.running = begun;

    const end = (): void => {
      // Overtaken: what the lane holds now belongs to a later read.
      if (lane.running !== begun) return;
      lane.running = null;
      if (lane.next === null) lanes.delete(key);
      else beginNext(key, lane);
    };

    // Async so that a synchronous throw rejects too; nothing is awaited before the read.
    const reading = (async () => begun.read())();
    reading.then(
      (answer) => {
        begun.resolve(answer);
        end();
      },
      (error: unknown) => {
        begun.reject(error);
        end();
      }
    );
  }

  return {
    request: (key, read) => {
      let lane = lanes.get(key);
      if (lane === undefined) {
        lane = { running: null, next: null };
        lanes.set(key, lane);
      }
      if (lane.next === null) {
        const owner = lane;
        let resolve!: (answer: T) => void;
        let reject!: (error: unknown) => void;
        const answer = new Promise<T>((onAnswer, onError) => {
          resolve = onAnswer;
          reject = onError;
        });
        const timer = setTimeout(
          () => beginNext(key, owner),
          lane.running === null ? GATHER_MS : LONGEST_WAIT_MS
        );
        lane.next = { read, answer, resolve, reject, timer };
      }
      return lane.next.answer;
    },
    size: () => lanes.size,
  };
}
