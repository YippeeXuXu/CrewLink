#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ -f .env ]] || { echo '请先运行 ./install.sh' >&2; exit 1; }
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="/data/backups/team-$stamp.sqlite"
admin() { docker compose run --rm --no-deps -T server node admin.mjs "$@"; }
save() { admin backup "$file" || return 1; echo "备份完成 $file"; }
case "${1:-}" in
  backup) save ;;
  verify) admin verify "${2:-/data/team.sqlite}" ;;
  restore)
    [[ "${2:-}" =~ ^/data/backups/[a-zA-Z0-9_-]+\.sqlite$ && "${3:-}" == --confirm ]] ||
      { echo '用法：./ops.sh restore /data/backups/备份名.sqlite --confirm' >&2; exit 1; }
    admin verify "$2"
    docker compose stop web server
    save
    admin restore "$2" --confirm
    docker compose up -d --wait --wait-timeout 90 ;;
  upgrade)
    # Keep traffic stopped until the new process is healthy or the prior image and DB are restored.
    previous=$(docker compose images -q server | head -1)
    [[ -n "$previous" ]] || { echo '找不到原镜像，请核对 Compose 项目。' >&2; exit 1; }
    rollback="crewlink-server:rollback-$stamp"
    docker image tag "$previous" "$rollback"
    docker compose stop web server
    TEAM_IMAGE="$rollback" save || { TEAM_IMAGE="$rollback" docker compose up -d --no-build; exit 1; }
    if docker compose build server && docker compose up -d --no-build --wait --wait-timeout 90 server && admin verify; then
      docker compose up -d --no-build --wait --wait-timeout 90 web
      echo '升级完成。'
    else
      echo '升级检查失败，恢复升级前数据库和服务。' >&2
      docker compose stop web server
      export TEAM_IMAGE="$rollback"
      admin restore "$file" --confirm
      docker compose up -d --no-build --wait --wait-timeout 90
      echo "已回退。再次管理前请还原上一版部署包，或设置 TEAM_IMAGE=$rollback。" >&2
      exit 1
    fi ;;
  stop) docker compose down ;;
  *) echo '可用指令：backup、verify、restore、upgrade、stop。' >&2; exit 1 ;;
esac
