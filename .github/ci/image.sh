#!/bin/bash
set -euo pipefail
case "$1" in rento|holdem) ;; *) exit 2;; esac
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
dir=$(mktemp -d)
cp package{,-lock}.json "$dir/"
for module in shared server client;do
 mkdir "$dir/$module"
 cp "$module/package.json" "$dir/$module/"
 cp -R "$module/dist" "$dir/$module/"
done
cp .github/ci/Dockerfile "$dir/"
if [[ $1 == rento ]]; then
 cp deploy/hall/role.mjs "$dir/"
 mkdir "$dir/maps"
 cp maps/*.map.json maps/map.schema.json "$dir/maps/"
 echo 'COPY maps ./maps' >> "$dir/Dockerfile"
else
 cp .github/ci/role.mjs "$dir/"
fi
repo="ghcr.io/${GITHUB_REPOSITORY,,}"
tag="$repo:$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
docker build --provenance=false --platform linux/amd64 --label "org.opencontainers.image.revision=$GITHUB_SHA" \
 --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
 --label "hall.game=$1" -t "$tag" "$dir"
docker run --rm --network none "$tag" node --check /app/role.mjs
docker run --rm --network none "$tag" node --input-type=module -e 'import "socket.io-client"; import "socket.io"'
# Keep the single-platform image portable between the two Docker storage engines.
docker tag "$tag" "hall-$1:ci-$GITHUB_SHA-$GITHUB_RUN_ID"
docker save "hall-$1:ci-$GITHUB_SHA-$GITHUB_RUN_ID" | gzip -1 > "$RUNNER_TEMP/image.tar.gz"
hash=$(sha256sum "$RUNNER_TEMP/image.tar.gz" | cut -d' ' -f1)
echo "checksum=$hash" >> "$GITHUB_OUTPUT"
if printf %s "$GH_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin && docker push "$tag";then
 echo "Published $tag" >> "$GITHUB_STEP_SUMMARY"
else
 echo "::warning::GHCR did not accept this image. Deploying the verified Actions archive."
 echo "Registry publish failed. Using the Actions archive." >> "$GITHUB_STEP_SUMMARY"
fi
