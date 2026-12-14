/**
 * Issue #4481 / #4833: the rows of the AutoYesToggle instance-owner tables with the
 * answer and the reread that the name of this file states. The 12 files of this form
 * have the same body; `AutoYesToggle-instance-owner-4481.test.tsx` checks that.
 *
 * @vitest-environment jsdom
 */
import { installSpies, registerSlice } from './AutoYesToggle-instance-owner-4481.shared';

installSpies();
registerSlice();
