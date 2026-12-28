#!/usr/bin/env bash
# Upload a release zip to Microsoft Edge Add-ons and submit it for review.
# API: https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api
set -euo pipefail

ZIP="${1:?usage: publish-edge.sh <zip>}"
: "${EDGE_PRODUCT_ID:?}" "${EDGE_CLIENT_ID:?}" "${EDGE_API_KEY:?}"
BASE="${EDGE_API_BASE:-https://api.addons.microsoftedge.microsoft.com}/v1/products/${EDGE_PRODUCT_ID}/submissions"
POLL_SECONDS="${EDGE_POLL_SECONDS:-10}"
HEADERS="$(mktemp)"
trap 'rm -f "$HEADERS"' EXIT

edge() {
  curl --silent --show-error --fail-with-body --max-time 120 \
    -H "Authorization: ApiKey ${EDGE_API_KEY}" -H "X-ClientID: ${EDGE_CLIENT_ID}" "$@"
}

# The 202 answer names its operation in the Location header (an ID or a URL).
operation_id() {
  tr -d '\r' < "$HEADERS" | sed -n 's/^[Ll]ocation: *//p' | tail -1 | sed 's#/*$##; s#.*/##'
}

wait_for() {
  local what="$1" url="$2" body status
  for _ in $(seq 1 60); do
    body="$(edge "$url")"
    status="$(jq -r '.status // empty' <<<"$body")"
    case "$status" in
      Succeeded) echo "Edge ${what}: done"; return 0 ;;
      InProgress) sleep "$POLL_SECONDS" ;;
      *) echo "Edge ${what} failed: ${body}" >&2; return 1 ;;
    esac
  done
  echo "Edge ${what} is still in progress; check Partner Center." >&2
  return 1
}

edge -D "$HEADERS" -H "Content-Type: application/zip" -X POST -T "$ZIP" "${BASE}/draft/package"
OPERATION="$(operation_id)"
[ -n "$OPERATION" ] || { echo "Edge upload returned no operation" >&2; exit 1; }
wait_for upload "${BASE}/draft/package/operations/${OPERATION}"

edge -D "$HEADERS" -H "Content-Type: application/json" -X POST \
  -d "$(jq -n --arg notes "Same package as the Chrome Web Store release: $(basename "$ZIP")" '{notes: $notes}')" "$BASE"
OPERATION="$(operation_id)"
[ -n "$OPERATION" ] || { echo "Edge submission returned no operation" >&2; exit 1; }
wait_for submission "${BASE}/operations/${OPERATION}"
