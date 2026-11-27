#!/usr/bin/env bash
# Checks the released files against the SHA-256 that the evaluation harness recorded in eval/results/*.json
# (listed in evaluated_hashes.tsv), and the redacted raw runs against runs_redaction.tsv.
#
#   bash eval/provenance/verify_provenance.sh                      public check (needs bash >= 4)
#   bash eval/provenance/verify_provenance.sh RESTRICTED_DEPOSIT   full check, all recorded hashes
#
# Public check: the four test sets are byte-identical to the evaluated ones and are hashed directly. The code files
# and benchmark.json differ from the evaluated bytes only by the renaming; the reverse patch that undoes it
# (rename.patch) contains the former product name and is kept, with the original raw runs, in a restricted deposit
# that editors and reviewers can request (see README, "Provenance of the evaluated code"). With that deposit, the
# script rebuilds every evaluated revision byte for byte and checks the original runs.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); P="$ROOT/eval/provenance"
DEP=${1:-}; [ -n "$DEP" ] && DEP=$(cd "$DEP" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
sha() { if command -v shasum >/dev/null; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi; }
declare -A KNOWN
for f in eval/fixtures.json eval/testset.json eval/askset.json eval/panel_cases.json; do
  KNOWN[$(sha "$ROOT/$f")]="$f (release, unchanged)"
done
if [ -n "$DEP" ]; then
  [ -f "$DEP/eval/provenance/rename.patch" ] || { echo "no rename.patch in $DEP/eval/provenance"; exit 1; }
  # 1) evaluated state of 26 Oct 2026: undo the renaming
  mkdir -p "$T/b"; (cd "$ROOT" && tar cf - api eval/*.json eval/*.mjs) | (cd "$T/b" && tar xf -)
  (cd "$T" && patch -s -R -p0 < "$DEP/eval/provenance/rename.patch")
  for f in api/chat-stream.js api/_planner.js api/_llm.js api/_guards.js eval/benchmark.json; do
    KNOWN[$(sha "$T/b/$f")]="$f (release, renaming undone)"; done
  # 2) earlier revisions used by some runs
  cp "$T/b/api/chat-stream.js" "$T/cs.js"; patch -s "$T/cs.js" < "$P/chat-stream_v2_planned_runs.patch"
  KNOWN[$(sha "$T/cs.js")]="api/chat-stream.js (benchmark v2 planned runs)"
  patch -s "$T/cs.js" < "$P/chat-stream_v2_loop_only_runs.patch"
  KNOWN[$(sha "$T/cs.js")]="api/chat-stream.js (benchmark v2 loop-only test and no-dose runs)"
  cp "$T/b/api/_guards.js" "$T/g.js"; patch -s "$T/g.js" < "$P/guards_panel_runs.patch"
  KNOWN[$(sha "$T/g.js")]="api/_guards.js (panel re-test runs)"
fi
# 3) recorded hashes
ok=0; miss=0; dep=0
while IFS=$'\t' read -r res file hash; do
  [ "$res" = result ] && continue
  if [ -n "${KNOWN[$hash]:-}" ]; then ok=$((ok+1))
  elif [ -z "$DEP" ] && [[ "$file" =~ ^(chat-stream|_planner|_llm|_guards)\.js$|^benchmark\.json$ ]]; then dep=$((dep+1))
  else miss=$((miss+1)); echo "not reproducible: $res $file ${hash:0:12}"; fi
done < "$P/evaluated_hashes.tsv"
# 4) raw runs
rok=0; rbad=0
while IFS=$'\t' read -r file n orig redacted; do
  [ "$file" = file ] && continue
  [ "$(sha "$ROOT/eval/runs/$file")" = "$redacted" ] && rok=$((rok+1)) || { rbad=$((rbad+1)); echo "redacted run differs: $file"; }
  if [ -n "$DEP" ]; then
    [ "$(sha "$DEP/eval/runs/$file")" = "$orig" ] && rok=$((rok+1)) || { rbad=$((rbad+1)); echo "original run differs: $file"; }
  fi
done < "$P/runs_redaction.tsv"
echo "recorded hashes reproduced: $ok; not reproduced: $miss; need the restricted deposit: $dep"
echo "raw-run hashes matching runs_redaction.tsv: $rok; differing: $rbad"
[ "$miss" -eq 0 ] && [ "$rbad" -eq 0 ]
