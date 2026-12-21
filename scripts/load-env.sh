#!/bin/bash
#
# CommandMate - .env Loader
# Loads environment variables from .env file
#
# The custom server (node dist/server/server.js) does not support
# Next.js automatic .env loading. This script exports variables
# from .env so they are available to the server process.
#
# Variables already set in the environment are NOT overwritten.
#
# Usage (source from other scripts, which must themselves be bash):
#   SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
#   source "$SCRIPT_DIR/load-env.sh"
#

# ---------------------------------------------------------------------------
# Shell guard (Issue #2132) — refuse loudly instead of loading nothing quietly
# ---------------------------------------------------------------------------
# This file is bash-only twice over: it resolves its own directory from
# ${BASH_SOURCE[0]}, and it classifies comment lines with bash's [[ ... =~ ]].
# zsh — this repository's default interactive shell — has neither, and, worse,
# fails at neither: ${BASH_SOURCE[0]} expands to the empty string, `dirname ""`
# answers ".", the .env one directory above the project is simply not found, and
# the loop is never entered. The script exports nothing and returns 0.
#
# `#!/bin/bash` above does not protect against this. A shebang selects an
# interpreter for a file that is EXECUTED; `source` reads the file with the
# shell that is already running.
#
# The silence is what makes it expensive. During the Epic #2002 device UAT
# (2026-08-29) a server was started after sourcing this file from zsh, so
# CM_VAPID_PUBLIC_KEY / CM_VAPID_PRIVATE_KEY / CM_VAPID_SUBJECT / CM_DB_PATH /
# CM_ROOT_DIR / CM_PORT / CM_BIND were all absent. Web Push died on every
# device, two UAT rounds were spent on it, and the conclusion nearly reached was
# "the iOS notification replacement is broken".
#
# So the answer to a non-bash shell is a message, not a return code nobody
# checks. An operator who reads it loses ten seconds; one who reads nothing
# loses an afternoon.
if [ -z "${BASH_SOURCE+x}" ]; then
    echo "ERROR: scripts/load-env.sh must be sourced from bash." >&2
    echo "       Your shell does not define BASH_SOURCE (zsh, dash, ...), and this" >&2
    echo "       script needs it to find the project's .env. Sourced from such a" >&2
    echo "       shell it would export NOTHING and still report success, which is" >&2
    echo "       how Issue #2132 started a server with no CM_* variables at all." >&2
    echo "" >&2
    echo "       Use one of these instead:" >&2
    echo "         ./scripts/start.sh --daemon      # start in the background, no build" >&2
    echo "         ./scripts/restart-nobuild.sh     # stop + start in the background, no build" >&2
    echo "         bash -c 'source scripts/load-env.sh && exec <your command>'" >&2
    return 1 2>/dev/null || exit 1
fi

# Determine project directory as the logical path where the script was invoked
# (origin/develop's rule: .env is read from <project>/.env, even when scripts is
# a symlink). Only relative comparison values use the physical project location
# below (cd -P, same as Node's process.cwd()).
_LOAD_ENV_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_LOAD_ENV_PROJECT_DIR="$(dirname "$_LOAD_ENV_SCRIPT_DIR")"
_LOAD_ENV_PROJECT_PHYSICAL_DIR="$(cd -P "$_LOAD_ENV_PROJECT_DIR" 2>/dev/null && pwd -P)" || _LOAD_ENV_PROJECT_PHYSICAL_DIR="$_LOAD_ENV_PROJECT_DIR"

# Issue #4916: an inherited CM_DB_PATH / CM_ROOT_DIR that disagrees with .env
# used to win over .env (this loader never overwrites existing variables), so
# a stop/start from a shell carrying another server's environment could stop
# the other server and start against its database. Read the raw assignment
# values first, compare after the (unchanged) export loop, and refuse on a
# mismatch before the caller looks at a port or a PID file. CM_PORT alone is
# warned about and allowed so `CM_PORT=3011 ./scripts/...` still works.
_LOAD_ENV_SEEN_DB=0
_LOAD_ENV_DB_FILE_VALUE=""
_LOAD_ENV_SEEN_ROOT=0
_LOAD_ENV_ROOT_FILE_VALUE=""
_LOAD_ENV_SEEN_PORT=0
_LOAD_ENV_PORT_FILE_VALUE=""
_LOAD_ENV_ENV_PORT_PRESENT=0
if [ -n "${CM_PORT+x}" ]; then
    _LOAD_ENV_ENV_PORT_PRESENT=1
fi

# Prints the value a dotenv reader would see for a raw assignment value.
# Applied to both the .env text and the inherited value: a parent script exports
# the raw .env line (quotes and comments included), so both must normalize alike.
_load_env_parse_value() {
    local _raw=$1
    local _first _quote _rest _out _ch _prev_ws _i _len
    _raw="${_raw%$'\r'}"
    while :; do
        case "$_raw" in
            [[:space:]]*) _raw="${_raw#?}" ;;
            *) break ;;
        esac
    done
    if [ -n "$_raw" ]; then
        _first="${_raw:0:1}"
        if [ "$_first" = '"' ] || [ "$_first" = "'" ]; then
            _quote="$_first"
            _rest="${_raw:1}"
            _out=""
            while [ -n "$_rest" ]; do
                _ch="${_rest:0:1}"
                _rest="${_rest:1}"
                if [ "$_quote" = '"' ] && [ "$_ch" = "\\" ] && [ -n "$_rest" ]; then
                    _out="${_out}${_rest:0:1}"
                    _rest="${_rest:1}"
                    continue
                fi
                if [ "$_ch" = "$_quote" ]; then
                    break
                fi
                _out="${_out}${_ch}"
            done
            printf '%s\n' "$_out"
            return 0
        fi
    fi
    _out=""
    _prev_ws=0
    _i=0
    _len=${#_raw}
    while [ "$_i" -lt "$_len" ]; do
        _ch="${_raw:$_i:1}"
        if [ "$_ch" = '#' ] && [ "$_prev_ws" = 1 ]; then
            break
        fi
        if [ "$_ch" = ' ' ] || [ "$_ch" = $'\t' ]; then
            _prev_ws=1
        else
            _prev_ws=0
        fi
        _out="${_out}${_ch}"
        _i=$((_i + 1))
    done
    while [ -n "$_out" ]; do
        case "$_out" in
            *[[:space:]]) _out="${_out%?}" ;;
            *) break ;;
        esac
    done
    printf '%s\n' "$_out"
}

# Lexically collapses a path to an absolute one without following symlinks:
# the same order as Node's path.resolve (relative against the physical project
# dir, then ./ .. // and a trailing / by text only).
_load_env_collapse_path() {
    local _raw=$1
    local _p _rest _seg _out
    case "$_raw" in
        /*) _p="$_raw" ;;
        *) _p="$_LOAD_ENV_PROJECT_PHYSICAL_DIR/$_raw" ;;
    esac
    _out=""
    _rest="$_p"
    while [ -n "$_rest" ]; do
        _seg="${_rest%%/*}"
        if [ "$_seg" = "$_rest" ]; then
            _rest=""
        else
            _rest="${_rest#*/}"
        fi
        case "$_seg" in
            ''|'.') continue ;;
            '..')
                if [ -n "$_out" ]; then
                    if [ "${_out%/*}" = "$_out" ]; then
                        _out=""
                    else
                        _out="${_out%/*}"
                    fi
                fi
                ;;
            *)
                if [ -z "$_out" ]; then
                    _out="$_seg"
                else
                    _out="$_out/$_seg"
                fi
                ;;
        esac
    done
    if [ -z "$_out" ]; then
        printf '/\n'
    else
        printf '/%s\n' "$_out"
    fi
}

# Canonicalizes a path without realpath / readlink -f / associative arrays
# (bash 3.2): collapse ./ .. // trailing / lexically first (Node path.resolve),
# then resolve the deepest existing ancestor with `cd -P` so a symlinked parent
# matches its target, and attach the remaining segments.
_load_env_canon_path() {
    local _raw=$1
    local _p _prefix _tail _base _canon
    if [ -z "$_raw" ]; then
        printf '\n'
        return 0
    fi
    _p="$(_load_env_collapse_path "$_raw")"
    if [ "$_p" = "/" ]; then
        printf '/\n'
        return 0
    fi
    _prefix="$_p"
    _tail=""
    while [ "$_prefix" != "/" ] && [ ! -d "$_prefix" ]; do
        _base="${_prefix##*/}"
        _prefix="${_prefix%/*}"
        if [ -z "$_prefix" ]; then
            _prefix="/"
        fi
        if [ -n "$_tail" ]; then
            _tail="$_base/$_tail"
        else
            _tail="$_base"
        fi
    done
    if [ -d "$_prefix" ]; then
        _canon="$(cd -P "$_prefix" 2>/dev/null && pwd -P)" || _canon="$_prefix"
    else
        _canon="$_prefix"
    fi
    if [ -n "$_tail" ]; then
        if [ "$_canon" = "/" ]; then
            _canon="/$_tail"
        else
            _canon="$_canon/$_tail"
        fi
    fi
    printf '%s\n' "$_canon"
}

_load_env_same_path() {
    local _a=$1 _b=$2 _ca _cb
    if [ -z "$_a" ] || [ -z "$_b" ]; then
        if [ "$_a" = "$_b" ]; then
            return 0
        fi
        return 1
    fi
    _ca="$(_load_env_canon_path "$_a")"
    _cb="$(_load_env_canon_path "$_b")"
    if [ "$_ca" = "$_cb" ]; then
        return 0
    fi
    return 1
}

_load_env_cleanup() {
    unset _LOAD_ENV_SCRIPT_DIR _LOAD_ENV_PROJECT_DIR _LOAD_ENV_PROJECT_PHYSICAL_DIR \
        _LOAD_ENV_SEEN_DB _LOAD_ENV_DB_FILE_VALUE \
        _LOAD_ENV_SEEN_ROOT _LOAD_ENV_ROOT_FILE_VALUE \
        _LOAD_ENV_SEEN_PORT _LOAD_ENV_PORT_FILE_VALUE \
        _LOAD_ENV_ENV_VAL _LOAD_ENV_FILE_PARSED \
        _LOAD_ENV_MISMATCH_KEYS _LOAD_ENV_PORT_MISMATCH \
        _LOAD_ENV_ENV_PORT_PRESENT _LOAD_ENV_PORT_HINT_CONFLICT \
        _LOAD_ENV_ENV_PORT_RAW _LOAD_ENV_FILE_PORT_PARSED \
        _LOAD_ENV_FIX_ARGS _LOAD_ENV_COMMAND _LOAD_ENV_ARG \
        _LOAD_ENV_MISMATCH_KEY \
        line var_name
    unset -f _load_env_parse_value _load_env_collapse_path _load_env_canon_path _load_env_same_path
}

if [ -f "$_LOAD_ENV_PROJECT_DIR/.env" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        # Skip empty lines and comments
        [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
        # Extract variable name
        var_name="${line%%=*}"
        if [[ "$line" == *=* ]]; then
            case "$var_name" in
                CM_DB_PATH)
                    if [ "$_LOAD_ENV_SEEN_DB" = 0 ]; then
                        _LOAD_ENV_SEEN_DB=1
                        _LOAD_ENV_DB_FILE_VALUE="${line#*=}"
                    fi
                    ;;
                CM_ROOT_DIR)
                    if [ "$_LOAD_ENV_SEEN_ROOT" = 0 ]; then
                        _LOAD_ENV_SEEN_ROOT=1
                        _LOAD_ENV_ROOT_FILE_VALUE="${line#*=}"
                    fi
                    ;;
                CM_PORT)
                    if [ "$_LOAD_ENV_SEEN_PORT" = 0 ]; then
                        _LOAD_ENV_SEEN_PORT=1
                        _LOAD_ENV_PORT_FILE_VALUE="${line#*=}"
                    fi
                    ;;
            esac
        fi
        # Skip if variable is already set in environment
        if [ -z "${!var_name+x}" ]; then
            # $line は KEY=VALUE 全体なので export "FOO=bar" の形であり、変数名の間接 export ではない
            # shellcheck disable=SC2163
            export "$line"
        fi
    done < "$_LOAD_ENV_PROJECT_DIR/.env"
fi

_LOAD_ENV_MISMATCH_KEYS=""
_LOAD_ENV_PORT_MISMATCH=0
_LOAD_ENV_PORT_HINT_CONFLICT=0

if [ "$_LOAD_ENV_SEEN_DB" = 1 ]; then
    _LOAD_ENV_ENV_VAL="${CM_DB_PATH-}"
    if [ "$_LOAD_ENV_ENV_VAL" != "$_LOAD_ENV_DB_FILE_VALUE" ]; then
        _LOAD_ENV_FILE_PARSED="$(_load_env_parse_value "$_LOAD_ENV_DB_FILE_VALUE")"
        if ! _load_env_same_path "$_LOAD_ENV_ENV_VAL" "$_LOAD_ENV_FILE_PARSED"; then
            _LOAD_ENV_MISMATCH_KEYS="CM_DB_PATH"
        fi
    fi
fi

if [ "$_LOAD_ENV_SEEN_ROOT" = 1 ]; then
    _LOAD_ENV_ENV_VAL="${CM_ROOT_DIR-}"
    if [ "$_LOAD_ENV_ENV_VAL" != "$_LOAD_ENV_ROOT_FILE_VALUE" ]; then
        _LOAD_ENV_FILE_PARSED="$(_load_env_parse_value "$_LOAD_ENV_ROOT_FILE_VALUE")"
        if ! _load_env_same_path "$_LOAD_ENV_ENV_VAL" "$_LOAD_ENV_FILE_PARSED"; then
            if [ -n "$_LOAD_ENV_MISMATCH_KEYS" ]; then
                _LOAD_ENV_MISMATCH_KEYS="$_LOAD_ENV_MISMATCH_KEYS CM_ROOT_DIR"
            else
                _LOAD_ENV_MISMATCH_KEYS="CM_ROOT_DIR"
            fi
        fi
    fi
fi

if [ "$_LOAD_ENV_SEEN_PORT" = 1 ] || [ "$_LOAD_ENV_ENV_PORT_PRESENT" = 1 ]; then
    _LOAD_ENV_ENV_PORT_RAW="${CM_PORT-}"
fi
if [ "$_LOAD_ENV_SEEN_PORT" = 1 ]; then
    if [ "$_LOAD_ENV_ENV_PORT_RAW" != "$_LOAD_ENV_PORT_FILE_VALUE" ]; then
        _LOAD_ENV_FILE_PORT_PARSED="$(_load_env_parse_value "$_LOAD_ENV_PORT_FILE_VALUE")"
        if [ "$_LOAD_ENV_ENV_PORT_RAW" != "$_LOAD_ENV_FILE_PORT_PARSED" ]; then
            _LOAD_ENV_PORT_MISMATCH=1
        fi
    fi
fi
if [ "$_LOAD_ENV_ENV_PORT_PRESENT" = 1 ]; then
    if [ "$_LOAD_ENV_SEEN_PORT" != 1 ] || [ "$_LOAD_ENV_PORT_MISMATCH" = 1 ]; then
        _LOAD_ENV_PORT_HINT_CONFLICT=1
    fi
fi

if [ -n "$_LOAD_ENV_MISMATCH_KEYS" ]; then
    _LOAD_ENV_FIX_ARGS=""
    for _LOAD_ENV_MISMATCH_KEY in $_LOAD_ENV_MISMATCH_KEYS; do
        echo "ERROR: $_LOAD_ENV_MISMATCH_KEY in the environment differs from .env ($_LOAD_ENV_PROJECT_DIR/.env); refusing to continue with an inherited value." >&2
        _LOAD_ENV_FIX_ARGS="$_LOAD_ENV_FIX_ARGS -u $_LOAD_ENV_MISMATCH_KEY"
    done
    _LOAD_ENV_COMMAND="$(printf '%q' "$0")"
    for _LOAD_ENV_ARG in "$@"; do
        _LOAD_ENV_COMMAND="$_LOAD_ENV_COMMAND $(printf '%q' "$_LOAD_ENV_ARG")"
    done
    if [ "$_LOAD_ENV_PORT_HINT_CONFLICT" = 1 ]; then
        echo "HINT: CM_PORT is also set in the environment; the line you choose decides which server is stopped or started." >&2
        echo "HINT: If CM_PORT was inherited too: env$_LOAD_ENV_FIX_ARGS -u CM_PORT $_LOAD_ENV_COMMAND" >&2
        if [[ "$_LOAD_ENV_ENV_PORT_RAW" =~ ^[0-9]+$ ]]; then
            echo "HINT: If you meant port $_LOAD_ENV_ENV_PORT_RAW: env$_LOAD_ENV_FIX_ARGS CM_PORT=$_LOAD_ENV_ENV_PORT_RAW $_LOAD_ENV_COMMAND" >&2
        fi
    else
        echo "HINT: Run the same command with inherited values unset: env$_LOAD_ENV_FIX_ARGS $_LOAD_ENV_COMMAND" >&2
    fi
    echo "HINT: Or make the value(s) in $_LOAD_ENV_PROJECT_DIR/.env match the environment." >&2
    _load_env_cleanup
    unset -f _load_env_cleanup
    return 1
fi

if [ "$_LOAD_ENV_PORT_MISMATCH" = 1 ]; then
    if [[ "$_LOAD_ENV_ENV_PORT_RAW" =~ ^[0-9]+$ ]]; then
        echo "WARNING: CM_PORT in the environment differs from .env ($_LOAD_ENV_PROJECT_DIR/.env); using port $_LOAD_ENV_ENV_PORT_RAW." >&2
    else
        echo "WARNING: CM_PORT in the environment differs from .env ($_LOAD_ENV_PROJECT_DIR/.env); the environment value is not a port number." >&2
    fi
fi

_load_env_cleanup
unset -f _load_env_cleanup
:
