#!/bin/bash
set -euo pipefail
tmp=$(mktemp -d)
export PATH="$tmp:$PATH" ARCHIVE="$tmp/archive" GITHUB_STEP_SUMMARY="$tmp/summary" TRACE="$tmp/log"
export IMAGE_ID=sha256:$(printf %064d 1) GITHUB_SHA=$(printf %040d 2) GITHUB_RUN_ID=3 GITHUB_RUN_ATTEMPT=1
touch "$ARCHIVE"
cat > "$tmp/ssh" <<'MOCK'
#!/bin/bash
read -r _ _ _ action rest <<<"$2"
echo "$1 $action" >>"$TRACE"
[[ "$1 $action" != "$FAIL" ]]
MOCK
printf '#!/bin/bash\nexit 0\n' > "$tmp/sleep"
chmod +x "$tmp/ssh" "$tmp/sleep"
for failure in 'hall1 check' 'hall2 activate' 'hall1 activate' 'hall2 verify' none; do
 : > "$TRACE"
 if FAIL="$failure" bash .github/ci/roll.sh rento >/dev/null;then test "$failure" = none;else test "$failure" != none;fi
 case "$failure" in
 'hall1 check') test "$(wc -l <"$TRACE")" -eq 1;continue ;;
 'hall2 activate') ! grep -q 'hall1 activate' "$TRACE" || exit 1;grep -q 'hall2 rollback' "$TRACE" ;;
 none) test "$(grep activate "$TRACE")" = $'hall2 activate\nhall1 activate';grep -q 'hall2 finish' "$TRACE" ;;
 *) test "$(grep rollback "$TRACE")" = $'hall1 rollback\nhall2 rollback' ;;
 esac
 test "$(tail -1 "$TRACE")" = 'hall1 resume'
done
echo 'Rollout order, idle gate, rollback and cleanup OK'
