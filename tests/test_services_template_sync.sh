#!/bin/sh
# Шаблон config.example.yaml хранится собранным: участки между маркерами
# SERVICE_* - результат render_services.awk из services.default.tsv.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TOOLS="$ROOT/config-tools"
TEMPLATE="$TOOLS/config.example.yaml"
FIXTURE="$ROOT/tests/fixtures/config.example.pre-constructor.yaml"
FAILED=0
WORK=$(mktemp -d /tmp/svc-sync.XXXXXX)
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; FAILED=1; }

# test_template_in_sync
if ! awk -v services_file="$TOOLS/services.default.tsv" -f "$TOOLS/render_services.awk" "$TEMPLATE" > "$WORK/rendered.yaml"; then
  fail "сборка шаблона из services.default.tsv завершилась с ошибкой"
elif ! cmp -s "$WORK/rendered.yaml" "$TEMPLATE"; then
  fail "config.example.yaml не совпадает со сборкой - пересоберите шаблон:
  awk -v services_file=config-tools/services.default.tsv -f config-tools/render_services.awk config-tools/config.example.yaml > /tmp/t && cat /tmp/t > config-tools/config.example.yaml"
fi

# test_same_content_as_before: без строк-комментариев и пустых строк
strip() { grep -v '^[[:space:]]*#' "$1" | grep -v '^[[:space:]]*$'; }
strip "$FIXTURE" > "$WORK/before.txt"
# Историческая фикстура не содержит новый вариант выбора у сервисов.
sed "s/'Заблок[.] сервисы', '🚀 Авто по пингу'/'Заблок. сервисы', '⚡ Самые быстрые + Fallback', '🚀 Авто по пингу'/g" \
  "$WORK/before.txt" > "$WORK/before-with-fallback.txt"
# CDN теперь наследует список якоря без собственного proxies: с PASS.
grep -v -F "    proxies: [DIRECT, 'Заблок. сервисы', '⚡ Самые быстрые + Fallback', '🚀 Авто по пингу', '🛡️Fallback-Stable', '⚙️Manual', PASS]" \
  "$WORK/before-with-fallback.txt" > "$WORK/before-current.txt"
# Глобальная блокировка QUIC убрана, сниффер распознаёт QUIC.
grep -v -e '^  quic@inline: ' -e '^  - RULE-SET,quic@inline,REJECT' "$WORK/before-current.txt" |
  sed 's/TLS: { ports: \[443, 8443\] } },/TLS: { ports: [443, 8443] }, QUIC: { ports: [443, 8443] } },/' > "$WORK/before-noquic.txt"
mv "$WORK/before-noquic.txt" "$WORK/before-current.txt"
# правила с пометкой fresh добавлены после фикстуры - в сравнении их нет,
# как и providers наборов, на которые ссылаются только они
awk -F'\t' '$1 == "fresh" { print "  - " $3 }' "$TOOLS/services.default.tsv" > "$WORK/fresh.txt"
awk -F'\t' '$1 == "fresh" && match($3, /RULE-SET,[^,]+/) { print substr($3, RSTART + 9, RLENGTH - 9) }' "$TOOLS/services.default.tsv" |
  while read -r n; do grep "^  $n: " "$TEMPLATE" || true; done >> "$WORK/fresh.txt"
strip "$TEMPLATE" | grep -v -x -F -f "$WORK/fresh.txt" |
  awk '
    /^  mst_auto_bypass:$/ { skip=1; next }
    skip && /^    / { next }
    { skip=0 }
    /^  - RULE-SET,mst_auto_bypass,Заблок\. сервисы$/ { next }
    { print }
  ' > "$WORK/after.txt" || true
grep -q '^  mst_auto_bypass:$' "$TEMPLATE" || fail "в шаблоне отсутствует провайдер mst_auto_bypass"
grep -q '^  - RULE-SET,mst_auto_bypass,Заблок\. сервисы$' "$TEMPLATE" || fail "в шаблоне отсутствует правило RULE-SET,mst_auto_bypass"
# правила gone убраны из шаблона после фикстуры; geox-url убран вместе с
# последними правилами GEOSITE
awk -F'\t' '$1 == "gone" { print "  - " $3 }' "$TOOLS/services.default.tsv" > "$WORK/gone.txt"
grep -v -x -F -f "$WORK/gone.txt" "$WORK/before-current.txt" |
  grep -v -e '^geox-url:$' -e '^  geosite: "' -e '^  geoip: "' > "$WORK/before-gone.txt" || true
mv "$WORK/before-gone.txt" "$WORK/before-current.txt"
if ! cmp -s "$WORK/before-current.txt" "$WORK/after.txt"; then
  fail "содержимое шаблона изменилось относительно фикстуры:"
  diff "$WORK/before-current.txt" "$WORK/after.txt" | head -20 >&2 || true
fi

MARKERS="SERVICE_GROUPS:BEGIN SERVICE_GROUPS:END SERVICE_PROVIDERS:BEGIN SERVICE_PROVIDERS:END SERVICE_RULES:BEGIN SERVICE_RULES:END"

# test_markers_survive_render_config
printf 'https://sub1.example/AAA\tclash.meta\tmyprov\n' > "$WORK/providers.txt"
awk -v providers_file="$WORK/providers.txt" -f "$TOOLS/render_config.awk" "$TEMPLATE" > "$WORK/rc.yaml" || fail "render_config.awk с ошибкой"
for m in $MARKERS; do
  grep -q "# --- $m ---" "$WORK/rc.yaml" || fail "render_config.awk потерял маркер $m"
done

# test_markers_survive_migrate
if sh "$TOOLS/migrate_config.sh" --source "$FIXTURE" --template "$TEMPLATE" \
    --output "$WORK/mig.yaml" --report "$WORK/mig.report" > "$WORK/mig.out" 2>&1; then
  for m in $MARKERS; do
    grep -q "# --- $m ---" "$WORK/mig.yaml" || fail "миграция потеряла маркер $m"
  done
else
  fail "миграция фикстуры на новый шаблон с ошибкой: $(cat "$WORK/mig.out")"
fi

[ "$FAILED" = 0 ] && echo "OK test_services_template_sync"
exit "$FAILED"
