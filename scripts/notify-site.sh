#!/bin/sh
# Tell sproutboat.com that a final sproutd release is published: one repository_dispatch to the site repository, event type
# `sproutd-release`, the tag in client_payload. The site re-reads and re-verifies everything from this repository itself, so the
# payload is only a hint ("look now"), never trusted.
#
#   scripts/notify-site.sh vYYYY.MM.DD[.N]        send it
#   NOTIFY_DRY_RUN=1 scripts/notify-site.sh TAG   print the request it would send and send nothing (no token needed)
#
# Environment: GH_TOKEN (a token that can create a repository_dispatch event on SITE_REPO: Contents write on that one repository),
# SITE_REPO (default sproutboat/site), NOTIFY_DRY_RUN.
# A release candidate (-rc.K) or any other tag is refused: only a final release is announced.
set -eu

tag=${1:-}
site_repo=${SITE_REPO:-sproutboat/site}

printf '%s' "$tag" | grep -Eq '^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[1-9][0-9]*)?$' || {
  echo "notify-site: '$tag' is not a final release tag vYYYY.MM.DD[.N]; a release candidate is never announced" >&2
  exit 1
}
printf '%s' "$site_repo" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' || { echo "notify-site: SITE_REPO '$site_repo' is not owner/name" >&2; exit 1; }

payload=$(jq -nc --arg tag "$tag" '{event_type: "sproutd-release", client_payload: {tag: $tag, repository: "sproutboat/sproutd"}}')

if [ "${NOTIFY_DRY_RUN:-}" = 1 ]; then
  echo "notify-site (dry run): would POST https://api.github.com/repos/${site_repo}/dispatches with"
  printf '%s\n' "$payload"
  exit 0
fi

test -n "${GH_TOKEN:-}" || { echo "notify-site: GH_TOKEN is not set" >&2; exit 1; }
printf '%s' "$payload" | gh api -X POST "repos/${site_repo}/dispatches" --input -
echo "notify-site: told ${site_repo} about ${tag}"
