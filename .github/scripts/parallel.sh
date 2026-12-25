#!/usr/bin/env bash
# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

# Run each argument as a shell command, all at once. Prints every command's
# output in its own log group and fails if any command fails.
# A command that writes a file another one reads must not be in the same call.
set -uo pipefail

logs=$(mktemp -d)
pids=()
for command in "$@"; do
  log=$logs/${#pids[@]}
  (
    start=$SECONDS
    status=0
    bash -eo pipefail -c "$command" >"$log" 2>&1 || status=$?
    echo "exit $status after $((SECONDS - start))s" >>"$log"
    exit "$status"
  ) &
  pids+=($!)
done

failed=0
for i in "${!pids[@]}"; do
  command=${*:i+1:1}
  if wait "${pids[$i]}"; then
    echo "::group::$command"
  else
    failed=1
    echo "::error::failed: $command"
    echo "::group::$command"
  fi
  cat "$logs/$i"
  echo "::endgroup::"
done
exit "$failed"
