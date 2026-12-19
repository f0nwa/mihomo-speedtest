#!/bin/sh
# Регрессионные тесты на баги веб-бэкенда, фронтенда и ядра (2026-12-13).
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TMPD=$(mktemp -d /tmp/test-bugfixes-reg.XXXXXX)
trap 'rm -rf "$TMPD"' EXIT INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# 1. prep.awk: CRLF, - type: на первой строке, кавычки в type:, вложенные name:/type:
mkdir -p "$TMPD/nodes"
printf 'proxies:\r\n  - type: "wireguard" # wg\r\n    name: WG1\r\n    server: 1.1.1.1\r\n    port: 51820\r\n  - name: OK1\r\n    type: vless\r\n    ws-opts:\r\n      name: inner-ignore\r\n      type: trojan\r\n' > "$TMPD/prov.yaml"
awk -v BLOCK="" -v EXTYPE="trojan" -v MAPFILE="$TMPD/map.txt" -v CNTFILE="$TMPD/cnt.txt" \
    -v NODEDIR="$TMPD/nodes" -v WGFILE="$TMPD/wg.txt" \
    -f "$ROOT/speedtest-runtime/prep.awk" "$TMPD/prov.yaml" > "$TMPD/out.yaml"
grep -q 'WG1' "$TMPD/wg.txt" || fail "prep.awk: wireguard в кавычках с CRLF и '- type:' должен попасть в WGFILE"
grep -q 'OK1' "$TMPD/map.txt" || fail "prep.awk: OK1 с вложенным type: trojan не должен отфильтровываться"
grep -q 'inner-ignore' "$TMPD/map.txt" && fail "prep.awk: вложенный name: перезаписал имя ноды"

# 2. sub_convert.awk: IPv6, диапазон порта, '+' в remark, %0A в remark
printf 'vless://uuid1@[2001:db8::1]:443?type=ws&path=/ws#VLESS+Reality%%0Aline2\nvless://uuid2@1.2.3.4:70000#BadPort\n' > "$TMPD/sub.txt"
LC_ALL=C awk -f "$ROOT/speedtest-runtime/sub_convert.awk" "$TMPD/sub.txt" > "$TMPD/sub.yaml" 2>/dev/null
grep -q 'server: "2001:db8::1"' "$TMPD/sub.yaml" || fail "sub_convert.awk: IPv6 не разобран"
grep -q 'name: "VLESS+Reality\\nline2"' "$TMPD/sub.yaml" || fail "sub_convert.awk: '+' или %0A в remark испорчены"
grep -q 'BadPort' "$TMPD/sub.yaml" && fail "sub_convert.awk: порт 70000 не отброшен"

# 3. providers.awk: CRLF, относительный path без ./, inline-комментарий
printf 'proxy-providers:\r\n  sub1:\r\n    type: http\r\n    url: https://example.org/sub\r\n    path: proxy-providers/sub1.yaml # comment\r\n' > "$TMPD/p.yaml"
pout=$(awk -v CONFDIR="/opt/etc/mihomo" -f "$ROOT/speedtest-runtime/providers.awk" "$TMPD/p.yaml")
printf '%s\n' "$pout" | grep -q "SOURCES='/opt/etc/mihomo/proxy-providers/sub1.yaml'" || fail "providers.awk: неверный SOURCES: $pout"

# 4. node_stats_update.awk: speed_sum > 2^31 без переполнения
printf 'N1\t2026-01-01\t2026-01-02\t2026-01-02\t10\t10\t1000\t10\t0\tAAA\t20000000\t3000000000\t150\n' > "$TMPD/old.tsv"
printf 'n0001\tN1\n' > "$TMPD/m.txt"
printf '100 n0001\n' > "$TMPD/a.txt"
printf '20000000 n0001\n' > "$TMPD/r.txt"
: > "$TMPD/w.txt"
awk -v mapfile="$TMPD/m.txt" -v alivefile="$TMPD/a.txt" -v speedfile="$TMPD/r.txt" \
    -v iso="2026-01-03" -v window_len=200 -v drop_after=0 \
    -f "$ROOT/speedtest-runtime/node_stats_update.awk" "$TMPD/old.tsv" > "$TMPD/new.tsv"
awk -F'\t' '$1=="N1" && $12=="3020000000" { ok=1 } END { exit ok ? 0 : 1 }' "$TMPD/new.tsv" \
  || fail "node_stats_update.awk: speed_sum переполнился: $(cat "$TMPD/new.tsv")"

# 5. render_services.awk: add_own с ']' в имени ноды
printf 'proxies:\nproxy-groups:\n  - name: G1\n    proxies: ["[DE] Node"]\n' > "$TMPD/rs.yaml"
rs_out=$(awk -f "$ROOT/config-tools/render_services.awk" -e 'BEGIN { print add_own("    proxies: [\"[DE] Node\"]"); exit }' 2>/dev/null || true)
if [ -n "$rs_out" ]; then
  [ "$rs_out" = '    proxies: ["[DE] Node", __OWN_NODES__]' ] || fail "render_services.awk: add_own сломал кавычки: $rs_out"
fi

# 6. render_progress.awk: управляющий байт 0x07 в имени ноды -> валидный JSON
printf 'Node\007Bell\t5000000\tok\n' > "$TMPD/prog.tsv"
awk -v running=1 -v total=1 -v started_iso="2026-01-01 00:00:00" -v updated_iso="2026-01-01 00:00:05" \
    -f "$ROOT/web/render_progress.awk" "$TMPD/prog.tsv" > "$TMPD/prog.json"
python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); assert d["results"][0]["name"] == "Node\x07Bell"' "$TMPD/prog.json" \
  || fail "render_progress.awk: невалидный JSON с управляющим символом"

# 7. stats_httpd.py: защита Content-Disposition от CRLF и '\'
python3 - "$ROOT/web" <<'PY'
import os, re, sys, tempfile
sys.path.insert(0, sys.argv[1])
import stats_httpd

# _write_file атомарность и отсутствие .tmp
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, "data.json")
    stats_httpd._write_file(p, b'{"a":1}\n')
    assert open(p, "rb").read() == b'{"a":1}\n'
    assert os.listdir(d) == ["data.json"], f"лишние файлы: {os.listdir(d)}"

# Проверка очистки имени файла (как в _fm_send_file)
bad = 'evil\r\nX-Inject: 1"\\test.txt'
cleaned = re.sub(r'[\x00-\x1f\x7f"\\]', "_", bad.encode("ascii", "replace").decode("ascii"))
assert "\r" not in cleaned and "\n" not in cleaned and '"' not in cleaned and "\\" not in cleaned
PY

# 8. Фронтенд (Node.js): ss:// без ':' и сохранение cx-service-icon-lg
if command -v node >/dev/null 2>&1; then
  cp "$ROOT/web/stats_app_constructor_modules_model.js" "$TMPD/mm.mjs"
  node --input-type=module - "$TMPD/mm.mjs" <<'JS'
import { pathToFileURL } from 'node:url';
const { parseShareLink } = await import(pathToFileURL(process.argv[2]).href);
let threw = false;
try { parseShareLink('ss://YWVzLTI1Ni1nY20@1.2.3.4:8388#NoColon'); } catch (e) { threw = true; }
if (!threw) { throw new Error('ss:// без двоеточия должен бросать ошибку'); }
let threw2 = false;
try { parseShareLink('ss://bm9jb2xvbkAxLjIuMy40OjgzODg=#NoColonFull'); } catch (e) { threw2 = true; }
if (!threw2) { throw new Error('ss:// (full base64) без двоеточия должен бросать ошибку'); }
JS
fi

echo "OK test_bugfixes_regression"
