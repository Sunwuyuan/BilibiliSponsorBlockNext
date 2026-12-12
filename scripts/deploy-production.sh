#!/bin/sh
set -eu

profile="${1:-}"
case "$profile" in
    overseas)
        compose_file="compose.overseas.yml"
        container="bsb-server"
        ready_url="http://127.0.0.1:9876/api/ready"
        status_url="http://127.0.0.1:9876/api/status"
        config_path="${BSB_CONFIG_PATH:-config.json}"
        require_detailed_status="true"
        ;;
    china)
        compose_file="compose.china.yml"
        container="bsb-mirror-server"
        ready_url="http://127.0.0.1:19876/api/ready"
        status_url="http://127.0.0.1:19876/api/status"
        config_path="${BSB_CONFIG_PATH:-../config.json}"
        require_detailed_status="false"
        ;;
    *)
        echo "Usage: $0 overseas|china" >&2
        exit 2
        ;;
esac

repo_root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

branch=master
release_dir="$repo_root/.deploy"
release_file="$release_dir/$profile.env"
candidate_file="$release_dir/$profile.next.env"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Tracked files are modified; commit or restore them before deploying." >&2
    exit 1
fi

if [ "${BSB_DEPLOY_AFTER_PULL:-0}" != "1" ]; then
    git fetch origin "$branch"
    git switch "$branch"
    git merge --ff-only "origin/$branch"
    BSB_DEPLOY_AFTER_PULL=1 exec "$repo_root/scripts/deploy-production.sh" "$profile"
fi

if [ ! -f "$config_path" ]; then
    echo "Missing config file: $config_path" >&2
    exit 1
fi

commit="$(git rev-parse HEAD)"
repository=Sunwuyuan/BilibiliSponsorBlockNext
image="ghcr.io/sunwuyuan/bilibilisponsorblocknext:sha-$commit"
result=$(gh run list --repo "$repository" --workflow image.yml --branch master --commit "$commit" --limit 1 --json conclusion --jq '.[0].conclusion')
[ "$result" = success ] || { echo "CI image workflow has not succeeded for $commit" >&2; exit 1; }
unset BSB_IMAGE
previous_image="$(docker inspect "$container" --format '{{.Config.Image}}' 2>/dev/null || true)"
previous_commit=""
if [ -n "$previous_image" ]; then
    previous_commit="$(docker image inspect "$previous_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
fi

mkdir -p "$release_dir"
umask 077
trap 'if [ -f "$candidate_file" ]; then unlink "$candidate_file"; fi' EXIT
{
    printf 'BSB_IMAGE=%s\n' "$image"
    printf 'BSB_GIT_COMMIT=%s\n' "$commit"
} > "$candidate_file"

docker pull "$image"

image_commit="$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
if [ "$image_commit" != "$commit" ]; then
    echo "Published image commit $image_commit does not match checkout $commit" >&2
    exit 1
fi

mv "$candidate_file" "$release_file"
rollback() {
    if [ -n "$previous_image" ] && [ -n "$previous_commit" ]; then
        {
            printf 'BSB_IMAGE=%s\n' "$previous_image"
            printf 'BSB_GIT_COMMIT=%s\n' "$previous_commit"
        } > "$release_file"
        echo "Rolling back to $previous_image" >&2
        docker compose --env-file "$release_file" -f "$compose_file" up -d --no-build --force-recreate server
    fi
    exit 1
}

echo "Deploying $image"
if ! docker compose --env-file "$release_file" -f "$compose_file" up -d --no-build --force-recreate server; then
    echo "Docker Compose failed to recreate the service." >&2
    rollback
fi

ready=0
for _ in $(seq 1 60); do
    health="$(docker inspect "$container" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)"
    if [ "$health" = "healthy" ] && curl -fsS "$ready_url" > /dev/null; then
        ready=1
        break
    fi
    sleep 2
done

if [ "$ready" -ne 1 ]; then
    echo "Deployment failed readiness checks." >&2
    docker logs --tail 100 "$container" >&2 || true
    rollback
fi

if ! CONTAINER_NAME="$container" READY_URL="$ready_url" STATUS_URL="$status_url" LOG_WINDOW=10m \
    REQUIRE_DETAILED_STATUS="$require_detailed_status" sh scripts/check-production.sh; then
    echo "Deployment failed the production check." >&2
    rollback
fi
echo "Deployed $image"
