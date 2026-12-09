#!/usr/bin/env bash

# Explicit CLI modes, independent of shell/global environment defaults.
corptie_development_launch_mode() {
  local mode="$1"
  shift
  for argument in "$@"; do
    case "${argument}" in
      --background) mode=background ;;
      --foreground) mode=foreground ;;
      *) echo "Unknown launch option: ${argument}. Use --background or --foreground." >&2; return 2 ;;
    esac
  done
  printf '%s\n' "${mode}"
}

corptie_clear_inherited_run_environment() {
  # Keep the isolated backend port out of the ordinary development launch.
  if [[ -n "${CORPTIE_RUN_ID:-}" ]]; then unset CORPTIE_BACKEND_PORT; fi
  unset CORPTIE_RUN_ID CORPTIE_RUN_MODE CORPTIE_LOGICAL_SESSION_ID CORPTIE_TASK_ID CORPTIE_REPOSITORY_ID \
    CORPTIE_WORKTREE_ID CORPTIE_SOURCE_FINGERPRINT CORPTIE_DATA_DIR CORPTIE_DATABASE_PATH CORPTIE_CACHE_DIR \
    CORPTIE_INDEX_DIR CORPTIE_TMP_DIR CORPTIE_LOG_DIR CORPTIE_UPLOAD_DIR CORPTIE_QUEUE_DIR CORPTIE_RUNTIME_DIR \
    CORPTIE_BACKEND_HOST CORPTIE_BACKEND_LISTEN_FD CORPTIE_RUN_TOKEN CORPTIE_LEASE_FENCE
}
