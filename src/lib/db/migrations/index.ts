/** Aggregates all migration definitions into a single ordered array. */

import type { Migration } from './runner';
import { v01_v05_migrations } from './v01-v05-initial-schema';
import { v06_v10_migrations } from './v06-v10-schema-updates';
import { v11_v15_migrations } from './v11-v15-feature-additions';
import { v16_v20_migrations } from './v16-v20-refactoring';
import { v21_v23_migrations } from './v21-v23';
import { v24_migrations } from './v24-daily-summaries';
import { v25_migrations } from './v25-report-templates';
import { v26_migrations } from './v26-repository-display-name';
import { v27_migrations } from './v27-app-settings';
import { v28_migrations } from './v28-assistant-conversations';
import { v29_migrations } from './v29-assistant-non-interactive';
import { v30_migrations } from './v30-assistant-context-snapshot';
import { v31_migrations } from './v31-repository-visible';
import { v32_migrations } from './v32-add-messages-role-composite-index';
import { v33_migrations } from './v33-agent-instances';
import { v34_migrations } from './v34-repository-todos';
import { v35_migrations } from './v35-timer-instance-id';
import { v36_migrations } from './v36-worktree-branch';
import { v37_migrations } from './v37-worktree-todos';
import { v38_migrations } from './v38-worktree-todo-status';
import { v39_migrations } from './v39-worktree-todo-detail';
import { v40_migrations } from './v40-timer-error';
import { v41_migrations } from './v41-push-subscriptions';
import { v42_migrations } from './v42-push-subscription-locale';
import { v43_migrations } from './v43-remove-cm-root-dir-ghost-repository';
import { v44_migrations } from './v44-skill-operations';
import { v45_migrations } from './v45-skill-installations';
import { v46_migrations } from './v46-skill-installations-cascade';
import { v47_migrations } from './v47-skill-installations-roots';
import { v48_migrations } from './v48-skill-operations-audit-index';
import { v49_migrations } from './v49-verification-runs';
import { v50_migrations } from './v50-tasks';
import { v51_migrations } from './v51-task-events';
import { v52_migrations } from './v52-orphaned-worktree-children';
import { v53_migrations } from './v53-worktree-aliases';
import { v54_migrations } from './v54-worktree-id-path-derived';
import { v55_migrations } from './v55-compact-churned-worktree-ids';
import { v56_migrations } from './v56-gate-result-source';
import { v57_migrations } from './v57-push-subscription-defaults-notice';
import { v58_migrations } from './v58-agent-session-costs';
import { v59_migrations } from './v59-opencode-instance-settings';
import { v60_migrations } from './v60-session-relays';
import { v61_migrations } from './v61-session-notes';
import { v62_migrations } from './v62-session-relays-bind';
import { v63_migrations } from './v63-session-relays-delivery-attempt';
import { v64_migrations } from './v64-agent-roles';
import { v65_migrations } from './v65-agent-instance-creation-keys';
import { v66_migrations } from './v66-mem-store';
import { v67_migrations } from './v67-mem-close-records';
// Issue #4274: v68 — #4222 adds v67 in parallel (PM decision, 2026-11-08).
import { v68_migrations } from './v68-session-brief-boundaries';
// Issue #4225: the promote path of mem (previews, operations, attempts).
import { v69_migrations } from './v69-mem-promote';
import { v70_migrations } from './v70-suggestion-shown';
// Issue #4227 (G-PR2): the hand-off of a session that ends (requests, proposals).
import { v71_migrations } from './v71-mem-handoff';
// Issue #4344: the ask correlation ledger (askId → native input → completed turn).
import { v72_migrations } from './v72-ask-correlations';
// Issue #4490: a deleted worktree's history is archived, not deleted.
import { v73_migrations } from './v73-worktree-history';
// Issue #4538: the relay's requester tool, recorded when the relay is opened.
import { v74_migrations } from './v74-relay-requester-tool';
// Issue #4962: the send operation keys kept on the chat_messages row.
import { v75_migrations } from './v75-message-operation-keys';

/**
 * Complete ordered list of all migrations.
 * Used internally by the barrel file (db-migrations.ts); NOT exported from the barrel (DR2-004).
 */
export const migrations: Migration[] = [
  ...v01_v05_migrations,
  ...v06_v10_migrations,
  ...v11_v15_migrations,
  ...v16_v20_migrations,
  ...v21_v23_migrations,
  ...v24_migrations,
  ...v25_migrations,
  ...v26_migrations,
  ...v27_migrations,
  ...v28_migrations,
  ...v29_migrations,
  ...v30_migrations,
  ...v31_migrations,
  ...v32_migrations,
  ...v33_migrations,
  ...v34_migrations,
  ...v35_migrations,
  ...v36_migrations,
  ...v37_migrations,
  ...v38_migrations,
  ...v39_migrations,
  ...v40_migrations,
  ...v41_migrations,
  ...v42_migrations,
  ...v43_migrations,
  ...v44_migrations,
  ...v45_migrations,
  ...v46_migrations,
  ...v47_migrations,
  ...v48_migrations,
  ...v49_migrations,
  ...v50_migrations,
  ...v51_migrations,
  ...v52_migrations,
  ...v53_migrations,
  ...v54_migrations,
  ...v55_migrations,
  ...v56_migrations,
  ...v57_migrations,
  ...v58_migrations,
  ...v59_migrations,
  ...v60_migrations,
  ...v61_migrations,
  ...v62_migrations,
  ...v63_migrations,
  ...v64_migrations,
  ...v65_migrations,
  ...v66_migrations,
  ...v67_migrations,
  ...v68_migrations,
  ...v69_migrations,
  ...v70_migrations,
  ...v71_migrations,
  ...v72_migrations,
  ...v73_migrations,
  ...v74_migrations,
  ...v75_migrations,
];
