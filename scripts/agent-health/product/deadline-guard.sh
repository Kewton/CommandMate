#!/bin/bash
#
# CommandMate - the deadline guard of the product-path check (Issue #3312).
# Runs after the supervisor's deadline (launchd at 07:52, as the dedicated
# user; set up in a later step), whether the supervisor is alive or not.
#
#   CM_PRODUCT_RUN_DIR=<base> bash scripts/agent-health/product/deadline-guard.sh
#
# For every ledger of the day (CM_PRODUCT_DATE, default today) that is not
# closed:
#
#   1. a supervisor still alive after CM_PRODUCT_FINAL_AT (07:50) is stopped —
#      the pid and start time in the ledger must both match; before the
#      deadline the guard leaves a live supervisor alone and exits 75. A running
#      pid that can be shown to be neither the supervisor nor another process is
#      held: not stopped, nothing reclaimed or published, said in the log (exit
#      1, before the deadline too), and the next ledger is looked at. Held are an
#      empty start time, one of an older version (no UTC mark) that differs, and
#      one that cannot be read now (Issue #4571)
#   2. its resources are reclaimed with the same per-resource identity checks
#      as the supervisor (lib.sh); what does not match is left `unknown`
#   3. the result is finalized with `reclaim.by = deadline-guard` and published,
#      so the day's result says the guard, not the supervisor, finished it
#
# A day whose ledgers are all closed is left as it is (exit 0, nothing written).
#
# Exit: 0 nothing to do or everything reclaimed and published, 1 something
# held, left unknown or not published, 2 bad settings, 75 the supervisor is
# alive and still within its deadline (1 when a ledger before it was held).
#
# bash 3.2 compatible (macOS /bin/bash).

set -u

PRODUCT_LOG_NAME=deadline-guard
# shellcheck source=scripts/agent-health/product/lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

if [ -z "${CM_PRODUCT_RUN_DIR:-}" ] || [ ! -d "$CM_PRODUCT_RUN_DIR" ]; then
    product_log "CM_PRODUCT_RUN_DIR is required and must exist"
    exit 2
fi
PRODUCT_BASE="$(cd -P "$CM_PRODUCT_RUN_DIR" && pwd)" || exit 2
FINAL_AT=$(product_deadline "${CM_PRODUCT_FINAL_AT:-07:50}") || exit 2
DATE="${CM_PRODUCT_DATE:-$(date +%Y-%m-%d)}"
export CM_UAT_SOCK_BASE="${CM_UAT_SOCK_BASE:-$PRODUCT_BASE/sock}"

# hold_log <run id> <pid> <reason> <recorded start time> — why a run is held, and what a person can look at.
hold_log() {
    local why
    case "$3" in
        empty-record) why="the ledger has no start time for its supervisor" ;;
        unreadable) why="the start time could not be read" ;;
        *) why="the start time in the ledger ($4) is an older version's, without a time zone, and is not this pid's here" ;;
    esac
    product_log "run $1: held ($3): $why; pid $2 is running and may be its supervisor: nothing stopped, reclaimed or published. Look at it: ps -o pid,lstart,command -p $2 — if it is supervisor.sh past its deadline, stop it and run this guard again; if it is another process, the next supervisor reclaims what the run left"
}

rc=0
handled=0
held=0
for file in "$PRODUCT_BASE"/ledger/*.json; do
    [ -f "$file" ] || continue
    [ "$(ledger get "$file" date)" = "$DATE" ] || continue
    case "$(ledger get "$file" status)" in
        closed | reclaimed) continue ;;
    esac
    run_id=$(ledger get "$file" runId)
    sup_pid=$(ledger get "$file" supervisorPid)
    sup_lstart=$(ledger get "$file" supervisorLstart)

    # What the pid is, from one read of its start time. Reclaimed below only when the supervisor is gone, is shown
    # to be another process (a UTC record that differs), or was stopped here.
    sup_is=gone
    if [ -n "$sup_pid" ] && proc_running "$sup_pid"; then
        sup_now=""
        [ -z "$sup_lstart" ] || sup_now=$(proc_lstart_like "$sup_lstart" "$sup_pid")
        if [ -z "$sup_lstart" ]; then
            sup_is=empty-record
        elif [ -z "$sup_now" ]; then
            # The read fails too when the supervisor has just ended: look once more.
            sup_is=unreadable
            proc_running "$sup_pid" || sup_is=gone
        elif proc_matches "$sup_pid" "$sup_lstart" "$sup_now"; then
            sup_is=supervisor
        elif proc_lstart_marked "$sup_lstart"; then
            sup_is=other
        else
            sup_is=legacy-record
        fi
    fi

    case "$sup_is" in
        gone) ;;
        other) product_log "run $run_id: its supervisor is gone: pid $sup_pid is another process now, left alone" ;;
        supervisor)
            if [ "$(product_now)" -lt "$FINAL_AT" ]; then
                product_log "run $run_id: its supervisor (pid $sup_pid) is alive and within its deadline: left alone"
                [ $held -eq 0 ] || exit 1
                exit 75
            fi
            product_log "run $run_id: its supervisor (pid $sup_pid) is alive past the deadline: stopping it"
            if ! stop_and_wait "$sup_pid"; then
                product_log "run $run_id: the supervisor would not exit"
                rc=1
                continue
            fi
            ;;
        *)
            hold_log "$run_id" "$sup_pid" "$sup_is" "$sup_lstart"
            held=1
            handled=1
            rc=1
            continue # held
            ;;
    esac

    handled=1
    product_log "run $run_id: reclaiming"
    reclaim_ledger "$file" || rc=1
    state="$PRODUCT_BASE/runs/$run_id/run.state"
    [ -f "$state" ] && product_state_set "$state" finished_at "$(product_now)"
    if product_finalize "$run_id" deadline-guard; then
        [ -z "$(ledger_unknown_ids "$file")" ] && ledger set "$file" status closed
    else
        product_log "run $run_id: the result could not be published"
        rc=1
    fi
done

# A lock its supervisor left when it died (or was stopped above): recovered as
# the head of the queue of the machine-wide lock, never taken (lib.sh). The
# result does not change the exit code; a lock it keeps for a person to look at
# is said on stderr.
# shellcheck disable=SC2119 # takes no argument
product_lock_recover_only
case "$PRODUCT_LOCK_RESULT" in
    removed) product_log "took over a stale supervisor.lock" ;;
esac
[ -z "$PRODUCT_LOCK_ERROR" ] || product_log "$PRODUCT_LOCK_ERROR"

[ $handled -eq 0 ] && product_log "nothing to reclaim for $DATE"
exit $rc
