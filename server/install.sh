#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
die() { echo "$*" >&2; exit 1; }
[[ "$(uname -s)" = Linux ]] || die '安装向导仅用于 Linux。其他平台请参阅本机试用。'
for cmd in docker getent ss curl awk; do
  command -v "$cmd" >/dev/null || die "缺少 $cmd，请先安装并重试。"
done
docker info >/dev/null || die '无法访问 Docker，请启动 Docker 并为当前用户授予访问权限。'
docker compose version >/dev/null || die '需要 Docker Compose v2。'
(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo) >= 524288 )) || die '内存小于 512 MB，建议先扩容。'

if [[ -f .env ]]; then
  echo '沿用现有 .env，保留数据与管理员。'
  domain=$(awk -F= '/^TEAM_DOMAIN=/{print $2}' .env)
  storage=$(awk -F= '/^TEAM_STORAGE=/{print $2}' .env)
else
  read -rp '已解析至本机的域名（不带协议） ' domain
  read -rp "数据目录 [$PWD/data] " storage
  storage=${storage:-$PWD/data}
fi
[[ "$domain" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die '请输入有效的小写域名。'
[[ "$storage" =~ ^/[[:alnum:]_./-]+$ && "$storage" != / && "$storage" != *..* ]] || die '请为团队数据指定独立的绝对路径，不含空格或 ..。'
getent ahosts "$domain" >/dev/null || die '域名无法解析。请检查 A 或 AAAA 记录后重试。'
mkdir -p "$storage"
[[ -w "$storage" ]] || die '无法写入数据目录，请检查权限。'
(( $(df -Pk "$storage" | awk 'END{print $4}') >= 1048576 )) || die '数据目录可用空间不足 1 GB。'
if [[ ! -e .env ]]; then
  printf 'TEAM_DOMAIN=%s\nTEAM_STORAGE=%s\nTEAM_UID=%s\nTEAM_GID=%s\n' "$domain" "$storage" "$(id -u)" "$(id -g)" >.env
fi
docker compose config --quiet
if [[ -z "$(docker compose ps --status running -q web)" ]]; then
  [[ -z "$(ss -H -ltn 'sport = :80 or sport = :443')" ]] || die '80 或 443 端口被占用。请先释放端口或按指南接入已有反向代理。'
fi
docker compose pull web || die '无法拉取 Caddy，请核对镜像仓库连接。'
docker compose build server || die '构建失败，请检查 Docker 基础镜像与磁盘空间。'
if [[ ! -f "$storage/team.sqlite" ]] || ! docker compose run --rm --no-deps -T server node admin.mjs verify >/dev/null; then
  read -rp '首个管理员账号 ' name
  read -rsp '管理员密码（至少 10 位） ' password
  echo
  printf '%s\n' "$password" | docker compose run --rm --no-deps -T server node admin.mjs init "$name"
  unset password
fi
docker compose run --rm --no-deps -T server node admin.mjs verify
docker compose up -d --wait --wait-timeout 90
curl -fsS --max-time 10 --retry 8 --retry-delay 5 --retry-all-errors "https://$domain/health" ||
  die 'HTTPS 自检未通过。请确认域名指向本机、80/443 入站开放，运行 docker compose logs web 后重试。'
printf '\n自检通过。请打开 https://%s/ 登录并邀请成员。\n' "$domain"
