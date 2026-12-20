#!/usr/bin/env bash
set -euo pipefail
if [[ "${EUID}" -ne 0 ]]; then
  echo "install-service.sh must run as root on the target Ubuntu host" >&2
  exit 1
fi
if [[ "$(uname -s)" != "Linux" ]]; then
  echo "install-service.sh requires Linux" >&2
  exit 1
fi
prefix="${JINKA_PREFIX:-/opt/jinka}"
service_user="${JINKA_SERVICE_USER:-jinka}"
unit_dir="${JINKA_UNIT_DIR:-/etc/systemd/system}"
config="${JINKA_CONFIG:-${prefix}/config/jinka.json}"
if [[ ! -f "${config}" ]]; then
  echo "missing Jinka configuration: ${config}" >&2
  exit 1
fi
if ! id "${service_user}" >/dev/null 2>&1; then
  echo "service account does not exist: ${service_user}" >&2
  exit 1
fi
node_bin="${JINKA_NODE:-/usr/bin/node}"
for value in "${prefix}" "${config}" "${node_bin}" "${service_user}"; do
  if [[ "${value}" == *$'\n'* || "${value}" == *$'\r'* ]]; then
    echo "control characters are not allowed in installation paths" >&2
    exit 1
  fi
done
unit_quote() {
  local value="${1//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '"%s"' "${value//%/%%}"
}
sed_text() {
  local value="${1//\\/\\\\}" escaped='\&'
  value="${value//|/\\|}"
  printf '%s' "${value//&/"${escaped}"}"
}
target="${unit_dir}/jinka-controller.service"
work="$(mktemp -d "${unit_dir}/.jinka-install.XXXXXX")"
had_unit=0
was_enabled=0
runtime_created=0
committed=0
if [[ -e "${target}" ]]; then
  had_unit=1
  cp -p -- "${target}" "${work}/previous.service"
  systemctl is-enabled --quiet jinka-controller.service 2>/dev/null && was_enabled=1
fi
[[ -d "${prefix}/runtime" ]] || runtime_created=1
rollback() {
  local status=$?
  if [[ "${committed}" -eq 0 ]]; then
    set +e
    if [[ "${had_unit}" -eq 1 ]]; then
      mv -fT -- "${work}/previous.service" "${target}"
      [[ "${was_enabled}" -eq 1 ]] || systemctl disable jinka-controller.service >/dev/null 2>&1
    else
      systemctl disable jinka-controller.service >/dev/null 2>&1
      rm -f -- "${target}"
      [[ "${runtime_created}" -eq 1 ]] && rmdir -- "${prefix}/runtime" 2>/dev/null
    fi
    systemctl daemon-reload >/dev/null 2>&1
    echo "install-service.sh failed (${status}); previous installation restored" >&2
  fi
  rm -rf -- "${work}"
  return "${status}"
}
trap rollback EXIT
install -d -m 0750 -o "${service_user}" -g "${service_user}" "${prefix}/runtime"
unit="$(dirname "$0")/../systemd/jinka-controller.service"
exec_start="$(unit_quote "${node_bin}") $(unit_quote "${prefix}/bin/jinka-controller.js") --config $(unit_quote "${config}")"
sed \
  -e "s|^User=.*|User=$(sed_text "${service_user}")|" \
  -e "s|^Group=.*|Group=$(sed_text "${service_user}")|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$(sed_text "${prefix//%/%%}")|" \
  -e "s|^ExecStart=/usr/bin/node .*|ExecStart=$(sed_text "${exec_start}")|" \
  -e "s|^ReadWritePaths=.*|ReadWritePaths=$(sed_text "$(unit_quote "${prefix}/runtime")")|" \
  "${unit}" > "${work}/jinka-controller.service"
chmod 0644 "${work}/jinka-controller.service"
mv -fT -- "${work}/jinka-controller.service" "${target}"
systemctl daemon-reload
systemctl enable jinka-controller.service
committed=1
echo "Installed ${target}; start it with: systemctl start jinka-controller"
