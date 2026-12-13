/**
 * The entrances and the fixtures of Issue #4354 PR1c's K1 tables (S19-1, H1・H2). The three files K1
 * owns (destination-rule-4354, update-fields-4354, suggest-grant-4354) import the entrances of mem and
 * of a hand-off from here only — never from the product (`mem-write-boundary-4354.test.ts` holds that):
 *
 *   - an **entrance** (`…In`) calls `inWindow` first: called outside the row's window it throws;
 *   - a **fixture** (`fx`: an item's add, a `now`, a close — the only steps a fixture takes through the
 *     service) calls `outsideWindow` first: called inside the window it throws.
 *
 * A read-only entrance (`countOpenItems`, `presentMemItem`, `readMemSource`, `memList`'s read side) is an
 * entrance like the others: a row reads through it inside its window, and the window holds that it wrote
 * nothing. `forExcludedTable` names the raw reads the tables on the exclusion list use (destination-rule's
 * Suggest: `countOpenItems`), each by the one table that may use it.
 */
import { closeMemItemByCondition, countOpenItems } from '@/lib/db/mem-db';
import { memAddItem, memCheck, memCloseItem, memList, memPurge, memUpdateItem, memWriteFromScreen, memWriteNow } from '@/lib/mem/service';
import { presentMemItem } from '@/lib/mem/present';
import { readMemSource } from '@/lib/brief/sources';
import { POST as postItem } from '@/app/api/worktrees/[id]/mem/items/route';
import { PATCH as patchItem } from '@/app/api/worktrees/[id]/mem/items/[itemId]/route';
import { createMemCommand } from '@/cli/commands/mem';
import { handoffCreate, handoffRead } from '@/lib/handoff/request';
import { handoffDone, handoffPropose } from '@/lib/handoff/proposals';
import { handoffDecide } from '@/lib/handoff/decide';
import { inWindow, outsideWindow } from './db-diff-4354';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => any;

const entrance = <F extends Fn>(name: string, fn: F): F => ((...args: Parameters<F>) => (inWindow(name), fn(...args))) as F;
const fixture = <F extends Fn>(name: string, fn: F): F => ((...args: Parameters<F>) => (outsideWindow(name), fn(...args))) as F;

export const memAddItemIn = entrance('memAddItem', memAddItem);
export const memWriteNowIn = entrance('memWriteNow', memWriteNow);
export const memUpdateItemIn = entrance('memUpdateItem', memUpdateItem);
export const memCloseItemIn = entrance('memCloseItem', memCloseItem);
export const memCheckIn = entrance('memCheck', memCheck);
export const memListIn = entrance('memList', memList);
export const memPurgeIn = entrance('memPurge', memPurge);
export const memWriteFromScreenIn = entrance('memWriteFromScreen', memWriteFromScreen);
export const readMemSourceIn = entrance('readMemSource', readMemSource);
export const closeMemItemByConditionIn = entrance('closeMemItemByCondition', closeMemItemByCondition);
export const countOpenItemsIn = entrance('countOpenItems', countOpenItems);
export const presentMemItemIn = entrance('presentMemItem', presentMemItem);
export const postItemIn = entrance('POST …/mem/items', postItem);
export const patchItemIn = entrance('PATCH …/mem/items/:itemId', patchItem);
export const memCommandIn = entrance('createMemCommand', createMemCommand);
export const handoffCreateIn = entrance('handoffCreate', handoffCreate);
export const handoffProposeIn = entrance('handoffPropose', handoffPropose);
export const handoffDoneIn = entrance('handoffDone', handoffDone);
export const handoffReadIn = entrance('handoffRead', handoffRead);
export const handoffDecideIn = entrance('handoffDecide', handoffDecide);

/** The fixtures: the state before the window, through the service (an add, a `now`, a close). */
export const fx = {
  add: fixture('memAddItem', memAddItem),
  writeNow: fixture('memWriteNow', memWriteNow),
  closeItem: fixture('memCloseItem', memCloseItem),
};

/** The raw reads of the tables on the exclusion list, each named by its one table. */
export const forExcludedTable = {
  /** destination-rule's Suggest (excluded: `judgeSuggestions` is pure; the count's own rows are held by Expire・Epoch). */
  suggestCount: countOpenItems,
};
