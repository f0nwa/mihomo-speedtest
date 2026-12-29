# config_to_state.awk - состояние конструктора конфига из config.yaml:
# чем config.yaml отличается от встроенных сервисов (services.default.tsv)
# и шаблона. См. docs/superpowers/specs/2026-10-05-config-constructor-design.md,
# п. 1.2 и 5.
#
# Использование:
#   awk -v defaults=services.default.tsv -v template=config.example.yaml \
#       -v out_dir=DIR -v report=FILE -f config_to_state.awk config.yaml
#
# В out_dir пишутся:
#   services.tsv    - отличия (всегда, может быть пустым): del, unrule, svc,
#                     icon, src, dom, prov - формат в render_services.awk;
#   geofilter.txt   - слова фильтра нод, если exclude-filter: &geofilter
#                     отличается от шаблона;
#   user-rules.txt  - правила, которые не укладываются в сервисы, в
#                     исходном порядке (если есть);
#   (в services.tsv также bset/bmembers/bfirst - отличия базовых групп от
#   шаблона: type, url, interval, tolerance, lazy, состав групп и первое
#   значение proxies, см. render_services.awk);
#   subscriptions.tsv - подписки (если есть): url<TAB>User-Agent<TAB>имя
#     [<TAB>1 - в header: есть x-hwid, подписке нужны данные устройства],
#                     как providers_file в render_config.awk (type: file и
#                     fast не берутся);
#   proxies.yaml    - блок своих нод proxies: без заголовка и комментариев
#                     (всегда, может быть пустым).
# report: строки "IMPORTED|вид|имя" и "REVIEW|вид|имя" - без значений
# (ссылок, паролей), как отчёт migrate_config.awk.
#
# Разбор строчный, как у migrate_config.awk: группы - "  - name:" в
# proxy-groups, providers - "  имя:" в rule-providers (однострочные
# переносятся как есть), правила - "  - ..." в rules.
#
# Ошибка (нечитаемый вход) - stderr, код 2.
# busybox awk: функции до первого вызова, вызовы без пробела перед скобкой.
function err(msg) {
  if (!failed) printf "config_to_state.awk: %s\n", msg > "/dev/stderr"
  failed = 1
  exit 2
}
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t\r]+$/, "", s); return s }
function body(s) { sub(/[ \t]+#.*$/, "", s); return trim(s) }
function unq(s) {
  s = trim(s)
  if (s ~ /^'.*'$/) { s = substr(s, 2, length(s) - 2); gsub(/''/, "'", s) }
  else if (s ~ /^".*"$/) s = substr(s, 2, length(s) - 2)
  return s
}
# Цель правила: последнее поле, "no-resolve" в конце пропускается.
function target(b,  n, f) {
  n = split(b, f, ",")
  if (f[n] == "no-resolve" && n > 1) return f[n - 1]
  return f[n]
}
# Правило b с целью, заменённой на to ("no-resolve" в конце остаётся).
function retarget(b, to,  n, f, k, i, out) {
  n = split(b, f, ",")
  k = (f[n] == "no-resolve" && n > 1) ? n - 1 : n
  f[k] = to
  out = f[1]
  for (i = 2; i <= n; i++) out = out "," f[i]
  return out
}
function geo_value(line) {
  if (match(line, /exclude-filter: &geofilter '[^']*'/)) {
    line = substr(line, RSTART, RLENGTH)
    sub(/^exclude-filter: &geofilter '/, "", line)
    sub(/'$/, "", line)
    return line
  }
  return ""
}
# Слово фильтра без экранирования ("C\+\+" -> "C++"); слово с настоящей
# регуляркой (неэкранированный спецсимвол) -> "\001": словами его не
# передать, фильтр остаётся в отчёте и берётся из шаблона.
function unescape(w,  out, i, c) {
  out = ""
  for (i = 1; i <= length(w); i++) {
    c = substr(w, i, 1)
    if (c == "\\" && i < length(w)) { i++; out = out substr(w, i, 1); continue }
    if (index("\\.^$*+?()[]{}", c)) return "\001"
    out = out c
  }
  return out
}
# Хвост строки subscriptions.tsv: "<TAB>1" (HWID) и опционально "<TAB>тег"
# (override.additional-prefix: "[тег] " в Zashboard).
function sub_tail(hwid, pref) {
  if (pref != "") return "\t" (hwid ? "1" : "0") "\t" pref
  return hwid ? "\t1" : ""
}
function extract_prefix_tag(v) {
  sub(/[ \t]+$/, "", v)
  if (v ~ /^\[[^][\\"\047\t\r\n]+\]$/) return substr(v, 2, length(v) - 2)
  return ""
}
function flush_sub() {
  # type: file подпиской не считается: в состояние не берётся, о нём - в отчёт
  # (printf, а не rep(): busybox awk требует функцию объявлять до вызова)
  if (sub_name != "" && sub_name != "fast" && sub_file) printf "REVIEW|file-provider-dropped|%s\n", sub_name > report
  if (sub_name != "" && sub_name != "fast" && !sub_file && sub_url != "")
    subs_out = subs_out sub_url "\t" sub_ua "\t" sub_name sub_tail(sub_hwid, sub_prefix) "\n"
  sub_name = ""; sub_url = ""; sub_ua = ""; sub_file = 0; in_ua = 0; in_ov = 0; sub_hwid = 0; sub_prefix = ""
}
# Значения списка "proxies: [a, 'b c']" в глобальный PT[1..n] (без кавычек);
# возвращает n, 0 - списка в строке нет.
function ptoks(l,  st, j, ch, q, tok, n, t) {
  st = index(l, "proxies: [")
  if (!st) return 0
  n = 0; tok = ""; q = ""
  for (j = st + 10; j <= length(l); j++) {
    ch = substr(l, j, 1)
    if (q != "") {
      tok = tok ch
      if (ch == q) { if (q == "'" && substr(l, j + 1, 1) == "'") { tok = tok "'"; j++ } else q = "" }
    } else if (ch == "'" || ch == "\"") { q = ch; tok = tok ch }
    else if (ch == "," || ch == "]") {
      t = trim(tok)
      if (t != "") PT[++n] = unq(t)
      tok = ""
      if (ch == "]") break
    } else tok = tok ch
  }
  return n
}
# Ключи базовой группы g (interval, tolerance, proxies) из строки в массивы
# префикса: pfx "t" - шаблон, "c" - config.
function note_group_line(pfx, g, l,  k, n, i, s) {
  if (match(l, /^    (interval|tolerance):[ ]*[0-9]+[ ]*$/)) {
    k = l; sub(/^    /, "", k); v = k; sub(/:.*/, "", k); sub(/^[^:]*:[ ]*/, "", v); sub(/[ ]+$/, "", v)
    if (pfx == "t") tmpl_set[g SUBSEP k] = v + 0
    else { if (!((g SUBSEP k) in cfg_set)) cfg_order[++ncfg_order] = g SUBSEP k; cfg_set[g SUBSEP k] = v + 0 }
  } else if (l ~ /^    proxies: \[/ || l ~ /^  select-default: &select-default /) {
    n = ptoks(l)
    s = ""; for (i = 1; i <= n; i++) s = s SUBSEP PT[i]
    if (pfx == "t") tmpl_toks[g] = s; else cfg_toks[g] = s
    if (!n) return
    if (pfx == "t") { tmpl_first[g] = PT[1]; for (i = 1; i <= n; i++) tmpl_has[g SUBSEP PT[i]] = 1 }
    else { if (!(g in cfg_first)) cfg_first_order[++ncfg_first] = g; cfg_first[g] = PT[1] }
  } else if (match(l, /^    (type|url|lazy):/)) {
    k = substr(l, 5, RLENGTH - 5); s = l; sub(/^    [a-z]+:/, "", s); s = unq(trim(s))
    if (pfx == "t") tmpl_kv[g SUBSEP k] = s; else cfg_kv[g SUBSEP k] = s
  } else if (pfx == "t" && l ~ /^    use:[ ]*\[fast\]/) tmpl_fast[g] = 1
}
# Групповой токен состава базовой группы (см. bmembers в render_services.awk).
function isgrp(t) { return t == "DIRECT" || t == "REJECT" || (t in tb_is) }
function rep(kind, name) { printf "%s|%s\n", kind, name > report }
function out_line(s) { svc_out = svc_out s "\n" }
function read_defaults(  rc, line, n, f) {
  while ((rc = (getline line < defaults)) > 0) {
    sub(/\r$/, "", line)
    if (line == "" || line ~ /^#/) continue
    n = split(line, f, "\t")
    if (f[1] == "svc") { nds++; ds_id[nds] = f[2]; ds_name[f[2]] = f[3]; name_to_id[f[3]] = f[2]; is_default_id[f[2]] = 1 }
    else if (f[1] == "icon") ds_icon[f[2]] = f[3]
    else if (f[1] == "prov") { p = f[3]; sub(/:.*/, "", p); default_prov[p] = f[2] }
    else if (f[1] == "rule") { ndr++; dr_owner[ndr] = f[2]; dr_text[ndr] = f[3]; dr_index[body(f[3])] = ndr }
    else if (f[1] == "fresh") fresh_rule[f[2] SUBSEP f[3]] = 1
    else if (f[1] == "gone") gone_rule[body(f[3])] = 1
  }
  if (rc < 0) err("не удалось прочитать " defaults)
  close(defaults)
}
function read_template(  rc, line, sect, inside, v, nm) {
  sect = ""; inside = 0; tg = ""
  while ((rc = (getline line < template)) > 0) {
    sub(/\r$/, "", line)
    if (index(line, "# --- SERVICE_GROUPS:BEGIN ---")) tb_done = 1
    if (index(line, "# --- SERVICE_") && index(line, ":BEGIN ---")) { inside = 1; continue }
    if (index(line, "# --- SERVICE_") && index(line, ":END ---")) { inside = 0; continue }
    if (inside) continue
    v = geo_value(line); if (v != "") tmpl_geo = v
    if (line ~ /^[A-Za-z0-9_-]+:/) { sect = line; sub(/:.*/, "", sect); tg = ""; continue }
    if (sect == "anchors") note_group_line("t", "*", line)
    if (sect == "proxy-groups" && line ~ /^  - name:/) { nm = line; sub(/^  - name:/, "", nm); tg = unq(body(nm)); base_group[tg] = 1; if (!tb_done) { tb_order[++ntb] = tg; tb_is[tg] = 1 } }
    else if (sect == "proxy-groups" && tg != "") note_group_line("t", tg, line)
    else if (sect == "rule-providers" && line ~ /^  [^ #-][^:]*:/) { nm = line; sub(/^  /, "", nm); sub(/:.*/, "", nm); tmpl_prov[nm] = 1 }
    else if (sect == "rules" && line ~ /^  - /) { nm = line; sub(/^  - /, "", nm); tmpl_rule[body(nm)] = 1 }
  }
  if (rc < 0) err("не удалось прочитать " template)
  close(template)
}
function new_id(name,  id, k) {
  id = tolower(name)
  gsub(/[^a-z0-9_-]/, "", id)
  if (id !~ /^[a-z0-9]/ || (id in is_default_id) || (id in used_id)) {
    k = 1
    while (("svc" k) in used_id || ("svc" k) in is_default_id) k++
    id = "svc" k
  }
  used_id[id] = 1
  return id
}
# provider-ссылки RULE-SET,имя внутри правила (и внутри OR/AND).
function carry_provs(b,  s, nm) {
  s = b
  while (match(s, /RULE-SET,[^,)]+/)) {
    nm = substr(s, RSTART + 9, RLENGTH - 9)
    s = substr(s, RSTART + RLENGTH)
    # provider встроенного сервиса пропускается, только пока сервис жив
    if (((nm in default_prov) && !(default_prov[nm] in deleted)) || (nm in tmpl_prov) || (nm in prov_done)) continue
    prov_done[nm] = 1
    if (nm in cfg_prov_line) { prov_out = prov_out "prov\t-\t" cfg_prov_line[nm] "\n"; rep("IMPORTED", "provider|" nm) }
    else rep("REVIEW", "provider-not-carried|" nm)
  }
}
BEGIN {
  failed = 0; nds = 0; ndr = 0; ngr = 0; nrules = 0; sect = ""; tmpl_geo = ""; cfg_geo = ""; inside = 0
  if (defaults == "" || template == "" || out_dir == "" || report == "") err("нужны -v defaults, template, out_dir, report")
  read_defaults()
  read_template()
  printf "" > report
}
{
  line = $0; sub(/\r$/, "", line)
  if (index(line, "# --- SERVICE_") && index(line, ":BEGIN ---")) next
  if (index(line, "# --- SERVICE_") && index(line, ":END ---")) next
  v = geo_value(line); if (v != "") cfg_geo = v
  if (line ~ /^[A-Za-z0-9_-]+:/) { flush_sub(); sect = line; sub(/:.*/, "", sect); cur_group = ""; next }
  if (sect == "proxy-providers") {
    if (line ~ /^  [A-Za-z0-9_-]+:[ ]*$/) {
      flush_sub(); sub_name = line; sub(/^  /, "", sub_name); sub(/:.*/, "", sub_name)
    } else if (sub_name != "") {
      if (line ~ /^    url:/) { v = line; sub(/^    url:[ ]*/, "", v); sub_url = unq(body(v)); in_ov = 0 }
      else if (line ~ /^    type:[ ]*file/) { sub_file = 1; in_ov = 0 }
      else if (line ~ /^    override:[ ]*$/) { in_ov = 1; in_ua = 0 }
      else if (in_ov && line ~ /^      additional-prefix:/) { v = line; sub(/^      additional-prefix:[ ]*/, "", v); sub_prefix = extract_prefix_tag(unq(body(v))) }
      else if (line ~ /^      x-hwid:/) { sub_hwid = 1; in_ua = 0 }
      else if (line ~ /^      User-Agent:[ ]*$/) { in_ua = 1; in_ov = 0 }
      else if (in_ua && line ~ /^        - /) { v = line; sub(/^        - /, "", v); if (sub_ua == "") sub_ua = unq(body(v)) }
      else if (line ~ /^    [^ ]/) { in_ua = 0; in_ov = 0 }
      else if (line !~ /^        /) in_ua = 0
    }
    next
  }
  if (sect == "proxies") {
    if (line ~ /^  - name:/) { nm = line; sub(/^  - name:/, "", nm); prox_name[unq(body(nm))] = 1 }
    if (line ~ /^  [^ #]/ || line ~ /^    /) prox_out = prox_out line "\n"
    next
  }
  if (sect == "anchors") {
    note_group_line("c", "*", line)
    # Список якоря сервисных групп - нужен, чтобы узнать, лежат ли в нём свои
    # ноды (ownscope all); сверка с именами нод - в END.
    if (line ~ /^  select-default: &select-default /) {
      sd_n = ptoks(line)
      for (i = 1; i <= sd_n; i++) sd_tok[i] = PT[i]
    }
    next
  }
  if (sect == "proxy-groups") {
    if (cur_group != "" && !(line ~ /^  - name:/)) note_group_line("c", gr_name[cur_group], line)
    if (line ~ /^  - name:/) {
      nm = line; sub(/^  - name:/, "", nm); nm = unq(body(nm))
      ngr++; gr_name[ngr] = nm; cfg_group[nm] = ngr; cur_group = ngr
    } else if (cur_group != "" && line ~ /^    <<: \*select-default[ ]*$/) gr_select[cur_group] = 1
    else if (cur_group != "" && line ~ /^    icon:/) { v = line; sub(/^    icon:[ ]*/, "", v); gr_icon[cur_group] = trim(v) }
    else if (cur_group != "" && line ~ /^    [A-Za-z0-9_-]+:/) {
      # прочие ключи группы: однострочные -> gkey, вложенные - в отчёт
      v = line; sub(/^    [A-Za-z0-9_-]+:/, "", v)
      if (trim(v) == "" || trim(v) ~ /^[|>]/) gr_nested[cur_group] = 1
      else { k = trim(line); sub(/:[ \t]+/, ": ", k); gr_keys[cur_group] = gr_keys[cur_group] k "\n" }
    }
  } else if (sect == "rule-providers" && line ~ /^  [^ #-][^:]*:/) {
    nm = line; sub(/^  /, "", nm); sub(/:.*/, "", nm)
    v = line; sub(/^  [^:]*:/, "", v)
    if (trim(v) != "") cfg_prov_line[nm] = substr(line, 3)
    else if (!(nm in tmpl_prov)) rep("REVIEW", "multiline-provider|" nm)
  } else if (sect == "rules" && line ~ /^  - /) {
    v = line; sub(/^  - /, "", v)
    nrules++; cfg_rule[nrules] = body(v); cfg_rule_raw[nrules] = v
  }
}
END {
  if (failed) exit 2
  flush_sub()
  printf "%s", prox_out > (out_dir "/proxies.yaml"); close(out_dir "/proxies.yaml")
  if (subs_out != "") { printf "%s", subs_out > (out_dir "/subscriptions.tsv"); close(out_dir "/subscriptions.tsv") }
  svc_out = ""; src_out = ""; dom_out = ""; quic_out = ""; prov_out = ""; user_out = ""
  # Встроенные сервисы, которых нет в config.yaml -> del.
  for (i = 1; i <= nds; i++) {
    if (!(ds_name[ds_id[i]] in cfg_group)) { out_line("del\t" ds_id[i]); deleted[ds_id[i]] = 1; rep("IMPORTED", "del|" ds_id[i]) }
  }
  for (i = 1; i <= nds; i++) {
    id = ds_id[i]
    if (id in deleted || !(ds_name[id] in cfg_group)) continue
    gi = cfg_group[ds_name[id]]
    if (!(gi in gr_icon) || gr_icon[gi] == ds_icon[id]) continue
    if (gr_icon[gi] ~ /^https?:\/\/[^ "'#]+$/) {
      out_line("icon\t" id "\t" gr_icon[gi])
      rep("IMPORTED", "icon|" id)
    } else rep("REVIEW", "builtin-group-icon|" ds_name[id])
  }
  # Свои группы.
  for (i = 1; i <= ngr; i++) {
    nm = gr_name[i]
    if ((nm in name_to_id) || (nm in base_group)) continue
    # Группы FAST-WG <нода> (и прежняя MST-FAST-WG) ведёт fast_wg.awk.
    if (nm ~ /^(MST-)?FAST-WG( |$)/) continue
    # имя идёт и в правила: , # : кавычки и пробелы по краям недопустимы
    if (nm == "" || nm ~ /[,#:'"]/ || nm ~ /^ / || nm ~ / $/) { rep("REVIEW", "custom-group-name|" i); continue }
    id = new_id(nm)
    custom_id[nm] = id
    cust_out = cust_out "svc\t" id "\t" nm "\tother\n"
    if ((i in gr_icon) && gr_icon[i] ~ /^https?:\/\/[^ "'#]+$/) cust_out = cust_out "icon\t" id "\t" gr_icon[i] "\n"
    else if (i in gr_icon) rep("REVIEW", "custom-group-icon|" nm)
    if (gr_select[i]) {
      n = split(gr_keys[i], f, "\n")
      for (j = 1; j < n; j++) cust_out = cust_out "gkey\t" id "\t" f[j] "\n"
      if (i in gr_nested) rep("REVIEW", "custom-group-keys|" nm)
    } else {
      # Группа без <<: *select-default (url-test, свой proxies: и т.п.):
      # остаётся группа с тем же именем на общем пуле шаблона. Её type:,
      # proxies: и прочие ключи не переносятся - они перебили бы select-default.
      rep("REVIEW", "custom-group-pool|" nm)
    }
    rep("IMPORTED", "svc|" id)
  }
  # Допустимые цели правил: группы шаблона, живые встроенные сервисы,
  # свои сервисы, свои ноды и служебные слова. Правило на любую другую цель
  # (группу пользователя, которую нельзя перенести, и т.п.) уходит на
  # запасную цель - иначе собранный конфиг не пройдёт mihomo -t.
  for (nm in base_group) ok_target[nm] = 1
  for (i = 1; i <= nds; i++) if (!(ds_id[i] in deleted)) ok_target[ds_name[ds_id[i]]] = 1
  for (nm in custom_id) ok_target[nm] = 1
  for (nm in prox_name) ok_target[nm] = 1
  split("DIRECT REJECT REJECT-DROP PASS COMPATIBLE", kw, " ")
  for (i = 1; i in kw; i++) ok_target[kw[i]] = 1
  fallback = (("🚀 Авто по пингу") in base_group) ? "🚀 Авто по пингу" : "DIRECT"
  # Правила.
  for (i = 1; i <= nrules; i++) {
    b = cfg_rule[i]
    if (b in tmpl_rule) continue
    if (b in dr_index) { seen_rule[dr_index[b]] = 1; continue }
    # Бывшее встроенное правило (в шаблоне заменено) - не своё правило.
    if (b in gone_rule) continue
    # Блокировка QUIC сервиса, собранная конструктором ("# QUIC: Имя"), -
    # отметка noquic, а не своё правило.
    if (b ~ /^AND,\(\(NETWORK,UDP\),\(DST-PORT,443\),/ && b ~ /,REJECT$/ && match(cfg_rule_raw[i], /[ \t]#[ ]*QUIC:[ ]*[^ ].*$/)) {
      qn = substr(cfg_rule_raw[i], RSTART); sub(/^[ \t]#[ ]*QUIC:[ ]*/, "", qn); qn = trim(qn)
      qid = ""
      if (qn in custom_id) qid = custom_id[qn]
      else if ((qn in name_to_id) && !(name_to_id[qn] in deleted)) qid = name_to_id[qn]
      if (qid != "") {
        if (!(qid in quic_done)) { quic_done[qid] = 1; quic_out = quic_out "noquic\t" qid "\n"; rep("IMPORTED", "noquic|" qid) }
        continue
      }
    }
    tg = target(b)
    id = ""
    if (tg in custom_id) id = custom_id[tg]
    else if ((tg in name_to_id) && !(name_to_id[tg] in deleted)) id = name_to_id[tg]
    n = split(b, f, ",")
    if (id != "" && n == 3 && f[1] ~ /^DOMAIN(-SUFFIX|-KEYWORD)?$/ && f[2] ~ /^[A-Za-z0-9*._-]+$/) {
      typ = (f[1] == "DOMAIN-SUFFIX" ? "suffix" : (f[1] == "DOMAIN" ? "full" : "keyword"))
      dom_out = dom_out "dom\t" id "\t" typ "\t" f[2] "\n"
      continue
    }
    if ((tg in custom_id) && f[1] == "RULE-SET" && (n == 3 || (n == 4 && f[4] == "no-resolve")) && (f[2] in cfg_prov_line) &&
        f[2] ~ /^[A-Za-z0-9][A-Za-z0-9._!-]*@(domain|ipcidr|classical)$/ && match(cfg_prov_line[f[2]], /url: "https?:\/\/[^ "'#]+"/)) {
      url = substr(cfg_prov_line[f[2]], RSTART + 6, RLENGTH - 7)
      pn = f[2]; kind = pn; sub(/.*@/, "", kind); sub(/@[^@]*$/, "", pn)
      src_out = src_out "src\t" id "\t" pn "\t" kind "\t" url "\n"
      prov_done[f[2]] = 1
      continue
    }
    if (n >= 2 && !(tg in ok_target) && tg !~ /^(MST-)?FAST-WG( |$)/) {
      b = retarget(b, fallback)
      rep("REVIEW", "rule-retargeted|" i)
    }
    user_out = user_out b "\n"
    carry_provs(b)
    rep("IMPORTED", "user-rule|" i)
  }
  # Встроенные правила, которых нет -> unrule (у удалённых сервисов - нет;
  # правила без сервиса "-" - тоже unrule, render_services.awk их понимает).
  for (i = 1; i <= ndr; i++) {
    if ((i in seen_rule) || (dr_owner[i] in deleted)) continue
    # Правило новее конфига пользователя: его там не могло быть.
    if ((dr_owner[i] SUBSEP dr_text[i]) in fresh_rule) continue
    out_line("unrule\t" dr_owner[i] "\t" dr_text[i])
    rep("IMPORTED", "unrule|" dr_owner[i])
  }
  # Базовые группы: отличия type/url/interval/tolerance/lazy, состав
  # (bmembers) и первое значение proxies (bfirst: якорь и узел первым).
  base_out = ""
  split("url interval tolerance lazy", BK, " ")
  dflt["url"] = "https://www.gstatic.com/generate_204"; dflt["interval"] = 600; dflt["tolerance"] = 50; dflt["lazy"] = "true"
  for (gi = 1; gi <= ntb; gi++) {
    g = tb_order[gi]
    if (!(g in cfg_group)) continue
    tty = tmpl_kv[g SUBSEP "type"]; ety = tty
    if (((g SUBSEP "type") in cfg_kv) && cfg_kv[g SUBSEP "type"] != tty) {
      if ((g in tmpl_fast) || cfg_kv[g SUBSEP "type"] !~ /^(select|url-test|fallback)$/) rep("REVIEW", "base-type|" g)
      else { ety = cfg_kv[g SUBSEP "type"]; base_out = base_out "bset\t" g "\ttype\t" ety "\n"; rep("IMPORTED", "bset|" g) }
    }
    chg = (ety != tty)
    for (ki = 1; ki <= 4; ki++) {
      k = BK[ki]
      if (chg && (ety == "select" || (ety == "fallback" && k == "tolerance"))) continue
      if (k == "interval" || k == "tolerance") {
        if (!((g SUBSEP k) in cfg_set)) continue
        cv = cfg_set[g SUBSEP k]; ht = (g SUBSEP k) in tmpl_set; tv = tmpl_set[g SUBSEP k]
      } else {
        if (!((g SUBSEP k) in cfg_kv)) continue
        cv = cfg_kv[g SUBSEP k]; ht = (g SUBSEP k) in tmpl_kv; tv = tmpl_kv[g SUBSEP k]
      }
      if (!ht) { if (!chg || (ety != "url-test" && k == "tolerance")) continue; tv = dflt[k] }
      if (cv "" == tv "") continue
      if ((k == "interval" && (cv < 10 || cv > 86400)) || (k == "tolerance" && cv > 10000) || \
          (k == "url" && (cv !~ /^https?:\/\/[^ "'#]+$/ || (g in tmpl_fast))) || (k == "lazy" && cv !~ /^(true|false)$/)) { rep("REVIEW", "base-" k "|" g); continue }
      base_out = base_out "bset\t" g "\t" k "\t" cv "\n"
      rep("IMPORTED", "bset|" g)
    }
    # состав: групповые токены конфига против шаблона
    if ((g in tmpl_fast) || !(g in cfg_toks)) continue
    nt = split(substr(tmpl_toks[g], 2), TT, SUBSEP); tgs = ""
    delete tnode
    for (i = 1; i <= nt; i++) { if (isgrp(TT[i])) tgs = tgs "|" TT[i]; else tnode[TT[i]] = 1 }
    nc = split(substr(cfg_toks[g], 2), CT, SUBSEP); cgs = ""; bad = 0
    delete dup
    for (i = 1; i <= nc; i++) {
      t = CT[i]
      if (isgrp(t)) { if (t == g || (t in dup)) bad = 1; dup[t] = 1; cgs = cgs "|" t }
      else if (!((t in tnode) || (t in prox_name) || t == "__OWN_NODES__")) bad = 1
    }
    eff[g] = tgs
    if (bad) rep("REVIEW", "base-members|" g)
    else if (cgs != tgs || (nc && nt && isgrp(CT[1]) && !isgrp(TT[1]))) { cand[g] = cgs; eff[g] = cgs }
    # узел первым (не групповой токен) - как раньше, bfirst
    if (!bad && nc && !isgrp(CT[1]) && nt && CT[1] != TT[1]) {
      if ((g SUBSEP CT[1]) in tmpl_has) { base_out = base_out "bfirst\t" g "\t" CT[1] "\n"; rep("IMPORTED", "bfirst|" g) }
      else rep("REVIEW", "base-proxies|" g)
    }
  }
  # циклы по итоговым составам: группы в цикле с правкой - в отчёт
  for (gi = 1; gi <= ntb; gi++) live[tb_order[gi]] = (tb_order[gi] in cfg_group)
  changed = 1
  while (changed) {
    changed = 0
    for (gi = 1; gi <= ntb; gi++) {
      g = tb_order[gi]
      if (!live[g]) continue
      c = split(substr(eff[g], 2), TT, "|"); cnt = 0
      for (i = 1; i <= c; i++) if ((TT[i] in tb_is) && live[TT[i]]) cnt++
      if (!cnt) { live[g] = 0; changed = 1 }
    }
  }
  for (gi = 1; gi <= ntb; gi++) {
    g = tb_order[gi]
    if (!(g in cand)) continue
    if (live[g]) { rep("REVIEW", "base-members|" g); continue }
    base_out = base_out "bmembers\t" g "\t" substr(cand[g], 2) "\n"
    rep("IMPORTED", "bmembers|" g)
  }
  if (("*" in tmpl_first) && ("*" in cfg_first) && cfg_first["*"] != tmpl_first["*"]) {
    if (!(("*" SUBSEP cfg_first["*"]) in tmpl_has)) rep("REVIEW", "base-proxies|*")
    else { base_out = base_out "bfirst\t*\t" cfg_first["*"] "\n"; rep("IMPORTED", "bfirst|*") }
  }
  # Свои ноды в якоре сервисных групп: «свои прокси во всех сервисных группах».
  own_out = ""
  for (i = 1; i <= sd_n; i++) if (sd_tok[i] in prox_name) { own_out = "ownscope\tall\n"; rep("IMPORTED", "ownscope|-"); break }
  printf "%s%s%s%s%s%s%s%s", svc_out, cust_out, src_out, dom_out, quic_out, prov_out, base_out, own_out > (out_dir "/services.tsv")
  close(out_dir "/services.tsv")
  if (user_out != "") { printf "%s", user_out > (out_dir "/user-rules.txt"); close(out_dir "/user-rules.txt") }
  if (cfg_geo != "" && cfg_geo != tmpl_geo) {
    g = cfg_geo; sub(/^\(\?i\)/, "", g)
    n = split(g, f, "|"); gout = ""; regex = 0
    for (i = 1; i <= n && !regex; i++) {
      w = unescape(trim(f[i]))
      if (w == "\001") regex = 1
      else if (w != "") gout = gout w "\n"
    }
    if (regex) rep("REVIEW", "geofilter-regex|-")
    else if (gout != "") { printf "%s", gout > (out_dir "/geofilter.txt"); close(out_dir "/geofilter.txt"); rep("IMPORTED", "geofilter|-") }
  }
  close(report)
}
