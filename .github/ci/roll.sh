#!/bin/bash
set -euo pipefail
game=$1
[[ $game == rento || $game == holdem ]]
run="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $run =~ ^[0-9]+-[0-9]+$ && $GITHUB_SHA =~ ^[a-f0-9]{40}$ && $IMAGE_ID =~ ^sha256:[a-f0-9]{64}$ ]]
remote(){
 echo "$game / N$1 / $2"
 ssh "hall$1" "bash -s -- $2 $game N$1 $GITHUB_SHA $run $IMAGE_ID" < .github/ci/remote.sh
}
# No changes before both host identities and game states have been verified.
remote 1 check
remote 2 check
for i in 2 1;do
 ssh "hall$i" 'docker load -q' < "$ARCHIVE"
done
for attempt in {1..12};do
 if remote 1 check && remote 2 check; then break;fi
 if (( attempt == 12 ));then exit 1;fi
 sleep 5
done
attempted=''
committed=no
cleanup(){
 rc=$?
 trap - EXIT
 set +e
 if [[ $committed == no ]];then
   for i in $attempted;do remote "$i" rollback || echo "::error::Check rollback on N$i";done
 fi
 remote 1 resume || { echo "::warning::Drain expires automatically"; rc=1; }
 exit "$rc"
}
trap cleanup EXIT
remote 1 drain
sleep 2
for i in 2 1;do
 attempted="$i $attempted"
 remote "$i" activate
done
remote 1 verify
remote 2 verify
committed=yes
for i in 1 2;do remote "$i" finish || echo "::warning::Check previous image retention on N$i";done
echo "$game verified on N2 and N1 at $GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
