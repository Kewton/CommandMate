/**
 * Issue #4962 R2a: expected observations for every claim state x row state pair.
 *
 * Expectations are written literally from the replay and row-lookup invariants,
 * without importing product constants or helpers from src/.
 * Missing fields default to null; sent defaults to 0 and arrays default to [].
 * The throws row state means the row lookup function itself throws.
 */

export type ClaimState =
  | 'first'
  | 'untracked'
  | 'replay-201'
  | 'replay-unknown'
  | 'replay-bare-500'
  | 'wait-201'
  | 'wait-unknown'
  | 'wait-not-sent'
  | 'wait-timeout'
  | 'conflict';

export const CLAIM_STATES: readonly ClaimState[] = [
  'first',
  'untracked',
  'replay-201',
  'replay-unknown',
  'replay-bare-500',
  'wait-201',
  'wait-unknown',
  'wait-not-sent',
  'wait-timeout',
  'conflict',
];

export type RowState =
  | 'none'
  | 'same'
  | 'archived'
  | 'normalized'
  | 'after-brief'
  | 'other-body'
  | 'other-instance'
  | 'other-tool'
  | 'throws';

/** The `throws` row state means the row lookup function itself throws. */
export const ROW_STATES: readonly RowState[] = [
  'none',
  'same',
  'archived',
  'normalized',
  'after-brief',
  'other-body',
  'other-instance',
  'other-tool',
  'throws',
];

export const REQUEST_KEY = 'op4962-request-key-0001';
export const ROW_ID = 'm-row';
export const FIRST_ID = 'm-first';
export const SENT_ID = 'm-sent';

export interface RowWarning {
  event: string;
  operationKey: string | null;
  messageId: string | null;
}

export interface Observation {
  status: number;
  code: string | null;
  sendOutcome: string | null;
  replayed: boolean | null;
  id: string | null;
  /** How many times the send service was entered. */
  sent: number;
  /** The statuses the key was finished with (only a `first` has a key to finish). */
  finished: number[];
  /** The `send-operation-row-*` warnings. */
  warnings: RowWarning[];
}

type RowKind = 'none' | 'same' | 'different' | 'throws';

interface ObservationSeed {
  status: number;
  code?: string | null;
  sendOutcome?: string | null;
  replayed?: boolean | null;
  id?: string | null;
  sent?: number;
  finished?: number[];
  warnings?: RowWarning[];
}

function assertNever(value: never): never {
  throw new Error(`Unexpected state: ${String(value)}`);
}

function makeObservation(seed: ObservationSeed): Observation {
  return {
    status: seed.status,
    code: seed.code ?? null,
    sendOutcome: seed.sendOutcome ?? null,
    replayed: seed.replayed ?? null,
    id: seed.id ?? null,
    sent: seed.sent ?? 0,
    finished: seed.finished ?? [],
    warnings: seed.warnings ?? [],
  };
}

function classifyRow(rowState: RowState): RowKind {
  switch (rowState) {
    case 'none':
      return 'none';
    case 'same':
    case 'archived':
    case 'normalized':
    case 'after-brief':
      return 'same';
    case 'other-body':
    case 'other-instance':
    case 'other-tool':
      return 'different';
    case 'throws':
      return 'throws';
    default:
      return assertNever(rowState);
  }
}

function firstOrUntracked(claim: 'first' | 'untracked', rowKind: RowKind): Observation {
  let observation: Observation;

  switch (rowKind) {
    case 'none':
      observation = makeObservation({ status: 201, id: SENT_ID, sent: 1 });
      break;
    case 'same':
      observation = makeObservation({ status: 200, replayed: true, id: ROW_ID });
      break;
    case 'different':
      observation = makeObservation({
        status: 409,
        code: 'SEND_OPERATION_KEY_CONFLICT',
        sendOutcome: 'not_sent',
      });
      break;
    case 'throws':
      observation = makeObservation({ status: 500, sendOutcome: 'not_sent' });
      break;
    default:
      return assertNever(rowKind);
  }

  if (claim === 'first') {
    observation.finished = [observation.status];
  }

  return observation;
}

function unknownReplay(rowKind: RowKind, sendOutcome: 'unknown' | null): Observation {
  switch (rowKind) {
    case 'same':
      return makeObservation({ status: 200, replayed: true, id: ROW_ID });
    case 'none':
      return makeObservation({ status: 500, sendOutcome, replayed: true });
    case 'different':
      return makeObservation({
        status: 500,
        sendOutcome,
        replayed: true,
        warnings: [
          {
            event: 'send-operation-row-mismatch',
            operationKey: REQUEST_KEY,
            messageId: ROW_ID,
          },
        ],
      });
    case 'throws':
      return makeObservation({
        status: 500,
        sendOutcome,
        replayed: true,
        warnings: [
          {
            event: 'send-operation-row-read-failed',
            operationKey: REQUEST_KEY,
            messageId: null,
          },
        ],
      });
    default:
      return assertNever(rowKind);
  }
}

export function expectedObservation(row: Record<string, unknown>): Observation {
  const claim = row.claim as ClaimState;
  const rowKind = classifyRow(row.row as RowState);

  switch (claim) {
    case 'first':
    case 'untracked':
      return firstOrUntracked(claim, rowKind);
    case 'replay-201':
    case 'wait-201':
      return makeObservation({ status: 200, replayed: true, id: FIRST_ID });
    case 'replay-unknown':
    case 'wait-unknown':
      return unknownReplay(rowKind, 'unknown');
    case 'replay-bare-500':
      return unknownReplay(rowKind, null);
    case 'wait-not-sent':
      return makeObservation({
        status: 409,
        code: 'PROMPT_WAITING',
        sendOutcome: 'not_sent',
        replayed: true,
      });
    case 'wait-timeout':
      return makeObservation({
        status: 409,
        code: 'SEND_OPERATION_IN_PROGRESS',
        sendOutcome: 'unknown',
      });
    case 'conflict':
      return makeObservation({
        status: 409,
        code: 'SEND_OPERATION_KEY_CONFLICT',
        sendOutcome: 'not_sent',
      });
    default:
      return assertNever(claim);
  }
}
