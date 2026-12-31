// Раздел «Настройки» (/settings): параметры отбора и сброс статистики.
// Фильтр нод (какие ноды не проверять и не брать в группы) правится в
// конструкторе конфига, блок «Исключения нод».

import { app, card, clearApp, el, fetchJson, readings, setLoading, showError, showFormMessage, showNotYetMoved, showRefresh, viewGuard } from './app-core.js';
import { describeState, memoryCard, snapshotAge } from './app-monitoring.js';

// ----- раздел "Настройки" (/api/settings) -----

// Описание полей формы. label - подпись, hint - одна строка под полем,
// help - подробная подсказка (появляется, если задержать курсор на поле,
// или по кнопке «?» - для телефона и клавиатуры): пары [заголовок, текст].
// Тексты должны совпадать с тем, что реально делают speedtest2.sh,
// prep.awk, node_stats_update.awk и install.sh - меняя поведение там,
// правьте подсказку здесь.
var HELP_WHEN = ['Когда действует', 'Со следующего прогона (по расписанию раз в 3 часа или по кнопке «Сохранить и запустить»). Сам по себе этот параметр ничего не меняет и никакими другими настройками не перезаписывается.'];
var FIELD_DEFS = {
  fixed_min_speed_mb: {
    label: 'Минимальная скорость ноды (0 = авто)', unit: 'Мбит/с', type: 'number', min: 0, max: 10000, step: 'any',
    hint: 'Например 50 → в пул идут все ноды быстрее 50 Мбит/с. 0 = порог считается от скорости канала.',
    help: [
      ['Что это', 'Простой способ задать порог: в «⚡ Быстрый пул» попадают все проверенные ноды, скачавшие тестовый файл не медленнее этого числа (но не больше, чем «Сколько нод держать в быстром пуле»). Скорость канала на порог не влияет.'],
      ['Если быстрых нод мало', 'Медленные ноды добираются только до «Минимум нод в быстром пуле» (по умолчанию 3) - чтобы пул не опустел. Если не нужны совсем - поставьте минимум 0.'],
      ['Пример', 'Значение 50, замерено: 120, 80, 60, 30, 10 Мбит/с, минимум нод 3 → в пул идут 120, 80, 60. При значении 100 → 120, а 80 и 60 добираются до минимума.'],
      ['0 = авто', 'Порог считается в каждом прогоне как доля от скорости канала (настройки «Порог скорости» в «Дополнительно»), а пул заполняется самыми быстрыми нодами до максимума, даже ниже порога.'],
      ['Связи', 'Когда здесь не 0, «Порог скорости: доля от канала», «Порог скорости: не ниже» и «Запасной порог» не используются, а выбор строгости меняет только требование к Uptime.'],
      HELP_WHEN
    ]
  },
  min_ratio: {
    label: 'Порог скорости: доля от скорости канала', unit: 'доля', type: 'number', min: 0.01, max: 1, step: 'any',
    hint: '0.25 = для досрочной остановки нужны ноды быстрее 25% прямого канала. Не действует, если задана «Минимальная скорость ноды».',
    help: [
      ['Что это', 'Порог для досрочного завершения замеров. В итоговый пул входят до заданного максимума самых быстрых рабочих нод, включая WG, даже если их скорость ниже порога. Порог пересчитывается в каждом прогоне от скорости вашего интернета.'],
      ['Как работает', 'В начале каждого прогона роутер качает тестовый файл напрямую, без прокси, и получает скорость канала. Порог = скорость канала × эта доля, но не ниже значения «Порог скорости: не ниже».'],
      ['Пример', 'Канал 100 Мбит/с, доля 0.25 → порог 25 Мбит/с. Вечером канал просел до 60 Мбит/с → порог сам станет 15 Мбит/с. В обоих случаях пул заполняется самыми быстрыми рабочими нодами из замеренных.'],
      ['Как выбрать', 'Большая доля требует более быстрых результатов для досрочной остановки. Меньшая доля позволяет закончить замер раньше; в обоих случаях итоговый пул ограничен настройкой «Сколько нод держать в быстром пуле».'],
      ['Связи', 'Если замер канала не удался (нет интернета напрямую), вместо этой формулы берётся «Запасной порог» из раздела «Дополнительно». Команда mihomo-speedtest recalibrate и переустановка пересчитывают запасной порог по этой доле.'],
      HELP_WHEN
    ]
  },
  min_floor_mb: {
    label: 'Порог скорости: не ниже', unit: 'Мбит/с', type: 'number', min: 0, step: 'any',
    hint: 'Нижняя граница для порога выше. 0 = без границы. Не действует, если задана «Минимальная скорость ноды».',
    help: [
      ['Что это', 'Страховка для порога «доля от канала»: какой бы медленной ни оказалась прямая скорость в момент замера, порог не опустится ниже этого числа.'],
      ['Пример', 'Доля 0.25, этот параметр 4 Мбит/с. Если прямой канал показал 8 Мбит/с, расчёт даст 2 Мбит/с, но порог для досрочной остановки останется 4 Мбит/с.'],
      ['Как выбрать', 'Минимальная скорость, которую надо превысить для досрочной остановки. 0 - порог всегда равен доле от канала.'],
      HELP_WHEN
    ]
  },
  topn: {
    label: 'Сколько нод держать в быстром пуле (максимум)', unit: 'нод', type: 'number', min: 1, max: 50,
    hint: 'До этого числа самых быстрых рабочих нод, включая WG.',
    help: [
      ['Что это', 'Общий предел группы «⚡ Быстрый пул». Обычные ноды записываются в fast.yaml, WG входят прямыми ссылками. Внутри группы Mihomo выбирает ноду с лучшим пингом.'],
      ['Как работает', 'Протестированные рабочие ноды сортируются по скорости. Первые N входят в пул; в авто-режиме - даже ниже порога скорости, а при заданной «Минимальной скорости ноды» медленные добираются только до минимума. Нестабильные обычные ноды добавляются только как резерв до заданного минимума.'],
      ['Пример', 'Значение 15, замерено 40 рабочих нод → в пул попадут 15 самых быстрых, включая WG. Если рабочих нод только 6 → попадут все 6.'],
      ['Как выбрать', 'Больше - группе есть из чего выбирать, если нода упадёт между прогонами. Меньше - в пуле только лучшие. 10-20 подходит большинству.'],
      ['Связи', 'Прогон перестаёт проверять ноды, как только найдено «Остановиться, когда найдено быстрых нод». Если это число меньше, чем здесь, пул никогда не заполнится полностью - держите его не меньше этого значения.'],
      HELP_WHEN
    ]
  },
  min_winners: {
    label: 'Минимум нод в быстром пуле', unit: 'нод', type: 'number', min: 0, max: 50,
    hint: 'Сколько нод можно добрать из нестабильного резерва. 0 = не добирать.',
    help: [
      ['Что это', 'Защита от пустого пула, когда после отбора стабильных рабочих нод их меньше этого числа. Тогда можно добрать обычные ноды с низким накопленным Uptime.'],
      ['Пример', 'Значение 3, рабочих стабильных нод две, но есть нестабильная рабочая нода → она войдёт в пул третьей. Ноды, которые вообще не скачали файл, не добираются никогда.'],
      ['Как выбрать', '2-3 обычно достаточно. 0 - нестабильные обычные ноды не добираются. Максимальный размер пула по-прежнему задаёт настройка выше.'],
      HELP_WHEN
    ]
  },
  stable_min_uptime: {
    label: 'Минимальный Uptime ноды для пула', unit: '%', type: 'number', min: 0, max: 100,
    hint: 'Ноды, которые часто не отвечают, не попадают в пул, даже если быстрые. 0 = не учитывать.',
    help: [
      ['Что это', 'Скорость меряется один раз за прогон, и нода может случайно показать хороший результат, а между прогонами то и дело падать. Здесь задаётся, какую долю прогонов нода должна была отвечать, чтобы её пустили в пул.'],
      ['Как работает', 'Uptime считается по той же статистике, что и таблица «Статистика доступности нод», но только за последние «За сколько прогонов считать Uptime для отбора». Пока у ноды мало проверок (меньше «Сколько проверок нужно, чтобы учитывать Uptime»), она отбирается как раньше - только по скорости.'],
      ['Пример', 'Значение 80, за последние 24 прогона нода отвечала в 15 (62%) → в пул не попадёт, даже если сейчас самая быстрая. Отвечала в 22 (92%) → проходит как обычно.'],
      ['Если нод мало', 'Нестабильные ноды - последний резерв для «Минимум нод в быстром пуле»: их добирают, только если не хватает ни быстрых, ни медленных стабильных.'],
      ['Как выбрать', '70-90 подходит большинству. Выше - пул надёжнее, но меньше. 0 - отбор только по скорости, как в старых версиях.'],
      HELP_WHEN
    ]
  },
  stable_lookback: {
    label: 'За сколько прогонов считать Uptime для отбора', unit: 'прог.', type: 'number', min: 1, max: 5000,
    hint: 'Чем меньше, тем быстрее нода, которая починилась, вернётся в пул.',
    help: [
      ['Что это', 'Сколько последних прогонов учитывать при проверке «Минимальный Uptime ноды для быстрого пула». Не путать с «Окно для расчёта Uptime» - то влияет только на таблицу доступности.'],
      ['Пример', '24 при прогоне раз в 3 часа - последние 3 суток. 8 - последние сутки: быстрее реагирует, но случайный сбой весит больше.'],
      ['Связи', 'Не может быть больше «Окно для расчёта Uptime» - статистика дальше не хранится.'],
      HELP_WHEN
    ]
  },
  stable_min_runs: {
    label: 'Сколько проверок нужно, чтобы учитывать Uptime', unit: 'прог.', type: 'number', min: 1, max: 5000,
    hint: 'Пока проверок меньше, новая нода отбирается только по скорости.',
    help: [
      ['Что это', 'Защита новых нод: пока статистики мало, Uptime ненадёжен. Если у ноды за «За сколько прогонов считать Uptime для отбора» проверок меньше этого числа, фильтр по Uptime к ней не применяется.'],
      ['Пример', '8 при прогоне раз в 3 часа - нода, появившаяся в подписке, первые сутки отбирается только по скорости.'],
      HELP_WHEN
    ]
  },
  max_tested: {
    label: 'Сколько нод проверять на скорость за прогон (максимум)', unit: 'нод', type: 'number', min: 0,
    hint: '0 = все доступные ноды. Меньше - прогон быстрее и тратит меньше трафика.',
    help: [
      ['Что это', 'Сначала все ноды подписок быстро проверяются на доступность. Из живых на скорость проверяются не больше этого числа - первые по времени ответа.'],
      ['Как работает', 'Ноды проверяются по очереди, по одной. На каждую уходит до «Максимум времени на одну ноду» и скачивается до «Объём скачивания на одну ноду».'],
      ['Пример', 'Значение 40, объём 10 МБ, время 15 сек: прогон скачает не больше 400 МБ и займёт не дольше 10 минут. При прогоне раз в 3 часа это до 3,2 ГБ трафика в сутки.'],
      ['Связи', 'Прогон может закончиться раньше - когда найдено «Остановиться, когда найдено быстрых нод». Этот параметр - верхняя граница на случай, когда быстрых нод мало.'],
      HELP_WHEN
    ]
  },
  enough: {
    label: 'Остановиться, когда найдено быстрых нод', unit: 'нод', type: 'number', min: 0, max: 100,
    hint: 'Экономит время и трафик: дальше не проверяем (0 = без ограничения). Держите не меньше размера пула.',
    help: [
      ['Что это', 'Как только столько проверенных нод оказались выше порога, прогон перестаёт скачивать через остальные. 0 отключает раннюю остановку: проверяются все кандидаты до лимита количества.'],
      ['Пример', 'Значение 20, размер пула 15: прогон найдёт 20 быстрых нод, остановится и возьмёт в пул 15 лучших из них. Значение 0 проверит всех отобранных кандидатов.'],
      ['Как выбрать', 'Не меньше «Сколько нод держать в быстром пуле», лучше немного больше - тогда в пул попадут лучшие из найденных, а не просто первые. Больше - точнее отбор, но дольше прогон.'],
      HELP_WHEN
    ]
  },
  keep_runs: {
    label: 'Хранить прогонов (0 = не ограничивать)', unit: 'шт', type: 'number', min: 0,
    hint: 'Сколько последних прогонов помнить для графиков.',
    help: [
      ['Что это', 'История прогонов для графиков на странице статистики. Старые прогоны удаляются.'],
      ['Как работает', 'Действуют оба ограничения - «прогонов» и «дней»: срабатывает то, что наступит раньше. 200 прогонов при прогоне раз в 3 часа - это 25 дней.'],
      ['Связи', 'Лишние прогоны удаляются при следующем прогоне, не сразу. На таблицу «Статистика доступности нод» не влияет - у неё свои параметры в разделе «Дополнительно».'],
      HELP_WHEN
    ]
  },
  keep_days: {
    label: 'Хранить дней (0 = не ограничивать)', unit: 'дн', type: 'number', min: 0,
    hint: 'Нельзя занулить оба ограничения сразу.',
    help: [
      ['Что это', 'Прогоны старше стольких дней удаляются из истории графиков.'],
      ['Пример', '«Прогонов» 200 и «дней» 7: хранится неделя, даже если за неделю прошло меньше 200 прогонов.'],
      HELP_WHEN
    ]
  },
  node_cap: {
    label: 'Сколько нод показывать в ленте доступности сразу (1-50)', unit: 'нод', type: 'number', min: 1, max: 50,
    hint: 'Самые стабильные. Остальные - кнопкой «Все» или через поиск.',
    help: [
      ['Что это', 'Только отображение: сколько нод лента «Доступность нод по прогонам» показывает при открытии страницы. На отбор нод не влияет.'],
      ['Как работает', 'Ноды упорядочены по аптайму за последние прогоны - сверху самые живые. Остальные показывает кнопка «Все», любую ноду можно найти поиском.'],
      ['Когда действует', 'Сразу после сохранения.']
    ]
  },
  update_channel: {
    label: 'Канал обновлений', type: 'select', dflt: 'stable',
    options: [['stable', 'Стабильный'], ['dev', 'Разработка']],
    hint: 'В канале «Разработка» выходят тестовые сборки. В них возможны ошибки.',
    help: [
      ['Что это', 'Откуда роутер берёт обновления проекта: только стабильные релизы или ещё и тестовые сборки из разработки.'],
      ['Разработка', 'Тестовые сборки выходят чаще и могут содержать ошибки. Подходят, если хотите проверить новое раньше всех.'],
      ['Возврат на стабильный', 'Переключиться обратно можно в любой момент. Если уже стоит тестовая сборка новее стабильной, роутер останется на ней до выхода следующего стабильного релиза.'],
      ['Когда действует', 'Со следующей проверки обновлений или сразу по кнопке «Проверить сейчас» выше.']
    ]
  },
  update_check_hours: {
    label: 'Частота проверки', type: 'select', dflt: 12,
    options: [[1, 'Каждый час'], [2, 'Раз в 2 часа'], [3, 'Раз в 3 часа'], [4, 'Раз в 4 часа'], [6, 'Раз в 6 часов'], [8, 'Раз в 8 часов'], [12, 'Раз в 12 часов'], [24, 'Раз в сутки']],
    hint: 'Роутер только проверяет наличие новых версий. Для установки нажмите «Обновить».',
    help: [
      ['Что это', 'Как часто роутер сам спрашивает GitHub, не вышла ли новая версия проекта. Если вышла - на вкладке «Обновления» появляется отметка и кнопка «Обновить».'],
      ['Важно', 'Ничего не устанавливается само: обновление всегда запускается только кнопкой «Обновить».'],
      ['Когда действует', 'Сразу после сохранения - расписание в cron переписывается.']
    ]
  },
  extype: {
    label: 'Не проверять ноды этих типов (через |)', type: 'text', placeholder: 'например trojan|ss',
    hint: 'Типы протоколов, которые пропускаются целиком. Пусто = пропускается только trojan.',
    help: [
      ['Что это', 'Ноды с таким протоколом (поле type в подписке) не проверяются на скорость и не попадают в быстрый пул.'],
      ['Пример', 'trojan|ss - пропустить Trojan и Shadowsocks. Другие типы: vless, vmess, hysteria2, tuic, wireguard.'],
      ['Зачем', 'Если какой-то протокол у вас не работает или работает плохо, нет смысла тратить на него время и трафик.'],
      ['Связи', 'В config.yaml у провайдера fast тоже есть exclude-type (по умолчанию trojan|ss): если убрать тип отсюда, но оставить там, ноды этого типа будут проверяться, но Mihomo всё равно не возьмёт их в «⚡ Быстрый пул». Пустое поле не отключает фильтр - тогда пропускается trojan.'],
      HELP_WHEN
    ]
  },
  size_mb: {
    label: 'Объём скачивания на одну ноду', unit: 'МБ', type: 'number', min: 1, max: 100, step: 'any',
    hint: 'Меньше 10 МБ занижает результат. Больше - точнее, но больше трафика.',
    help: [
      ['Что это', 'Сколько данных скачивается через каждую ноду для замера (файл с speed.cloudflare.com). Скорость = объём / время.'],
      ['Почему не меньше 10', 'Первые доли секунды уходят на установку соединения. На маленьком файле они занимают большую часть времени: на 3 МБ нода с реальными 12 МБ/с показывала 4,5 МБ/с.'],
      ['Трафик', 'Объём × число проверенных нод за прогон. 10 МБ × 40 нод = до 400 МБ за прогон.'],
      HELP_WHEN
    ]
  },
  dl_timeout: {
    label: 'Максимум времени на одну ноду', unit: 'сек', type: 'number', min: 1, max: 120,
    hint: 'Медленная нода не задерживает прогон дольше этого.',
    help: [
      ['Что это', 'Сколько секунд максимум ждать скачивания через одну ноду. Если не успела - засчитывается скорость, с которой она качала до обрыва.'],
      ['Пример', '10 МБ за 15 секунд - это около 5,6 Мбит/с. Нода медленнее за 15 секунд файл не докачает, но её скорость всё равно будет измерена.'],
      ['Связи', 'Самый долгий прогон ≈ это время × «Сколько нод проверять на скорость за прогон». Этим же временем ограничен замер прямого канала в начале прогона.'],
      HELP_WHEN
    ]
  },
  min_speed_mb: {
    label: 'Запасной порог (если замер канала не удался)', unit: 'Мбит/с', type: 'number', min: 0.1, max: 10000, step: 'any',
    hint: 'Используется только когда прямой замер канала не удался и «Минимальная скорость ноды» = 0.',
    help: [
      ['Что это', 'Порог скорости на крайний случай. Обычно порог считается в каждом прогоне как «доля от скорости канала», а это число не используется.'],
      ['Когда используется', 'Если в начале прогона не удалось скачать тестовый файл напрямую, без прокси (провайдер недоступен, Cloudflare заблокирован и т.п.).'],
      ['Меняется ли само', 'Да: install.sh при установке и команда mihomo-speedtest recalibrate пересчитывают его по текущей скорости канала и долям выше. Здесь его можно поправить вручную - значение продержится до следующего recalibrate или переустановки.']
    ]
  },
  stability_window: {
    label: 'Окно для расчёта Uptime в таблице', unit: 'прог.', type: 'number', min: 1, max: 5000,
    hint: 'За сколько последних прогонов считать Uptime в таблице доступности.',
    help: [
      ['Что это', 'Столбец Uptime в таблице «Статистика доступности нод» - доля прогонов, в которых нода отвечала. Этот параметр - за сколько последних прогонов считать.'],
      ['Пример', '200 прогонов при прогоне раз в 3 часа - около 25 дней. 8 - только последние сутки.'],
      ['Связи', 'Влияет только на таблицу доступности. Для отбора нод в пул Uptime считается отдельно - см. «За сколько прогонов считать Uptime для отбора».'],
      HELP_WHEN
    ]
  },
  stability_drop_after: {
    label: 'Убирать пропавшую из подписки ноду через (0 = никогда)', unit: 'прог.', type: 'number', min: 0,
    hint: 'Чистит таблицу от нод, которых больше нет в подписках.',
    help: [
      ['Что это', 'Если нода исчезла из подписки и не появляется столько прогонов подряд, её строка удаляется из таблицы «Статистика доступности нод».'],
      ['Пример', '8 - нода, пропавшая из подписки, исчезнет из таблицы через сутки (при прогоне раз в 3 часа). 0 - строки никогда не удаляются.'],
      HELP_WHEN
    ]
  }
};

var CARDS = [
  // На виду - только то, что понятно без подсказок: насколько строго отбирать
  // ноды (пресет) и сколько их держать в пуле. Остальное - в свёрнутом блоке.
  { title: 'Быстрый пул', preset: true, fields: ['fixed_min_speed_mb', 'topn'] },
  { title: 'Дополнительно', advanced: true, note: 'Редко нужные параметры. Значения по умолчанию подходят большинству.', groups: [
    { title: 'Отбор в быстрый пул', fields: ['min_ratio', 'min_floor_mb', 'min_winners', 'stable_min_uptime', 'stable_lookback'] },
    { title: 'Сколько нод проверять за прогон', fields: ['max_tested', 'enough'] },
    { title: 'История и графики', fields: ['keep_runs', 'keep_days', 'node_cap'] },
    { title: 'Прочее', fields: ['extype', 'size_mb', 'dl_timeout', 'min_speed_mb', 'stability_window', 'stability_drop_after', 'stable_min_runs'] }
  ] }
];

var RUN_STEPS = [
  ['Сбор нод', 'Раз в 3 часа (или по кнопке) роутер берёт все ноды из подписок, кроме отфильтрованных гео-фильтром и по типу.'],
  ['Проверка живости', 'Быстро проверяет, какие из них вообще отвечают.'],
  ['Порог скорости', 'Берёт «Минимальную скорость ноды», если она задана; иначе долю от скорости вашего интернета без прокси, но не ниже заданного минимума.'],
  ['Замер скорости', 'По очереди качает тестовый файл через живые ноды и останавливается, когда нашёл достаточно быстрых или проверил максимум нод.'],
  ['Сборка пула', 'Самые быстрые рабочие ноды входят в «⚡ Быстрый пул» (при заданной минимальной скорости - только не медленнее неё): обычные через fast.yaml, WG прямыми ссылками. Внутри группы Mihomo выбирает ноду с лучшим пингом.']
];

function makeFoldChevron() {
  var ns = 'http://www.w3.org/2000/svg';
  var s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('class', 'chev');
  s.setAttribute('aria-hidden', 'true');
  var p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M6 4l4 4-4 4');
  s.appendChild(p);
  return s;
}

function buildRunStepsList() {
  var ol = el('ol', 'settings-steps');
  RUN_STEPS.forEach(function (st, idx) {
    var li = el('li');
    li.appendChild(el('span', 'settings-step-n', String(idx + 1)));
    var body = el('div');
    body.appendChild(el('strong', null, st[0] + '. '));
    body.appendChild(document.createTextNode(st[1]));
    li.appendChild(body);
    ol.appendChild(li);
  });
  return ol;
}

// Короткая схема прогона: на широком экране живёт в правой колонке,
// на узком (<= 1040 px) сворачивается в <details> под формой.
function buildRunOverviewDesktop() {
  var c = card('Как устроен прогон');
  c.className = 'card settings-overview settings-desktop-guide';
  c.appendChild(buildRunStepsList());
  c.appendChild(el('p', 'hint', 'Задержите курсор на любом поле или нажмите «?» рядом с ним - появится подробное объяснение с примерами.'));
  return c;
}

function buildRunOverviewMobile() {
  var c = el('details', 'card settings-fold settings-overview settings-mobile-guide');
  var sum = el('summary');
  var sumLeft = el('span', 'sum-left');
  sumLeft.appendChild(makeFoldChevron());
  sumLeft.appendChild(el('span', null, 'Как устроен прогон'));
  sum.appendChild(sumLeft);
  sum.appendChild(el('span', 'sum-meta', '5 шагов'));
  c.appendChild(sum);
  var body = el('div', 'settings-adv-body');
  body.appendChild(buildRunStepsList());
  body.appendChild(el('p', 'hint', 'Нажмите «?» рядом с любым полем - появится подробное объяснение с примерами.'));
  c.appendChild(body);
  return c;
}

// Подробная подсказка поля: появляется, если задержать курсор на поле
// (HELP_DELAY_MS), и по кнопке «?» (закрепляется до повторного нажатия,
// клика мимо или Esc). Одновременно открыта одна.
var HELP_DELAY_MS = 600;
var openHelp = null;

function closeOpenHelp() {
  if (openHelp) { openHelp.hide(); }
}

document.addEventListener('click', function (e) {
  if (openHelp && !openHelp.wrap.contains(e.target)) { closeOpenHelp(); }
});
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { closeOpenHelp(); }
});

function attachHelp(wrap, head, name, def) {
  var pop = el('div', 'help-pop');
  pop.id = 'help-' + name;
  pop.setAttribute('role', 'tooltip');
  pop.hidden = true;
  pop.appendChild(el('div', 'help-title', def.label));
  def.help.forEach(function (part) {
    var p = el('p');
    p.appendChild(el('b', null, part[0] + '. '));
    p.appendChild(document.createTextNode(part[1]));
    pop.appendChild(p);
  });
  var q = el('button', 'help-q', '?');
  q.type = 'button';
  q.setAttribute('aria-label', 'Подробнее: ' + def.label);
  q.setAttribute('aria-expanded', 'false');
  q.setAttribute('aria-describedby', pop.id);
  head.appendChild(q);
  wrap.appendChild(pop);

  var timer = null, pinned = false;
  var api = {
    wrap: wrap,
    show: function () {
      if (openHelp && openHelp !== api) { openHelp.hide(); }
      pop.hidden = false;
      q.setAttribute('aria-expanded', 'true');
      openHelp = api;
    },
    hide: function () {
      clearTimeout(timer);
      pinned = false;
      pop.hidden = true;
      q.setAttribute('aria-expanded', 'false');
      if (openHelp === api) { openHelp = null; }
    }
  };
  wrap.addEventListener('mouseenter', function () {
    clearTimeout(timer);
    if (pop.hidden) { timer = setTimeout(api.show, HELP_DELAY_MS); }
  });
  wrap.addEventListener('mouseleave', function () {
    clearTimeout(timer);
    if (!pinned) { api.hide(); }
  });
  q.addEventListener('click', function () {
    if (pinned) { api.hide(); return; }
    api.show();
    pinned = true;
  });
}

// Экспорт: карточка «Настройки обновлений» на вкладке «Обновления»
// (stats_app_updates.js) строит свои поля тем же кодом.
// PRESETS-LOGIC-BEGIN
// «Насколько строго отбирать»: пресет задаёт два поля - долю от канала
// (min_ratio) и минимальный Uptime (stable_min_uptime). Остальное (нижняя
// граница порога, минимум нод, окно Uptime) пресеты не трогают. Значения не
// совпали ни с одним пресетом - «Свои значения» (ничего не затирается).
var STRICTNESS_PRESETS = [
  { id: 'soft', label: 'Мягко', shortLabel: 'Мягко', sub: '15% канала · Uptime 60%', min_ratio: 0.15, stable_min_uptime: 60 },
  { id: 'normal', label: 'Обычно (рекомендуется)', shortLabel: 'Обычно', rec: 'рекомендуется', sub: '25% канала · Uptime 80%', min_ratio: 0.25, stable_min_uptime: 80 },
  { id: 'strict', label: 'Строго', shortLabel: 'Строго', sub: '40% канала · Uptime 90%', min_ratio: 0.4, stable_min_uptime: 90 }
];
function numberOf(v, dflt) {
  var n = parseFloat(String(v === undefined || v === null ? '' : v).replace(',', '.'));
  return isFinite(n) ? n : dflt;
}
function presetOf(values) {
  var r = numberOf(values.min_ratio, 0.25), u = numberOf(values.stable_min_uptime, 80);
  for (var i = 0; i < STRICTNESS_PRESETS.length; i++) {
    if (STRICTNESS_PRESETS[i].min_ratio === r && STRICTNESS_PRESETS[i].stable_min_uptime === u) { return STRICTNESS_PRESETS[i].id; }
  }
  return 'custom';
}
function presetValues(id) {
  for (var i = 0; i < STRICTNESS_PRESETS.length; i++) {
    if (STRICTNESS_PRESETS[i].id === id) {
      return { min_ratio: STRICTNESS_PRESETS[i].min_ratio, stable_min_uptime: STRICTNESS_PRESETS[i].stable_min_uptime };
    }
  }
  return null;
}
// PRESETS-LOGIC-END

function presetShortLabel(id) {
  for (var i = 0; i < STRICTNESS_PRESETS.length; i++) {
    if (STRICTNESS_PRESETS[i].id === id) {
      return STRICTNESS_PRESETS[i].shortLabel || STRICTNESS_PRESETS[i].label;
    }
  }
  return 'Свои значения';
}

// Выбор строгости отбора. Сам не уходит в POST (нет name): отправляются поля
// min_ratio и stable_min_uptime из блока «Дополнительно», пресет их заполняет.
function buildPresetField(values, form, onSummaryChange) {
  var wrap = el('div', 'field');
  var head = el('div', 'field-head');
  var label = el('label', null, 'Строгость проверки и стабильности нод');
  label.id = 'label-strictness';
  head.appendChild(label);
  wrap.appendChild(head);

  var grid = el('div', 'preset-grid');
  grid.id = 'strictness';
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-labelledby', 'label-strictness');
  var btns = [];

  function field(name) { return form.querySelector('[name="' + name + '"]'); }

  function syncPresetUi(curId) {
    btns.forEach(function (b) {
      b.setAttribute('aria-pressed', b.dataset.preset === curId ? 'true' : 'false');
    });
    customPill.hidden = curId !== 'custom';
  }

  STRICTNESS_PRESETS.forEach(function (p) {
    var b = el('button', 'preset-btn');
    b.type = 'button';
    b.dataset.preset = p.id;
    var top = el('div', 'preset-top');
    top.appendChild(el('span', null, p.shortLabel || p.label));
    if (p.rec) { top.appendChild(el('span', 'preset-rec', p.rec)); }
    b.appendChild(top);
    b.appendChild(el('div', 'preset-sub', p.sub));
    b.addEventListener('click', function () {
      var v = presetValues(p.id);
      if (!v) { return; }
      var rF = field('min_ratio');
      var uF = field('stable_min_uptime');
      if (rF) { rF.value = v.min_ratio; }
      if (uF) { uF.value = v.stable_min_uptime; }
      syncPresetUi(p.id);
      if (onSummaryChange) { onSummaryChange(); }
    });
    grid.appendChild(b);
    btns.push(b);
  });
  wrap.appendChild(grid);

  var customPill = el('div', 'preset-custom-pill', 'Свои значения в «Дополнительно»');
  wrap.appendChild(customPill);

  var hint = el('p', 'hint', 'Чем строже режим, тем выше требования к Uptime и тем дольше может идти замер. Точные пороги можно изменить ниже в «Дополнительно».');
  hint.id = 'hint-strictness';
  grid.setAttribute('aria-describedby', hint.id);
  wrap.appendChild(hint);

  syncPresetUi(presetOf(values));

  // Правка точных полей вручную возвращает выбор в «Обычно / Мягко / Строго»
  // или «Свои значения».
  form.addEventListener('input', function (e) {
    if (e.target && (e.target.name === 'min_ratio' || e.target.name === 'stable_min_uptime')) {
      syncPresetUi(presetOf({
        min_ratio: field('min_ratio').value,
        stable_min_uptime: field('stable_min_uptime').value
      }));
    }
  });
  return wrap;
}

export function buildField(name, value) {
  var def = FIELD_DEFS[name];
  var wrap = el('div', 'field');
  var head = el('div', 'field-head');
  var label = el('label', null, def.label);
  label.setAttribute('for', name);
  head.appendChild(label);
  wrap.appendChild(head);
  var input;
  if (def.type === 'select') {
    input = el('select');
    def.options.forEach(function (opt) {
      var o = el('option', null, opt[1]);
      o.value = String(opt[0]);
      input.appendChild(o);
    });
  } else {
    input = el('input');
    input.type = def.type;
  }
  input.id = name;
  input.name = name;
  if (def.type === 'number') {
    if (def.min !== undefined) { input.min = def.min; }
    if (def.max !== undefined) { input.max = def.max; }
    if (def.step !== undefined) { input.step = def.step; }
  }
  if (def.placeholder) { input.placeholder = def.placeholder; }
  input.value = value === undefined || value === null ? '' : value;
  if (def.type === 'select' && !input.value) { input.value = String(def.dflt); }
  if (def.unit && def.type !== 'select') {
    var unitWrap = el('div', 'input-unit');
    unitWrap.appendChild(input);
    unitWrap.appendChild(el('span', 'unit', def.unit));
    wrap.appendChild(unitWrap);
  } else {
    wrap.appendChild(input);
  }
  if (def.hint) {
    var hint = el('p', 'hint', def.hint);
    hint.id = 'hint-' + name;
    input.setAttribute('aria-describedby', hint.id);
    wrap.appendChild(hint);
  }
  if (def.help) { attachHelp(wrap, head, name, def); }
  return wrap;
}

function buildSettingsForm(values, resetCard) {
  var form = document.createElement('form');
  // Браузерная проверка min/max не может показать ошибку в поле внутри
  // свёрнутого <details> и молча не отправляет форму - раскрываем блок.
  form.addEventListener('invalid', function (e) {
    var fold = e.target.closest && e.target.closest('details');
    if (fold) { fold.open = true; }
  }, true);

  var layout = el('div', 'settings-layout');
  var mainCol = el('div', 'settings-main');
  var asideCol = el('aside', 'settings-aside');

  var ddPreset = el('dd');
  var ddSpeed = el('dd');
  var ddPool = el('dd');
  var ddUptime = el('dd');

  function fieldVal(name, dflt) {
    var inp = form.querySelector('[name="' + name + '"]');
    if (inp) { return inp.value; }
    return values[name] !== undefined ? values[name] : dflt;
  }

  var syncSave = function () {};
  function updateSummary() {
    var mr = fieldVal('min_ratio', 0.25);
    var su = fieldVal('stable_min_uptime', 80);
    var sp = numberOf(fieldVal('fixed_min_speed_mb', 0), 0);
    var tp = numberOf(fieldVal('topn', 15), 15);
    var up = numberOf(su, 80);
    var r = numberOf(mr, 0.25);
    ddPreset.textContent = presetShortLabel(presetOf({ min_ratio: mr, stable_min_uptime: su }));
    ddSpeed.textContent = sp > 0 ? ('>= ' + sp + ' Мбит/с') : ('Авто (' + Math.round(r * 100) + '%)');
    ddPool.textContent = 'до ' + tp + ' нод';
    ddUptime.textContent = up > 0 ? ('>= ' + up + '%') : 'выкл';
    syncSave();
  }

  CARDS.forEach(function (cardDef) {
    if (cardDef.advanced) {
      // Свёрнутый блок: поля внутри <details> всё равно уходят в POST.
      var advCount = 0;
      (cardDef.groups || []).forEach(function (g) { advCount += g.fields.length; });
      var c = el('details', 'card settings-fold settings-advanced');
      var sum = el('summary');
      var sumLeft = el('span', 'sum-left');
      sumLeft.appendChild(makeFoldChevron());
      sumLeft.appendChild(el('span', null, cardDef.title));
      sum.appendChild(sumLeft);
      sum.appendChild(el('span', 'sum-meta', advCount + ' параметров · по умолчанию подходят большинству'));
      c.appendChild(sum);
      var advBody = el('div', 'settings-adv-body');
      (cardDef.groups || []).forEach(function (grp) {
        var grpWrap = el('div', 'settings-adv-group');
        if (grp.title) { grpWrap.appendChild(el('h3', 'settings-group', grp.title)); }
        var grpGrid = el('div', 'settings-adv-grid');
        grp.fields.forEach(function (name) {
          grpGrid.appendChild(buildField(name, values[name]));
        });
        grpWrap.appendChild(grpGrid);
        advBody.appendChild(grpWrap);
      });
      c.appendChild(advBody);
      mainCol.appendChild(c);
    } else {
      var mc = card(cardDef.title);
      if (cardDef.note) { mc.appendChild(el('p', 'hint', cardDef.note)); }
      if (cardDef.preset) { mc.appendChild(buildPresetField(values, form, updateSummary)); }
      var pair = el('div', 'settings-pair');
      (cardDef.fields || []).forEach(function (name) {
        pair.appendChild(buildField(name, values[name]));
      });
      mc.appendChild(pair);
      mainCol.appendChild(mc);
    }
  });

  mainCol.appendChild(buildRunOverviewMobile());
  if (resetCard) { mainCol.appendChild(resetCard); }

  var actionsBar = card('Применение');
  actionsBar.className = 'card settings-actions';
  var dl = el('dl', 'settings-summary-list');
  dl.appendChild(el('dt', null, 'Режим')); dl.appendChild(ddPreset);
  dl.appendChild(el('dt', null, 'Порог скорости')); dl.appendChild(ddSpeed);
  dl.appendChild(el('dt', null, 'Размер пула')); dl.appendChild(ddPool);
  dl.appendChild(el('dt', null, 'Мин. Uptime')); dl.appendChild(ddUptime);
  actionsBar.appendChild(dl);

  var btnCol = el('div', 'settings-aside-actions');
  var saveBtn = el('button', 'submit', 'Сохранить');
  saveBtn.type = 'submit';
  var saveRunBtn = el('button', 'submit secondary', 'Сохранить и запустить');
  saveRunBtn.type = 'submit';
  btnCol.appendChild(saveBtn);
  btnCol.appendChild(saveRunBtn);
  actionsBar.appendChild(btnCol);
  actionsBar.appendChild(el('p', 'hint', '«Сохранить» записывает параметры спидтеста. «Сохранить и запустить» сразу запускает новый прогон.'));

  asideCol.appendChild(actionsBar);
  asideCol.appendChild(buildRunOverviewDesktop());

  layout.appendChild(mainCol);
  layout.appendChild(asideCol);
  form.appendChild(layout);

  function snapshot() { return new URLSearchParams(new FormData(form)).toString(); }
  var saved = snapshot();
  var saving = false;
  syncSave = function () {
    var dis = saving || snapshot() === saved;
    saveBtn.disabled = dis;
    saveRunBtn.disabled = dis;
  };

  form.addEventListener('input', updateSummary);
  form.addEventListener('change', updateSummary);
  updateSummary();

  // Какая кнопка нажата - запоминаем по клику (событие click срабатывает
  // раньше submit), чтобы после успешного сохранения решить, звать ли
  // ещё и /api/run (кнопка "Сохранить и запустить").
  var runAfterSave = false;
  saveBtn.addEventListener('click', function () { runAfterSave = false; });
  saveRunBtn.addEventListener('click', function () { runAfterSave = true; });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (saving || snapshot() === saved) { return; }
    var alive = viewGuard();
    var shouldRun = runAfterSave;
    saving = true;
    syncSave();
    showFormMessage(form, null);
    form.querySelectorAll('.input-err').forEach(function (x) { x.classList.remove('input-err'); });
    var body = new URLSearchParams(new FormData(form));
    fetchJson('/api/settings', { method: 'POST', body: body }).then(function (resp) {
      if (!resp.ok) {
        var texts = [];
        var errs = resp.errors || {};
        Object.keys(errs).forEach(function (key) {
          texts.push(errs[key]);
          var badInput = form.querySelector('[name="' + key + '"]');
          if (badInput) {
            badInput.classList.add('input-err');
            // ошибка в свёрнутом «Дополнительно» - раскрыть, иначе её не видно
            var fold = badInput.closest && badInput.closest('details');
            if (fold) { fold.open = true; }
          }
        });
        showFormMessage(form, texts.join(' '), 'err');
        saving = false;
        syncSave();
        return;
      }
      if (!alive()) { return; }
      if (!shouldRun) {
        renderSettings('Настройки сохранены.');
        return;
      }
      return fetchJson('/api/run', { method: 'POST' }).then(function (d) {
        var msg = d.started ? 'Настройки сохранены, прогон запущен.' : 'Настройки сохранены, прогон уже шёл - новый не запускался.';
        if (alive()) { renderSettings(msg); }
      })['catch'](function (err) {
        if (alive()) { renderSettings('Настройки сохранены, но не удалось запустить прогон: ' + err.message); }
      });
    })['catch'](function (err) {
      showFormMessage(form, 'Не удалось сохранить: ' + err.message, 'err');
      saving = false;
      syncSave();
    });
  });

  return form;
}

// Полный сброс статистики: сводка прогонов, история нод-победителей и
// доступность нод (лента и таблица) (reset_node_stats() в stats_cgi.sh).
// Настройки не меняются.
function buildResetStatsCard() {
  var c = el('div', 'card settings-reset-card');
  var copy = el('div', 'settings-reset-copy');
  copy.appendChild(el('h2', null, 'Сброс статистики'));
  copy.appendChild(el('p', 'hint', 'Очищает всю статистику: историю прогонов, ленту «Доступность нод по прогонам» и таблицу «Статистика доступности нод» - они начнут копиться заново со следующего прогона. Настройки не меняются.'));
  var msg = el('p', 'hint');
  msg.hidden = true;
  copy.appendChild(msg);
  var btn = el('button', 'submit secondary danger', 'Сбросить статистику');
  btn.type = 'button';
  btn.addEventListener('click', function () {
    if (!window.confirm('Сбросить всю статистику: историю прогонов, ленту и таблицу доступности нод? Отменить сброс нельзя.')) { return; }
    btn.disabled = true;
    msg.hidden = false;
    msg.className = 'hint';
    msg.textContent = 'Сбрасываю...';
    fetchJson('/api/settings', { method: 'POST', body: new URLSearchParams({ action: 'reset_node_stats' }) }).then(function (resp) {
      if (resp.ok) {
        msg.className = 'msg-ok';
        msg.textContent = 'Статистика сброшена.';
      } else {
        var errs = resp.errors || {};
        msg.className = 'msg-err';
        msg.textContent = errs.reset || 'Не удалось сбросить статистику.';
      }
      btn.disabled = false;
    })['catch'](function (err) {
      msg.className = 'msg-err';
      msg.textContent = 'Не удалось сбросить статистику: ' + err.message;
      btn.disabled = false;
    });
  });
  c.appendChild(copy);
  c.appendChild(btn);
  return c;
}

var ACCESS_GUIDE_STEPS = [
  ['Работает через DNS Keenetic.', 'Имена .home.arpa разрешаются только на устройствах, которые используют DNS роутера.'],
  ['DHCP не изменяется.', 'Если в сегменте Home выдан сторонний DNS (например, AdGuard Home), панель покажет предупреждение.'],
  ['Короткие адреса в сети.', 'Вместо IP роутера можно открывать speedtest.home.arpa и mi.home.arpa.'],
  ['Связка с шапкой.', 'Если открыть панель по speedtest.home.arpa, кнопка Zashboard в шапке поведёт на mi.home.arpa.']
];

function buildAccessGuideSteps() {
  var list = el('ol', 'settings-steps');
  ACCESS_GUIDE_STEPS.forEach(function (item, idx) {
    var li = el('li');
    li.appendChild(el('span', 'settings-step-n', String(idx + 1)));
    var body = el('div');
    body.appendChild(el('strong', null, item[0]));
    body.appendChild(document.createTextNode(' ' + item[1]));
    li.appendChild(body);
    list.appendChild(li);
  });
  return list;
}

function buildLocalDnsPanel(options, onState) {
  var panel = el('div', 'addr-panel');
  var top = el('div');
  var head = el('div', 'addr-panel-head');
  var label = el('label', 'addr-switch-lbl');
  var input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  input.disabled = true;
  label.appendChild(input);
  var copy = el('span');
  copy.appendChild(el('span', 'addr-title', options.title));
  copy.appendChild(el('span', 'addr-domain', options.name));
  label.appendChild(copy);
  head.appendChild(label);

  var pill = el('span', 'mon-pill mon-pill-muted', 'Проверка...');
  head.appendChild(pill);
  top.appendChild(head);
  panel.appendChild(top);

  var bottom = el('div', 'addr-panel-foot');
  var status = el('p', 'addr-status', 'Проверяем DNS Keenetic...');
  var link = el('a', 'addr-link-box');
  link.target = '_blank';
  link.rel = 'noopener';
  var linkRow = el('div', 'addr-link-row');
  linkRow.hidden = true;
  linkRow.appendChild(link);
  var message = el('p', 'hint');
  message.hidden = true;
  bottom.appendChild(status);
  bottom.appendChild(linkRow);
  bottom.appendChild(message);
  panel.appendChild(bottom);

  var alive = viewGuard();

  function showState(data) {
    input.checked = !!data.enabled;
    input.disabled = false;
    if (data.enabled && data.available && data.url) {
      pill.className = 'mon-pill mon-pill-ok';
      pill.textContent = 'Включено';
      status.className = 'addr-status';
      status.textContent = options.enabledText;
      link.href = data.url;
      link.textContent = data.url + ' ↗';
      linkRow.hidden = false;
    } else {
      linkRow.hidden = true;
      if (data.enabled) {
        pill.className = 'mon-pill mon-pill-warn';
        pill.textContent = 'Недоступно';
        status.className = 'addr-status warn';
        status.textContent = 'Запись сохранена, но имя сейчас недоступно: ' + (data.reason || 'проверьте DNS Keenetic');
      } else if (data.available) {
        pill.className = 'mon-pill mon-pill-muted';
        pill.textContent = 'Выключено';
        status.className = 'addr-status';
        status.textContent = 'Имя можно включить для домашней сети.';
      } else {
        pill.className = 'mon-pill mon-pill-warn';
        pill.textContent = 'Недоступно';
        status.className = 'addr-status warn';
        status.textContent = data.reason || 'Проверьте DNS Keenetic.';
      }
    }
    if (onState) { onState(data); }
  }

  var dnsCache = readings.localDns || (readings.localDns = {});
  if (dnsCache[options.endpoint]) {
    showState(dnsCache[options.endpoint]);
  }

  fetchJson(options.endpoint).then(function (data) {
    dnsCache[options.endpoint] = data;
    if (alive()) { showState(data); }
  })['catch'](function (err) {
    if (!alive()) { return; }
    if (!dnsCache[options.endpoint]) {
      pill.className = 'mon-pill mon-pill-err';
      pill.textContent = 'Ошибка';
      status.className = 'addr-status';
      status.textContent = 'Не удалось проверить локальное имя: ' + err.message;
      if (onState) { onState(null); }
    }
  });

  input.addEventListener('change', function () {
    var requested = input.checked;
    input.disabled = true;
    message.hidden = true;
    message.textContent = '';
    fetchJson(options.endpoint, { method: 'POST', body: new URLSearchParams({ enabled: requested ? '1' : '0' }) }).then(function (data) {
      dnsCache[options.endpoint] = data;
      if (!alive()) { return; }
      showState(data);
      message.className = data.ok ? 'msg-ok' : 'msg-err';
      message.textContent = data.ok
        ? (requested ? 'Локальное имя включено.' : 'Локальное имя отключено.')
        : (data.reason || 'Не удалось изменить локальное имя.');
      message.hidden = false;
    })['catch'](function (err) {
      if (!alive()) { return; }
      input.checked = !requested;
      input.disabled = false;
      message.className = 'msg-err';
      message.textContent = 'Не удалось изменить локальное имя: ' + err.message;
      message.hidden = false;
    });
  });
  return panel;
}

export function renderSettings(justSavedMsg) {
  var alive = viewGuard();
  var cached = !justSavedMsg ? readings.speedtestSettings : null;
  var prevSig = '';

  function draw(data) {
    clearApp();
    var values = (data && data.values) || {};
    var form = buildSettingsForm(values, buildResetStatsCard());
    app.appendChild(form);
    if (justSavedMsg) { showFormMessage(form, justSavedMsg, 'ok'); }
  }

  if (cached) {
    prevSig = JSON.stringify(cached);
    draw(cached);
    showRefresh(true);
  } else {
    setLoading();
  }

  fetchJson('/api/settings').then(function (data) {
    if (!alive()) { return; }
    if (cached) { showRefresh(false); }
    readings.speedtestSettings = data;
    var nextSig = JSON.stringify(data);
    if (!cached || nextSig !== prevSig) {
      draw(data);
    }
  })['catch'](function (err) {
    if (!alive()) { return; }
    if (cached) { showRefresh(false); return; }
    if (err.message === 'not_implemented') {
      showNotYetMoved('Форма настройки ещё переезжает на новый интерфейс.');
      return;
    }
    showError('Не удалось загрузить настройки: ', err);
  });
}

// Страница «Система -> Адреса» (/settings/access): локальные имена
// панели и Zashboard в домашней сети через DNS Keenetic.
export function renderSettingsAccess() {
  clearApp();
  var layout = el('div', 'settings-layout addr-settings-layout');
  var mainCol = el('div', 'settings-main');
  var asideCol = el('aside', 'settings-aside');

  var mainCard = card('Локальные имена');
  mainCard.appendChild(el('p', 'hint', 'Короткие адреса в домашней сети через DNS Keenetic. Настройки DHCP панель не меняет.'));
  var grid = el('div', 'addr-grid');

  var summaryCard = el('section', 'card');
  var sumHead = el('div', 'addr-summary-head');
  sumHead.appendChild(el('h2', null, 'Сводка'));
  var dnsPill = el('span', 'mon-pill mon-pill-muted', 'Проверка...');
  sumHead.appendChild(dnsPill);
  summaryCard.appendChild(sumHead);

  var dl = el('dl', 'settings-summary-list');
  dl.appendChild(el('dt', null, 'Панель'));
  var ddPanel = el('dd', null, '...');
  dl.appendChild(ddPanel);
  dl.appendChild(el('dt', null, 'Zashboard'));
  var ddZash = el('dd', null, '...');
  dl.appendChild(ddZash);
  dl.appendChild(el('dt', null, 'DNS Keenetic'));
  var ddDns = el('dd', null, '...');
  dl.appendChild(ddDns);
  summaryCard.appendChild(dl);

  var states = { panel: undefined, zash: undefined };
  function syncSummary() {
    var p = states.panel;
    var z = states.zash;
    if (p) {
      ddPanel.textContent = p.enabled && p.available ? 'speedtest.home.arpa' : (p.enabled ? 'Недоступно' : 'Выключено');
      ddPanel.className = p.enabled && p.available ? 'ok' : (p.enabled ? 'warn' : '');
    } else if (p === null) {
      ddPanel.textContent = 'Ошибка';
      ddPanel.className = 'warn';
    }
    if (z) {
      ddZash.textContent = z.enabled && z.available ? 'mi.home.arpa' : (z.enabled ? 'Недоступно' : 'Выключено');
      ddZash.className = z.enabled && z.available ? 'ok' : (z.enabled ? 'warn' : '');
    } else if (z === null) {
      ddZash.textContent = 'Ошибка';
      ddZash.className = 'warn';
    }
    var known = [p, z].filter(function (x) { return x && typeof x === 'object'; });
    if (!known.length) {
      if (p === null || z === null) {
        dnsPill.className = 'mon-pill mon-pill-err';
        dnsPill.textContent = 'Ошибка';
        ddDns.textContent = 'Не проверен';
        ddDns.className = 'warn';
      }
      return;
    }
    var ready = known.some(function (x) { return !!x.available; });
    dnsPill.className = 'mon-pill ' + (ready ? 'mon-pill-ok' : 'mon-pill-warn');
    dnsPill.textContent = ready ? 'DNS готов' : 'Другой DNS';
    ddDns.textContent = ready ? 'Доступен' : 'Не используется';
    ddDns.className = ready ? 'ok' : 'warn';
  }

  grid.appendChild(buildLocalDnsPanel({
    title: 'Панель Mihomo-Speedtest',
    name: 'speedtest.home.arpa',
    endpoint: '/api/local-dns',
    enabledText: 'Имя включено. Порт взят из настройки веб-службы.'
  }, function (data) { states.panel = data; syncSummary(); }));

  grid.appendChild(buildLocalDnsPanel({
    title: 'Zashboard',
    name: 'mi.home.arpa',
    endpoint: '/api/mihomo-local-dns',
    enabledText: 'Имя включено. Zashboard доступен на порту 9090.'
  }, function (data) { states.zash = data; syncSummary(); }));

  mainCard.appendChild(grid);
  mainCol.appendChild(mainCard);

  asideCol.appendChild(summaryCard);
  var desktopGuide = el('section', 'card settings-desktop-guide');
  var guideH = el('h2', null, 'Как работают локальные имена');
  guideH.style.fontSize = '15px';
  desktopGuide.appendChild(guideH);
  desktopGuide.appendChild(buildAccessGuideSteps());
  asideCol.appendChild(desktopGuide);

  var mobileGuide = el('details', 'card settings-fold settings-mobile-guide');
  var sum = el('summary');
  var left = el('span', 'sum-left');
  left.appendChild(el('span', null, 'Как работают локальные имена'));
  sum.appendChild(left);
  sum.appendChild(el('span', 'sum-meta', '4 шага'));
  mobileGuide.appendChild(sum);
  var gBody = el('div', 'settings-adv-body');
  gBody.appendChild(buildAccessGuideSteps());
  mobileGuide.appendChild(gBody);

  layout.appendChild(mainCol);
  layout.appendChild(asideCol);
  app.appendChild(layout);
  app.appendChild(mobileGuide);
}

// Страница «Система -> Мониторинг» (/settings/monitoring): управление
// фоновой службой мониторинга и выбор профиля нагрузки воркера.
export function renderSettingsMonitoring() {
  var alive = viewGuard();
  var busyControl = false;
  var busyProfile = false;
  var busyRadar = false;
  var hasCached = !!(readings.status && readings.monSettings);
  if (!hasCached) { setLoading(); }

  var MON_STEPS = [
    ['Пассивный сбор', 'Воркер читает штатные health-check Mihomo по локальному API без лишней нагрузки на ноды.'],
    ['Проверка сервисов', 'По расписанию выбранного профиля проверяет доступность сервисов и фиксирует инциденты.'],
    ['Фоновый радар', 'Отслеживает сбои и зависания TLS на MATCH -> DIRECT, отсеивает NXDOMAIN и ищет рабочий обход.'],
    ['Бережное хранение', 'Данные буферизуются в RAM и пишутся сжатыми блоками, чтобы не изнашивать USB-флешку роутера.']
  ];

  function buildMonStepsList() {
    var ol = el('ol', 'settings-steps');
    MON_STEPS.forEach(function (st, idx) {
      var li = el('li');
      li.appendChild(el('span', 'settings-step-n', String(idx + 1)));
      var body = el('div');
      body.appendChild(el('strong', null, st[0] + '. '));
      body.appendChild(document.createTextNode(st[1]));
      li.appendChild(body);
      ol.appendChild(li);
    });
    return ol;
  }

  function draw(st, cfg, radarCfg, savedMsg) {
    clearApp();
    cfg = cfg || {};
    radarCfg = radarCfg || { enabled: false, min_failures: 3, window_s: 180 };
    var abCfg = (radarCfg && radarCfg.auto_bypass) || { enabled: false, ttl_h: 24, provider_ready: false };

    var layout = el('div', 'settings-layout mon-settings-layout');
    var mainCol = el('div', 'settings-main');
    var asideCol = el('aside', 'settings-aside mon-settings-aside');

    var curProf = cfg.profile || 'balanced';
    var profList = (cfg.profiles && cfg.profiles.length) ? cfg.profiles : [
      { id: 'eco', label: 'Эко', poll_s: 120, service_s: 900 },
      { id: 'balanced', label: 'Сбалансированный', poll_s: 60, service_s: 300 },
      { id: 'intensive', label: 'Интенсивный', poll_s: 30, service_s: 60 }
    ];
    var activeProfObj = profList.find(function (p) { return p.id === curProf; }) || profList[1];

    // 1. Профиль нагрузки воркера + DIRECT
    var profCard = card('Профиль нагрузки воркера');
    var profGrid = el('div', 'preset-grid');
    var msg = el('p', savedMsg ? 'msg-ok' : 'hint', savedMsg || '');
    if (!savedMsg) { msg.hidden = true; }
    profList.forEach(function (pr) {
      var b = el('button', 'preset-btn');
      b.type = 'button';
      b.setAttribute('aria-pressed', curProf === pr.id ? 'true' : 'false');
      var top = el('div', 'preset-top');
      top.appendChild(el('span', null, pr.label));
      if (pr.id === 'balanced') { top.appendChild(el('span', 'preset-rec', 'рекомендуется')); }
      b.appendChild(top);
      var subText = 'API ' + pr.poll_s + ' с · сервисы ' + Math.max(1, Math.round(pr.service_s / 60)) + ' мин';
      b.appendChild(el('div', 'preset-sub', subText));
      b.title = 'Опрос API каждые ' + pr.poll_s + ' с · проверка сервисов каждые ' + Math.max(1, Math.round(pr.service_s / 60)) + ' мин';
      b.addEventListener('click', function () {
        if (curProf === pr.id || busyProfile) { return; }
        busyProfile = true;
        msg.hidden = false;
        msg.className = 'hint';
        msg.textContent = 'Сохранение…';
        fetchJson('/api/v1/monitoring/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: pr.id })
        }).then(function () {
          busyProfile = false;
          if (alive()) { loadAndRender('Профиль сохранён и подхвачен воркером.'); }
        })['catch'](function (err) {
          busyProfile = false;
          if (alive()) {
            msg.hidden = false;
            msg.className = 'msg-err';
            msg.textContent = 'Не удалось сохранить профиль: ' + (err && err.message ? err.message : err);
          }
        });
      });
      profGrid.appendChild(b);
    });
    profCard.appendChild(profGrid);
    profCard.appendChild(el(
      'p',
      'hint',
      'Применяется воркером на лету без перезапуска. Чем чаще опрос, тем быстрее видны сбои и чуть выше нагрузка на CPU.'
    ));

    var directSwitchLbl = el('label', 'mon-switch-block');
    var directToggle = el('input');
    directToggle.id = 'sys-mon-check-direct';
    directToggle.type = 'checkbox';
    directToggle.setAttribute('role', 'switch');
    directToggle.checked = !!cfg.check_direct;
    directToggle.addEventListener('change', function () {
      if (busyProfile) { return; }
      busyProfile = true;
      directToggle.disabled = true;
      msg.hidden = false;
      msg.className = 'hint';
      msg.textContent = 'Сохранение…';
      var nextVal = !!directToggle.checked;
      fetchJson('/api/v1/monitoring/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ check_direct: nextVal })
      }).then(function () {
        busyProfile = false;
        directToggle.disabled = false;
        if (alive()) {
          loadAndRender(nextVal
            ? 'Проверка DIRECT-сервисов включена и подхвачена воркером.'
            : 'Проверка DIRECT-сервисов выключена.');
        }
      })['catch'](function (err) {
        busyProfile = false;
        directToggle.disabled = false;
        directToggle.checked = !nextVal;
        if (alive()) {
          msg.hidden = false;
          msg.className = 'msg-err';
          msg.textContent = 'Не удалось сохранить настройку: ' + (err && err.message ? err.message : err);
        }
      });
    });
    var directCopy = el('div', 'mon-switch-copy');
    directCopy.appendChild(el('span', 'mon-switch-title', 'Проверять сервисы на маршруте DIRECT'));
    directCopy.appendChild(el(
      'p',
      'hint',
      'Прямые HTTP-запросы с роутера по интервалу проверки сервисов (при сбое фиксируются инциденты). REJECT не проверяется.'
    ));
    directSwitchLbl.appendChild(directToggle);
    directSwitchLbl.appendChild(directCopy);
    profCard.appendChild(directSwitchLbl);
    profCard.appendChild(msg);
    mainCol.appendChild(profCard);

    // 2. Радар новых недоступных адресов (Этап А + Этап Б)
    var radCard = card();
    var radHead = el('div', 'radar-head');
    radHead.appendChild(el('h2', null, 'Радар новых недоступных адресов'));
    radHead.appendChild(el(
      'span',
      'mon-pill ' + (abCfg.provider_ready ? 'mon-pill-ok' : 'mon-pill-warn'),
      abCfg.provider_ready ? 'mst_auto_bypass подключён' : 'Нет правила в config.yaml (схема 17)'
    ));
    radCard.appendChild(radHead);
    var panels = el('div', 'radar-panels');
    radCard.appendChild(panels);

    function radarPanel(title, hint, enabled, singleField) {
      var panel = el('div', 'radar-panel');
      var headLbl = el('label', 'radar-panel-head');
      var toggle = el('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.checked = !!enabled;
      var copy = el('div', 'mon-switch-copy');
      copy.appendChild(el('span', 'mon-switch-title', title));
      copy.appendChild(el('p', 'hint', hint));
      headLbl.appendChild(toggle);
      headLbl.appendChild(copy);
      panel.appendChild(headLbl);
      var fields = el('div', singleField ? 'radar-panel-fields single' : 'radar-panel-fields');
      panel.appendChild(fields);
      panels.appendChild(panel);
      return { toggle: toggle, fields: fields };
    }

    function radarSelect(group, id, label, choices, current) {
      var field = el('div', 'radar-sys-field');
      var caption = el('label', null, label);
      caption.htmlFor = id;
      var select = el('select');
      select.id = id;
      choices.forEach(function (it) {
        var option = el('option', null, it[1]);
        option.value = String(it[0]);
        option.selected = Number(current) === it[0];
        select.appendChild(option);
      });
      field.appendChild(caption);
      field.appendChild(select);
      group.fields.appendChild(field);
      return select;
    }

    var radar = radarPanel('Фоновый радар',
      'При сбоях или зависании TLS радар проверяет новые адреса из MATCH → DIRECT и ищет обход в памяти. Не меняет config.yaml и не пишет на USB. Пропускает локальные адреса и домены .ru, .рф, .su, .by и .kz.',
      radarCfg.enabled, false);
    var bypass = radarPanel('Временный обход в «Заблок. сервисы»',
      'Только для новых доменов с вердиктом «Общий обход». Правила, которые вы вручную направили в DIRECT, сохранятся.',
      abCfg.enabled, true);
    bypass.toggle.id = 'sys-radar-ab-toggle';
    var failures = radarSelect(radar, 'sys-radar-minfail', 'Ошибок подряд',
      [[2, '2 сбоя'], [3, '3 сбоя (рекомендуется)'], [5, '5 сбоев (строже)']], radarCfg.min_failures || 3);
    var windowSize = radarSelect(radar, 'sys-radar-win', 'Окно наблюдения',
      [[120, '2 минуты'], [180, '3 минуты (рекомендуется)'], [300, '5 минут']], radarCfg.window_s || 180);
    var ttl = radarSelect(bypass, 'sys-radar-ttl', 'Срок правила (TTL)',
      [[6, '6 часов'], [24, '24 часа (рекомендуется)'], [72, '72 часа (3 дня)']], abCfg.ttl_h || 24);

    var radAct = el('div', 'radar-card-foot');
    var radSaveBtn = el('button', 'submit', 'Сохранить настройки радара');
    radSaveBtn.type = 'button';
    var radMsg = el('span', 'hint', '');
    function radarSnap() {
      return JSON.stringify([
        radar.toggle.checked,
        String(failures.value || 3),
        String(windowSize.value || 180),
        bypass.toggle.checked,
        String(ttl.value || 24)
      ]);
    }
    var savedRadar = radarSnap();
    function syncRadarSave() { radSaveBtn.disabled = busyRadar || radarSnap() === savedRadar; }
    [radar.toggle, bypass.toggle, failures, windowSize, ttl].forEach(function (ctrl) {
      ctrl.addEventListener('change', syncRadarSave);
    });
    syncRadarSave();
    radSaveBtn.addEventListener('click', function () {
      if (busyRadar || radSaveBtn.disabled) { return; }
      var submitted = radarSnap();
      busyRadar = true;
      syncRadarSave();
      radMsg.className = 'hint';
      radMsg.textContent = 'Сохранение…';
      fetchJson('/api/v1/monitoring/radar/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: radar.toggle.checked,
          min_failures: Number(failures.value || 3),
          window_s: Number(windowSize.value || 180),
          auto_bypass_enabled: bypass.toggle.checked,
          auto_bypass_ttl_h: Number(ttl.value || 24)
        })
      }).then(function (resp) {
        busyRadar = false;
        savedRadar = submitted;
        syncRadarSave();
        if (!alive()) { return; }
        if (resp && resp.radar) { readings.radarSnap = resp.radar; }
        radMsg.className = 'msg-ok';
        radMsg.textContent = 'Настройки радара сохранены и подхвачены воркером.';
      })['catch'](function (err) {
        busyRadar = false;
        syncRadarSave();
        if (alive()) {
          radMsg.className = 'msg-err';
          radMsg.textContent = 'Ошибка сохранения: ' + (err && err.message ? err.message : err);
        }
      });
    });
    radAct.appendChild(radSaveBtn);
    radAct.appendChild(radMsg);
    radCard.appendChild(radAct);
    mainCol.appendChild(radCard);

    // Мобильная свёрнутая памятка (<= 1080 px)
    var mobGuide = el('details', 'card settings-fold settings-overview settings-mobile-guide');
    var mobSum = el('summary');
    var mobLeft = el('span', 'sum-left');
    mobLeft.appendChild(makeFoldChevron());
    mobLeft.appendChild(el('span', null, 'Как работает мониторинг'));
    mobSum.appendChild(mobLeft);
    mobSum.appendChild(el('span', 'sum-meta', '4 шага'));
    mobGuide.appendChild(mobSum);
    var mobBody = el('div', 'settings-adv-body');
    mobBody.appendChild(buildMonStepsList());
    mobGuide.appendChild(mobBody);
    mainCol.appendChild(mobGuide);

    // 3. Правая липкая колонка: Служба мониторинга + Как работает
    var info = describeState(st);
    var svcCard = card();
    var titleRow = el('div', 'mon-title-row');
    titleRow.appendChild(el('h2', null, 'Служба мониторинга'));
    titleRow.appendChild(el('span', 'mon-pill ' + info.cls, info.label));
    svcCard.appendChild(titleRow);
    svcCard.appendChild(el('p', 'hint', info.detail));

    var metaDl = el('dl', 'settings-summary-list mon-status-meta');
    if (st && st.running) {
      if (st.last_success_ts != null) {
        metaDl.appendChild(el('dt', null, 'Снимок'));
        metaDl.appendChild(el('dd', null, snapshotAge(st, 0)));
      }
      if (st.rss_kib != null) {
        var mem = memoryCard(st);
        metaDl.appendChild(el('dt', null, 'Память'));
        metaDl.appendChild(el('dd', null, mem[1] + (mem[3] ? (' · ' + mem[2]) : '')));
      }
      if (st.poll_interval_s) {
        metaDl.appendChild(el('dt', null, 'Опрос API'));
        metaDl.appendChild(el('dd', null, 'раз в ' + Math.round(st.poll_interval_s) + ' с'));
      }
    }
    metaDl.appendChild(el('dt', null, 'Профиль'));
    metaDl.appendChild(el('dd', null, activeProfObj.label));
    var ddRadar = el('dd');
    function syncRadarMeta() {
      ddRadar.textContent = radar.toggle.checked
        ? (bypass.toggle.checked ? ('вкл · обход ' + (ttl.value || 24) + ' ч') : 'вкл · только поиск')
        : 'выкл';
    }
    syncRadarMeta();
    radar.toggle.addEventListener('change', syncRadarMeta);
    bypass.toggle.addEventListener('change', syncRadarMeta);
    ttl.addEventListener('change', syncRadarMeta);
    metaDl.appendChild(el('dt', null, 'Радар'));
    metaDl.appendChild(ddRadar);
    svcCard.appendChild(metaDl);

    function postControl(action) {
      if (busyControl) { return; }
      busyControl = true;
      fetchJson('/api/v1/monitoring/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: action })
      }).then(function () {
        busyControl = false;
        if (alive()) { loadAndRender(); }
      })['catch'](function (err) {
        busyControl = false;
        if (alive()) { showError('Не удалось выполнить действие мониторинга: ', err); }
      });
    }

    var svcBtns = el('div', 'mon-svc-btns');
    if (!st || !st.running) {
      var startBtn = el('button', 'submit', 'Включить мониторинг');
      startBtn.type = 'button';
      startBtn.addEventListener('click', function () { postControl('start'); });
      svcBtns.appendChild(startBtn);
    } else {
      var btnRow = el('div', 'mon-svc-btns-row');
      var pauseBtn = el('button', 'theme-btn', st.paused ? 'Продолжить' : 'Пауза');
      pauseBtn.type = 'button';
      pauseBtn.addEventListener('click', function () { postControl(st.paused ? 'resume' : 'pause'); });
      btnRow.appendChild(pauseBtn);

      var restartBtn = el('button', 'theme-btn', 'Перезапустить');
      restartBtn.type = 'button';
      restartBtn.addEventListener('click', function () { postControl('restart'); });
      btnRow.appendChild(restartBtn);
      svcBtns.appendChild(btnRow);

      var stopBtn = el('button', 'theme-btn danger', 'Остановить');
      stopBtn.type = 'button';
      stopBtn.addEventListener('click', function () { postControl('stop'); });
      svcBtns.appendChild(stopBtn);
    }
    svcCard.appendChild(svcBtns);
    asideCol.appendChild(svcCard);

    var guideCard = card('Как работает мониторинг');
    guideCard.className = 'card settings-overview settings-desktop-guide';
    guideCard.appendChild(buildMonStepsList());
    asideCol.appendChild(guideCard);

    layout.appendChild(mainCol);
    layout.appendChild(asideCol);
    app.appendChild(layout);
  }

  var prevSig = '';
  function loadAndRender(savedMsg, background) {
    if (background) { showRefresh(true); }
    Promise.all([
      fetchJson('/api/v1/monitoring/status')['catch'](function () { return null; }),
      fetchJson('/api/v1/monitoring/settings'),
      fetchJson('/api/v1/monitoring/radar')['catch'](function () { return null; })
    ]).then(function (triple) {
      if (!alive()) { return; }
      showRefresh(false);
      var st = triple[0];
      var cfg = triple[1] || {};
      var rcfg = triple[2] || readings.radarSnap || { enabled: false, min_failures: 3, window_s: 180 };
      readings.status = st;
      readings.statusTime = Date.now();
      readings.monSettings = cfg;
      if (triple[2]) { readings.radarSnap = triple[2]; }
      var nextSig = JSON.stringify([st, cfg, { e: rcfg.enabled, m: rcfg.min_failures, w: rcfg.window_s }]);
      if (!background || savedMsg || nextSig !== prevSig) {
        prevSig = nextSig;
        draw(st, cfg, rcfg, savedMsg);
      }
    })['catch'](function (err) {
      if (!alive()) { return; }
      showRefresh(false);
      if (!background) { showError('Не удалось загрузить настройки мониторинга: ', err); }
    });
  }

  if (hasCached) {
    var cachedRad = readings.radarSnap || { enabled: false, min_failures: 3, window_s: 180 };
    prevSig = JSON.stringify([readings.status, readings.monSettings, { e: cachedRad.enabled, m: cachedRad.min_failures, w: cachedRad.window_s }]);
    draw(readings.status, readings.monSettings, cachedRad);
    loadAndRender(null, true);
  } else {
    loadAndRender(null, false);
  }
}

// Страница «Система -> Уведомления» (/settings/notifications): двухколоночная
// раскладка в едином стиле с «Быстрым пулом» и «Мониторингом».
export function renderSettingsNotifications() {
  setLoading();
  var alive = viewGuard();
  var NOTIF_STEPS = [
    ['События мониторинга', 'Отправляет уведомления о сбоях и восстановлении сервисов, а также о находках радара.'],
    ['Защита от спама', 'Ограниченная очередь с подавлением повторов не засыпает чат одинаковыми сообщениями.'],
    ['Тихие часы', 'В заданный ночной интервал несрочные уведомления откладываются в утреннюю сводку.'],
    ['Безопасность', 'Токены и секреты хранятся на роутере, не возвращаются в браузер и маскируются в отчётах.']
  ];

  function buildNotifStepsList() {
    var ol = el('ol', 'settings-steps');
    NOTIF_STEPS.forEach(function (st, idx) {
      var li = el('li');
      li.appendChild(el('span', 'settings-step-n', String(idx + 1)));
      var body = el('div');
      body.appendChild(el('strong', null, st[0] + '. '));
      body.appendChild(document.createTextNode(st[1]));
      li.appendChild(body);
      ol.appendChild(li);
    });
    return ol;
  }

  function padHour(n) {
    var x = Math.max(0, Math.min(23, Number(n) || 0));
    return (x < 10 ? '0' : '') + x + ':00';
  }

  fetchJson('/api/v1/monitoring/notifications').then(function (resp) {
    if (!alive()) { return; }
    clearApp();

    var layout = el('div', 'settings-layout notif-settings-layout');
    var mainCol = el('div', 'settings-main');
    var asideCol = el('aside', 'settings-aside');

    var statusPill = el('span', 'mon-pill mon-pill-muted', 'Внешние каналы выключены');
    var ddTg = el('dd');
    var ddWh = el('dd');
    var ddQuiet = el('dd');
    var quietBadge = el('div', 'quiet-badge');
    var msgLine = el('p', 'hint', '');
    msgLine.hidden = true;

    function makeField(id, labelText, inputEl) {
      var wrap = el('div', 'notif-field');
      var lbl = el('label', null, labelText);
      lbl.htmlFor = id;
      inputEl.id = id;
      wrap.appendChild(lbl);
      wrap.appendChild(inputEl);
      return wrap;
    }

    // 1. Каналы доставки (Telegram + Webhook)
    var chCard = card('Каналы доставки');
    chCard.appendChild(el('p', 'hint', 'Внешние каналы по умолчанию выключены. Включите нужные, сохраните настройки и проверьте доставку тестовым сообщением.'));
    var chGrid = el('div', 'notif-channels');

    // Панель Telegram
    var tgPanel = el('div', 'notif-panel');
    var tgHead = el('div', 'notif-panel-head');
    var tgCheckLbl = el('label', 'notif-switch-lbl');
    var tgCheck = el('input');
    tgCheck.type = 'checkbox';
    tgCheck.setAttribute('role', 'switch');
    var tgCopy = el('div', 'mon-switch-copy');
    tgCopy.appendChild(el('span', 'mon-switch-title', 'Telegram'));
    tgCopy.appendChild(el('p', 'hint', 'Сообщения через собственного бота.'));
    tgCheckLbl.appendChild(tgCheck);
    tgCheckLbl.appendChild(tgCopy);
    tgHead.appendChild(tgCheckLbl);
    tgPanel.appendChild(tgHead);

    var tgFields = el('div', 'notif-panel-fields');
    var tgToken = el('input');
    tgToken.type = 'password';
    tgToken.autocomplete = 'new-password';
    tgToken.placeholder = '123456:ABC…';
    tgFields.appendChild(makeField('sys-notif-tg-token', 'Bot Token', tgToken));

    var tgChat = el('input');
    tgChat.type = 'text';
    tgChat.placeholder = 'например, 123456789';
    tgFields.appendChild(makeField('sys-notif-tg-chat', 'Chat ID', tgChat));
    tgPanel.appendChild(tgFields);

    var tgFoot = el('div', 'notif-panel-foot');
    var tgTestBtn = el('button', 'theme-btn', 'Тест Telegram');
    tgTestBtn.type = 'button';
    tgFoot.appendChild(tgTestBtn);
    tgPanel.appendChild(tgFoot);
    chGrid.appendChild(tgPanel);

    // Панель Webhook
    var whPanel = el('div', 'notif-panel');
    var whHead = el('div', 'notif-panel-head');
    var whCheckLbl = el('label', 'notif-switch-lbl');
    var whCheck = el('input');
    whCheck.type = 'checkbox';
    whCheck.setAttribute('role', 'switch');
    var whCopy = el('div', 'mon-switch-copy');
    whCopy.appendChild(el('span', 'mon-switch-title', 'Webhook'));
    whCopy.appendChild(el('p', 'hint', 'JSON POST на ваш HTTP-эндпоинт.'));
    whCheckLbl.appendChild(whCheck);
    whCheckLbl.appendChild(whCopy);
    whHead.appendChild(whCheckLbl);
    whPanel.appendChild(whHead);

    var whFields = el('div', 'notif-panel-fields');
    var whUrl = el('input');
    whUrl.type = 'url';
    whUrl.placeholder = 'https://example.com/webhook';
    whFields.appendChild(makeField('sys-notif-wh-url', 'URL вебхука', whUrl));

    var whSecInp = el('input');
    whSecInp.type = 'password';
    whSecInp.autocomplete = 'new-password';
    whSecInp.placeholder = 'Секретный заголовок';
    whFields.appendChild(makeField('sys-notif-wh-secret', 'X-Webhook-Secret (необязательно)', whSecInp));
    whPanel.appendChild(whFields);

    var whFoot = el('div', 'notif-panel-foot');
    var whTestBtn = el('button', 'theme-btn', 'Тест Webhook');
    whTestBtn.type = 'button';
    whFoot.appendChild(whTestBtn);
    whPanel.appendChild(whFoot);
    chGrid.appendChild(whPanel);

    chCard.appendChild(chGrid);
    mainCol.appendChild(chCard);

    // 2. Тихие часы
    var qCard = card();
    var qHead = el('div', 'quiet-head');
    var qCheckLbl = el('label', 'notif-switch-lbl');
    var qCheck = el('input');
    qCheck.type = 'checkbox';
    qCheck.setAttribute('role', 'switch');
    var qCopy = el('div', 'mon-switch-copy');
    qCopy.appendChild(el('span', 'mon-switch-title', 'Тихие часы'));
    qCopy.appendChild(el('p', 'hint', 'Откладывать несрочные уведомления в утреннюю сводку на время ночного интервала.'));
    qCheckLbl.appendChild(qCheck);
    qCheckLbl.appendChild(qCopy);
    qHead.appendChild(qCheckLbl);
    qCard.appendChild(qHead);

    var qGrid = el('div', 'quiet-grid');
    var qStart = el('input');
    qStart.type = 'number'; qStart.min = '0'; qStart.max = '23'; qStart.value = '23';
    var qStartWrap = el('div', 'notif-field');
    var qStartLbl = el('label', null, 'С часа (0-23)');
    qStartLbl.htmlFor = 'sys-notif-quiet-start';
    qStart.id = 'sys-notif-quiet-start';
    var qStartUnit = el('div', 'input-unit');
    qStartUnit.appendChild(qStart);
    qStartUnit.appendChild(el('span', 'unit', 'ч'));
    qStartWrap.appendChild(qStartLbl);
    qStartWrap.appendChild(qStartUnit);
    qGrid.appendChild(qStartWrap);

    var qEnd = el('input');
    qEnd.type = 'number'; qEnd.min = '0'; qEnd.max = '23'; qEnd.value = '7';
    var qEndWrap = el('div', 'notif-field');
    var qEndLbl = el('label', null, 'До часа (0-23)');
    qEndLbl.htmlFor = 'sys-notif-quiet-end';
    qEnd.id = 'sys-notif-quiet-end';
    var qEndUnit = el('div', 'input-unit');
    qEndUnit.appendChild(qEnd);
    qEndUnit.appendChild(el('span', 'unit', 'ч'));
    qEndWrap.appendChild(qEndLbl);
    qEndWrap.appendChild(qEndUnit);
    qGrid.appendChild(qEndWrap);

    qGrid.appendChild(quietBadge);
    qCard.appendChild(qGrid);
    mainCol.appendChild(qCard);

    // Мобильная свёрнутая памятка
    var mobGuide = el('details', 'card settings-fold settings-overview settings-mobile-guide');
    var mobSum = el('summary');
    var mobLeft = el('span', 'sum-left');
    mobLeft.appendChild(makeFoldChevron());
    mobLeft.appendChild(el('span', null, 'Как работают уведомления'));
    mobSum.appendChild(mobLeft);
    mobSum.appendChild(el('span', 'sum-meta', '4 шага'));
    mobGuide.appendChild(mobSum);
    var mobBody = el('div', 'settings-adv-body');
    mobBody.appendChild(buildNotifStepsList());
    mobGuide.appendChild(mobBody);
    mainCol.appendChild(mobGuide);

    // 3. Правая липкая колонка: Состояние, сохранение и памятка
    var asideCard = card();
    var asideTitleRow = el('div', 'mon-title-row');
    asideTitleRow.appendChild(el('h2', null, 'Уведомления'));
    asideTitleRow.appendChild(statusPill);
    asideCard.appendChild(asideTitleRow);

    var summaryDl = el('dl', 'settings-summary-list');
    summaryDl.appendChild(el('dt', null, 'Telegram')); summaryDl.appendChild(ddTg);
    summaryDl.appendChild(el('dt', null, 'Webhook')); summaryDl.appendChild(ddWh);
    summaryDl.appendChild(el('dt', null, 'Тихие часы')); summaryDl.appendChild(ddQuiet);
    asideCard.appendChild(summaryDl);

    var saveWrap = el('div', 'settings-aside-actions');
    var saveBtn = el('button', 'submit', 'Сохранить настройки');
    saveBtn.type = 'button';
    saveWrap.appendChild(saveBtn);
    asideCard.appendChild(saveWrap);
    asideCard.appendChild(el('p', 'hint', 'После сохранения настройки сразу подхватываются воркером мониторинга.'));
    asideCard.appendChild(msgLine);
    asideCol.appendChild(asideCard);

    var guideCard = card('Как работают уведомления');
    guideCard.className = 'card settings-overview settings-desktop-guide';
    guideCard.appendChild(buildNotifStepsList());
    asideCol.appendChild(guideCard);

    layout.appendChild(mainCol);
    layout.appendChild(asideCol);
    app.appendChild(layout);

    function syncSummary() {
      var activeCh = [];
      if (tgCheck.checked) { activeCh.push('Telegram'); }
      if (whCheck.checked) { activeCh.push('Webhook'); }
      statusPill.textContent = activeCh.length ? ('Активны: ' + activeCh.join(', ')) : 'Внешние каналы выключены';
      statusPill.className = 'mon-pill ' + (activeCh.length ? 'mon-pill-ok' : 'mon-pill-muted');

      var chatTrim = (tgChat.value || '').trim();
      ddTg.textContent = tgCheck.checked ? (chatTrim ? ('вкл · ' + chatTrim) : 'вкл') : 'выкл';
      ddWh.textContent = whCheck.checked ? 'вкл' : 'выкл';

      var s = Math.max(0, Math.min(23, Number(qStart.value) || 0));
      var e = Math.max(0, Math.min(23, Number(qEnd.value) || 0));
      var dur = (e - s + 24) % 24 || 24;
      var spanTxt = padHour(s) + ' - ' + padHour(e) + ' (' + dur + ' ч)';
      ddQuiet.textContent = qCheck.checked ? (padHour(s) + ' - ' + padHour(e)) : 'выкл';
      quietBadge.textContent = qCheck.checked ? ('Тихий режим: ' + spanTxt) : ('Интервал: ' + spanTxt + ' (выкл)');
      quietBadge.className = 'quiet-badge' + (qCheck.checked ? ' on' : '');
    }

    function notifSnap() {
      return JSON.stringify([
        qCheck.checked,
        String(qStart.value),
        String(qEnd.value),
        tgCheck.checked,
        tgChat.value,
        tgToken.value,
        whCheck.checked,
        whUrl.value,
        whSecInp.value
      ]);
    }
    var savedNotif = '';
    var savingNotif = false;
    function syncNotifSave() { saveBtn.disabled = savingNotif || notifSnap() === savedNotif; }

    [tgCheck, whCheck, qCheck].forEach(function (sw) {
      sw.addEventListener('change', function () { syncSummary(); syncNotifSave(); });
    });
    [tgChat, qStart, qEnd].forEach(function (inp) {
      inp.addEventListener('input', function () { syncSummary(); syncNotifSave(); });
      inp.addEventListener('change', function () { syncSummary(); syncNotifSave(); });
    });
    [tgToken, whUrl, whSecInp].forEach(function (inp) {
      inp.addEventListener('input', syncNotifSave);
      inp.addEventListener('change', syncNotifSave);
    });

    function applyNotifConfig(cfg) {
      if (!cfg) {
        syncSummary();
        savedNotif = notifSnap();
        syncNotifSave();
        return;
      }
      var qh = cfg.quiet_hours || {};
      var tg = cfg.telegram || {};
      var wh = cfg.webhook || {};
      qCheck.checked = !!qh.enabled;
      qStart.value = String(qh.start_hour !== undefined ? qh.start_hour : 23);
      qEnd.value = String(qh.end_hour !== undefined ? qh.end_hour : 7);
      tgCheck.checked = !!tg.enabled;
      tgChat.value = tg.chat_id || '';
      tgToken.value = '';
      tgToken.placeholder = tg.token_configured ? 'Токен сохранён (оставьте пустым, чтобы не менять)' : '123456:ABC…';
      whCheck.checked = !!wh.enabled;
      whUrl.value = '';
      whUrl.placeholder = wh.url_configured ? 'URL сохранён (оставьте пустым, чтобы не менять)' : 'https://example.com/webhook';
      whSecInp.value = '';
      whSecInp.placeholder = wh.secret_configured ? 'Секрет сохранён (оставьте пустым)' : 'Секретный заголовок';
      syncSummary();
      savedNotif = notifSnap();
      syncNotifSave();
    }

    applyNotifConfig(resp && resp.config);

    saveBtn.addEventListener('click', function () {
      if (savingNotif || saveBtn.disabled) { return; }
      savingNotif = true;
      syncNotifSave();
      msgLine.hidden = false;
      msgLine.className = 'hint';
      msgLine.textContent = 'Сохранение…';
      fetchJson('/api/v1/monitoring/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quiet_hours: { enabled: qCheck.checked, start_hour: Number(qStart.value), end_hour: Number(qEnd.value) },
          telegram: { enabled: tgCheck.checked, bot_token: tgToken.value, chat_id: tgChat.value },
          webhook: { enabled: whCheck.checked, url: whUrl.value, secret_header: whSecInp.value }
        })
      }).then(function (r) {
        savingNotif = false;
        if (!alive()) { return; }
        applyNotifConfig(r && r.config);
        msgLine.hidden = false;
        msgLine.className = 'msg-ok';
        msgLine.textContent = 'Настройки сохранены и подхвачены воркером.';
      })['catch'](function (err) {
        savingNotif = false;
        syncNotifSave();
        if (alive()) {
          msgLine.hidden = false;
          msgLine.className = 'msg-err';
          msgLine.textContent = 'Ошибка сохранения: ' + (err && err.message ? err.message : err);
        }
      });
    });

    function runTestChannel(ch) {
      msgLine.hidden = false;
      msgLine.className = 'hint';
      msgLine.textContent = 'Отправка тестового сообщения (' + ch + ')…';
      fetchJson('/api/v1/monitoring/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: ch, explicit_action: true })
      }).then(function (r) {
        if (!alive()) { return; }
        msgLine.hidden = false;
        msgLine.className = (r && r.ok) ? 'msg-ok' : 'msg-err';
        msgLine.textContent = (r && r.ok)
          ? ('Тест ' + ch + ' доставлен (' + (r.reason || 'OK') + ').')
          : ('Тест ' + ch + ' не доставлен: ' + ((r && r.reason) || 'проверьте настройки и сохраните их'));
      })['catch'](function (err) {
        if (alive()) {
          msgLine.hidden = false;
          msgLine.className = 'msg-err';
          msgLine.textContent = 'Ошибка теста ' + ch + ': ' + (err && err.message ? err.message : err);
        }
      });
    }
    tgTestBtn.addEventListener('click', function () { runTestChannel('telegram'); });
    whTestBtn.addEventListener('click', function () { runTestChannel('webhook'); });
  })['catch'](function (err) {
    if (alive()) { showError('Не удалось загрузить настройки уведомлений: ', err); }
  });
}
