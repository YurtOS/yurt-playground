#!/bin/sh
# YURT_RUNTIME_BIN for the phase runs: the daemon discards the runtime's
# stderr, so this execs the released runtime with debug logs appended to
# $YURT_HOME/runtime.log. Set REAL_RUNTIME to the released yurt-runtime-wasmtime.
RUST_LOG=debug exec "$REAL_RUNTIME" "$@" 2>>"$YURT_HOME/runtime.log"
