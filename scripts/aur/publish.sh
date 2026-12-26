#!/bin/sh
# publish.sh: brings the AUR up to the newest nightly and stable release. Runs again without harm: a
# version that is already there is left alone, so a change to the recipe waits for the next one. AUR_KEY is the file with the account's SSH key.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repository=codemode-studio/unblock
aur=${AUR:-ssh://aur@aur.archlinux.org}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_SSH_COMMAND="ssh -i '${AUR_KEY:-/dev/null}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$here/known_hosts'"

nightly=$(gh release list --repo "$repository" --exclude-drafts --json tagName,isPrerelease --jq 'map(select(.isPrerelease))[0].tagName // empty')
stable=$(gh release view --repo "$repository" --json tagName --jq .tagName) || stable=
for tag in $nightly $stable; do
  said=$(node "$here/package.ts" --tag "$tag" --out "$work/$tag")
  name=${said%% *}
  git -c init.defaultBranch=master clone --quiet "$aur/$name.git" "$work/$name"
  if grep -qxF "	pkgver = ${said#* }" "$work/$name/.SRCINFO" 2>/dev/null; then
    echo "$said is already in the AUR."
    continue
  fi
  cp "$work/$tag"/* "$work/$tag/.SRCINFO" "$work/$name/"
  git -C "$work/$name" add --all
  git -C "$work/$name" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit --quiet --message "Update to ${said#* }"
  git -C "$work/$name" push --quiet origin HEAD:master
  echo "Pushed $said."
done
