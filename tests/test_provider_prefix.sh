#!/bin/sh
# Тест Порции 1: селективный префикс провайдера [TAG] в подписках:
# - parseSubs/serializeSubs/addSub/editSub в stats_app_constructor_modules_model.js
# - config_to_state.awk (импорт override.additional-prefix -> subscriptions.tsv)
# - migrate_config.awk (сохранение override и генерация из subscriptions.tsv)
# - render_config.awk (генерация override.additional-prefix)
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TMPD=$(mktemp -d /tmp/test-provider-prefix.XXXXXX)
trap 'rm -rf "$TMPD"' EXIT INT TERM
fail() { echo "FAIL: $*" >&2; exit 1; }

# 1. JS-модель: parseSubs, serializeSubs, addSub, editSub, валидация
if command -v node >/dev/null 2>&1; then
  cp "$ROOT/web/stats_app_constructor_modules_model.js" "$TMPD/model.mjs"
  node --input-type=module - "$TMPD/model.mjs" <<'JS'
import { pathToFileURL } from 'node:url';
const M = await import(pathToFileURL(process.argv[2]).href);
function assert(cond, msg) { if (!cond) { throw new Error(msg); } }

const raw = [
  'https://a.example/sub\tv2rayNG/1.8.0\tsub-a',
  'https://b.example/sub\tHapp/4.11.0\tsub-b\t1',
  'https://c.example/sub\tmihomo/1.18.0\tsub-c\t0\tBL',
  'https://d.example/sub\tmihomo/1.18.0\tsub-d\t1\tWPN'
].join('\n') + '\n';

const parsed = M.parseSubs(raw);
assert(parsed.length === 4, 'ожидалось 4 подписки');
assert(parsed[0].prefix === '' && !parsed[0].hwid, 'sub-a без префикса и HWID');
assert(parsed[1].prefix === '' && parsed[1].hwid, 'sub-b с HWID без префикса');
assert(parsed[2].prefix === 'BL' && !parsed[2].hwid, 'sub-c с тегом BL без HWID');
assert(parsed[3].prefix === 'WPN' && parsed[3].hwid, 'sub-d с тегом WPN и HWID');
assert(M.serializeSubs(parsed) === raw, 'round-trip serializeSubs не совпал');

const st = M.createModules({ subscriptions: raw, proxies: '', geofilter: '', geofilter_default: '' });
st.addSub('https://e.example/sub', 'mihomo/1.18.0', 'sub-e', false, 'EU');
assert(st.subs().find(x => x.name === 'sub-e').prefix === 'EU', 'addSub сохраняет prefix');

// Переименование подписки с prefix === name синхронизирует prefix; кастомный тег сохраняется.
st.editSub('sub-a', { prefix: 'sub-a' });
st.editSub('sub-a', { name: 'sub-a2' });
assert(st.subs().find(x => x.name === 'sub-a2').prefix === 'sub-a2', 'prefix === name должен обновляться при переименовании');
st.editSub('sub-c', { name: 'sub-c2' });
assert(st.subs().find(x => x.name === 'sub-c2').prefix === 'BL', 'кастомный тег BL должен сохраняться при переименовании');

let bad = false;
try { st.editSub('sub-c2', { prefix: 'BAD[1]' }); } catch (e) { bad = true; }
assert(bad, 'скобки [ ] в теге должны отклоняться');
JS
fi

# 2. migrate_config.awk из SUBS_FILE -> override.additional-prefix
cat > "$TMPD/subs.tsv" <<'EOF'
https://a.example/sub	v2rayNG/1.8.0	sub-a
https://b.example/sub	mihomo/1.18.0	sub-b	0	BL
https://c.example/sub	Happ/4.11.0	sub-c	1	WPN
EOF

cat > "$TMPD/base.yaml" <<'EOF'
mixed-port: 7890
proxy-providers:
  sub-a:
    <<: *http-provider
    url: "https://a.example/sub"
    path: ./proxy-providers/sub-a.yaml
    health-check: *gstatic-health-check
EOF

awk -v SUBS_FILE="$TMPD/subs.tsv" -v HWID="TEST-HWID-0001" -v DEV_OS="Linux" -v OS_VER="5.1" -v DEV_MODEL="Keenetic" \
  -v SOURCE="$TMPD/base.yaml" -v OUT="$TMPD/migrated.yaml" -v REPORT="$TMPD/rep.txt" -v REASONF="$TMPD/reason.txt" \
  -f "$ROOT/config-tools/migrate_config.awk" "$TMPD/base.yaml" "$ROOT/config-tools/config.example.yaml" \
  || fail "migrate_config.awk упал при генерации override: $(cat "$TMPD/reason.txt" 2>/dev/null || true)"

grep -q 'additional-prefix: "\[BL\] "' "$TMPD/migrated.yaml" || fail "нет additional-prefix [BL] в migrated.yaml"
grep -q 'additional-prefix: "\[WPN\] "' "$TMPD/migrated.yaml" || fail "нет additional-prefix [WPN] в migrated.yaml"
! awk '/^  sub-a:/{f=1;next} /^  [a-z]/{f=0} f && /additional-prefix/' "$TMPD/migrated.yaml" | grep -q . || fail "у sub-a не должно быть additional-prefix"

# 3. config_to_state.awk: обратный импорт из migrated.yaml -> subscriptions.tsv
mkdir -p "$TMPD/state"
awk -v out_dir="$TMPD/state" -v report="$TMPD/imp-rep.txt" \
  -v defaults="$ROOT/config-tools/services.default.tsv" \
  -v template="$ROOT/config-tools/config.example.yaml" \
  -f "$ROOT/config-tools/config_to_state.awk" "$TMPD/migrated.yaml" \
  || fail "config_to_state.awk упал при импорте override"

grep -Fq "https://a.example/sub	v2rayNG/1.8.0	sub-a" "$TMPD/state/subscriptions.tsv" || fail "sub-a потерян при импорте"
grep -Fq "https://b.example/sub	mihomo/1.18.0	sub-b	0	BL" "$TMPD/state/subscriptions.tsv" || fail "тег BL не импортирован в subscriptions.tsv"
grep -Fq "https://c.example/sub	Happ/4.11.0	sub-c	1	WPN" "$TMPD/state/subscriptions.tsv" || fail "тег WPN + HWID не импортирован в subscriptions.tsv"

# 4. migrate_config.awk без SUBS_FILE: сохраняет override при обычной миграции шаблона
awk -v SOURCE="$TMPD/migrated.yaml" -v OUT="$TMPD/migrated2.yaml" -v REPORT="$TMPD/rep2.txt" -v REASONF="$TMPD/reason2.txt" \
  -f "$ROOT/config-tools/migrate_config.awk" "$TMPD/migrated.yaml" "$ROOT/config-tools/config.example.yaml" \
  || fail "повторная миграция упала: $(cat "$TMPD/reason2.txt" 2>/dev/null || true)"
grep -q 'additional-prefix: "\[BL\] "' "$TMPD/migrated2.yaml" || fail "миграция шаблона потеряла additional-prefix [BL]"
grep -q 'additional-prefix: "\[WPN\] "' "$TMPD/migrated2.yaml" || fail "миграция шаблона потеряла additional-prefix [WPN]"

# 5. render_config.awk: генерирует additional-prefix из 5-го столбца providers_file
awk -v providers_file="$TMPD/subs.tsv" \
  -f "$ROOT/config-tools/render_config.awk" "$ROOT/config-tools/config.example.yaml" > "$TMPD/rendered.yaml" \
  || fail "render_config.awk упал"
grep -q 'additional-prefix: "\[BL\] "' "$TMPD/rendered.yaml" || fail "render_config.awk не записал additional-prefix [BL]"
grep -q 'additional-prefix: "\[WPN\] "' "$TMPD/rendered.yaml" || fail "render_config.awk не записал additional-prefix [WPN]"

echo "OK test_provider_prefix"
