/*
 * Kiri Nudge — напоминания из переписки.
 *
 * Как работает:
 *  1. Через «Автоматизацию чатов» Telegram присылает серверу каждое сообщение из личных чатов (это же подключение
 *     использует Echo, Telegram разрешает только одного такого бота). Nudge смотрит только на ВАШИ сообщения.
 *  2. Если вы написали что-то вроде «хорошо, договорились в 10» или «скину завтра», Nudge понимает время
 *     и ставит напоминание. В чат с ботом приходит тихое сообщение «Напомню…» с кнопкой «Отменить».
 *  3. Раз в минуту Cloudflare будит сервер (Cron Trigger), и бот присылает напоминания, которым пора.
 *  4. Можно написать боту и напрямую: «напомни завтра в 9 позвонить в банк».
 *
 * Время понимается своими правилами, без нейросети: это быстро, бесплатно и предсказуемо.
 */

const DEFAULTS = { enabled: 1, lead: 15, tz: 'Europe/Moscow', morning: 10 };

export const NUDGE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS nudges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL, chat_id INTEGER, chat_name TEXT, msg_id INTEGER,
    text TEXT, what TEXT, event_at INTEGER, due_at INTEGER NOT NULL, has_time INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending', source TEXT NOT NULL DEFAULT 'chat',
    notice_id INTEGER, created_at INTEGER, sent_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS nudges_due ON nudges (status, due_at)`,
  `CREATE INDEX IF NOT EXISTS nudges_msg ON nudges (owner_id, chat_id, msg_id)`,
  `CREATE TABLE IF NOT EXISTS nudge_prefs (owner_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
    lead INTEGER NOT NULL DEFAULT 15, tz TEXT, morning INTEGER NOT NULL DEFAULT 10)`,
];

/* ================= Разбор времени ================= */

const MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
const MONTH_RE = '(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)';
const WEEKDAYS = [
  ['воскресенье', 'воскресенья', 'воскресеньям', 'вс'],
  ['понедельник', 'понедельника', 'пн'],
  ['вторник', 'вторника', 'вт'],
  ['среду', 'среда', 'среды', 'ср'],
  ['четверг', 'четверга', 'чт'],
  ['пятницу', 'пятница', 'пятницы', 'пт'],
  ['субботу', 'суббота', 'субботы', 'сб'],
];
const NUM_WORDS = {
  одну: 1, один: 1, одна: 1, две: 2, два: 2, пару: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8,
  девять: 9, десять: 10, пятнадцать: 15, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
};
const ORDINALS = {
  первого: 1, второго: 2, третьего: 3, четвертого: 4, пятого: 5, шестого: 6, седьмого: 7, восьмого: 8,
  девятого: 9, десятого: 10, одиннадцатого: 11, двенадцатого: 12,
};
// Слова, по которым понятно, что человек о чём-то договорился или что-то пообещал.
const CUE = /договорил|договорим|давай|созвон|встрет|встреч|увидимся|буду|будем|приеду|приедем|подъеду|заеду|зайду|выйду|выезжа|напомн|напишу|позвоню|наберу|скину|пришлю|отправлю|сделаю|в силе|(^|[^а-я])ок([^а-я]|$)|окей|хорошо|ладно|жду|заберу|успею|обещаю|постараюсь|планир|запиш|забронир|приду|придем|подойду|освобожусь|перезвоню|отвечу|проверю|посмотрю|гляну|верну|отдам|оплачу|переведу|куплю|принесу|захвачу|забегу|созвонимся|договор|решим|обсудим|покажу|отпишусь|маякну|подъедем|едем|идем|пойдем|поедем|норм|подойдет|удобно|согласен|согласна|супер|отлично|точно|(^|[^а-я])го([^а-я]|$)|(^|[^а-я])идет([^а-я]|$)/;
// «Не могу в среду» — это отказ, а не договорённость.
const REFUSE = /не (могу|смогу|получится|выйдет|успею|успеваю|приду|буду)|занят|отмен|перенес/;
// После «в 10» стоит единица измерения — значит, это не время («в 10 раз», «на 5 минут», «в 3 классе»).
const NOT_TIME_AFTER = /^\s*(раз|лет|год|процент|%|руб|р\.|₽|\$|€|шт|км|кг|кило|грамм|гр|человек|чел|минут|мин|сек|этаж|класс|кв|тыс|млн|метр|м\b|см|мм|литр|градус|°|сери|сезон|дн|день|недел|месяц|числ|штук|ряд|мест|страниц|стр|пункт|глав|урок|задач|упражн)/;

const lc = s => String(s || '').toLowerCase().replace(/ё/g, 'е');
// В JS «\b» не работает с русскими буквами, поэтому границы слова проверяем сами.
const W = '(?:^|[^а-яa-z0-9])';
const WE = '(?=$|[^а-яa-z0-9])';

/* Часовой пояс: Cloudflare работает в UTC, а «в 10» — это 10 по времени владельца. */
function tzOffsetMin(tz, ms) {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 60000);
  } catch (e) { return 180; }
}
function local(ms, tz) {
  const d = new Date(ms + tzOffsetMin(tz, ms) * 60000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
}
function fromLocal(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo, d, h, mi);
  let t = guess - tzOffsetMin(tz, guess) * 60000;
  const off2 = tzOffsetMin(tz, t);
  t = guess - off2 * 60000;
  return t;
}

/**
 * Находит в тексте момент времени.
 * Возвращает { at (мс, когда событие), hasTime (названо ли время суток), relative (через N…), phrase } или null.
 * opts.strict — нужно ли слово-договорённость (для сообщений собеседникам; в чате с ботом не нужно).
 */
export function parseWhen(text, nowMs, tz, opts = {}) {
  const s = lc(text);
  if (!s.trim()) return null;
  const explicit = /напомн/.test(s);
  if (opts.strict && !explicit && (!CUE.test(s) || REFUSE.test(s))) return null;
  const morning = opts.morning ?? DEFAULTS.morning;
  const n = local(nowMs, tz);
  const found = [];

  // --- «через 15 минут», «через полчаса», «через 2 часа», «через 3 дня»
  let m = new RegExp(W + 'через\\s+(?:(\\d+(?:[.,]5)?|' + Object.keys(NUM_WORDS).join('|') + '|полтора|полторы)\\s+)?(полчаса|минут[уы]?|мин|час(?:а|ов)?|дн(?:я|ей)|день|сутки|недел[юиь]|месяц(?:а|ев)?)' + WE).exec(s);
  if (m) {
    let k = m[1] == null ? 1 : (m[1] === 'полтора' || m[1] === 'полторы') ? 1.5 : NUM_WORDS[m[1]] ?? parseFloat(m[1].replace(',', '.'));
    const u = m[2];
    if (u === 'полчаса') { k = 30; }
    const unitMin = u === 'полчаса' ? 1 : /^мин/.test(u) ? 1 : /^час/.test(u) ? 60 : /^(дн|день|сутки)/.test(u) ? 1440 : /^недел/.test(u) ? 10080 : 43200;
    if (k > 0 && k * unitMin <= 366 * 1440) {
      if (unitMin < 1440) return { at: nowMs + Math.round(k * unitMin) * 60000, hasTime: true, relative: true, phrase: m[0].trim() };
      found.push({ kind: 'days', days: Math.round(k * unitMin / 1440), phrase: m[0].trim() });
    }
  }

  // --- Время суток: «в 10», «в 10:30», «к 7 вечера», «в 18.00», «в половине восьмого», «в полдень», «вечером»
  let time = null;
  m = new RegExp(W + '(?:в|во|к|на|до|около|часов в|часам к)?\\s*(?:пол|половине)\\s*(' + Object.keys(ORDINALS).join('|') + ')' + WE).exec(s);
  if (m) time = { h: ORDINALS[m[1]] - 1, mi: 30, sure: true, phrase: m[0].trim() };
  if (!time) {
    m = new RegExp(W + '(в|к|на|до|около|часам к)?\\s*([01]?\\d|2[0-3])[:.]([0-5]\\d)' + WE + '(?:\\s*(утра|дня|вечера|ночи))?').exec(s);
    if (m && (m[1] || !/\d[.,]\d\d\s*(руб|р|₽|\$|€|%|кг|км|м|л)/.test(s.slice(m.index, m.index + m[0].length + 6)))) {
      time = { h: +m[2], mi: +m[3], part: m[4], sure: true, phrase: m[0].trim() };
    }
  }
  if (!time) {
    const re = new RegExp(W + '(в|к|на|до|около|часам к)\\s*(\\d{1,2})(?:\\s*(?:час(?:а|ов)?|ч))?(?:\\s*(утра|дня|вечера|ночи))?' + WE, 'g');
    while ((m = re.exec(s))) {
      const h = +m[2];
      const after = s.slice(m.index + m[0].length);
      if (h > 23) continue;
      if (!m[3] && NOT_TIME_AFTER.test(after)) continue;
      // «на 5» без «часов» — почти всегда не время («на 5 человек» уже отсеяли, но «на 5 баллов» и т. п.)
      if (m[1] === 'на' && !m[3] && !/час/.test(m[0])) continue;
      if (/^\s*[-–]\s*\d/.test(after) && !m[3]) continue; // «в 2-3 раза»
      time = { h, mi: 0, part: m[3], sure: !!m[3] || /час/.test(m[0]), phrase: m[0].trim() };
      break;
    }
  }
  if (!time) {
    m = new RegExp(W + '(в\\s+)?(полдень|полночь|утром|днем|вечером|ночью|с утра|к вечеру|к обеду|в обед)' + WE).exec(s);
    if (m) {
      const map = { полдень: [12, 0], полночь: [23, 59], утром: [morning, 0], 'с утра': [morning, 0], днем: [13, 0], 'в обед': [13, 0], 'к обеду': [12, 0], вечером: [19, 0], 'к вечеру': [18, 0], ночью: [23, 0] };
      const [h, mi] = map[m[2]] || map[(m[1] || '').trim() + ' ' + m[2]] || [morning, 0];
      time = { h, mi, part: null, sure: true, soft: true, phrase: m[0].trim() };
    }
  }
  if (time && time.part) {
    if ((time.part === 'дня' || time.part === 'вечера') && time.h < 12) time.h += 12;
    if (time.part === 'ночи' && time.h === 12) time.h = 0;
    if (time.part === 'утра' && time.h === 12) time.h = 0;
  }

  // --- День: сегодня / завтра / послезавтра / в пятницу / 25 декабря / 25.12
  let day = null;
  if (new RegExp(W + 'послезавтра' + WE).test(s)) day = { add: 2 };
  else if (new RegExp(W + 'завтра' + WE).test(s)) day = { add: 1 };
  else if (new RegExp(W + '(сегодня|сегодняшн)' + WE).test(s)) day = { add: 0, today: true };
  if (!day) {
    m = new RegExp(W + '(\\d{1,2})\\s+' + MONTH_RE + WE).exec(s);
    if (m) {
      const mo = MONTHS.findIndex(p => m[2].startsWith(p));
      day = { date: [+m[1], mo] };
    }
  }
  if (!day) {
    m = new RegExp(W + '([0-3]?\\d)[./]([01]?\\d)(?:[./](\\d{2,4}))?' + WE).exec(s);
    if (m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31 && !(time && time.phrase.includes(m[0].trim()))) {
      day = { date: [+m[1], +m[2] - 1, m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : null] };
    }
  }
  if (!day) {
    for (let wd = 0; wd < 7 && !day; wd++) {
      for (const w of WEEKDAYS[wd]) {
        if (w.length <= 2) continue; // «пн», «вт» слишком легко спутать с другими словами
        if (new RegExp(W + w + WE).test(s)) { day = { wd }; break; }
      }
    }
  }
  const rel = found.find(f => f.kind === 'days');
  if (!day && rel) day = { add: rel.days };

  if (!day && !time) return null;
  // «Сегодня» без часа в переписке слишком расплывчато («иду гулять сегодня»): напоминание не ставим.
  if (opts.strict && !explicit && !time && day && day.today) return null;
  // Без слова-договорённости «в 10» в одиночку слишком часто бывает не про встречу.
  if (opts.strict && !explicit && time && !time.sure && !day && !CUE.test(s)) return null;

  // Собираем дату.
  let y = n.y, mo = n.mo, d = n.d;
  let dayFixed = false;
  if (day) {
    dayFixed = true;
    if (day.add != null) d += day.add;
    else if (day.wd != null) { let diff = (day.wd - n.wd + 7) % 7; d += diff; day.sameWd = diff === 0; }
    else if (day.date) {
      [d, mo] = day.date; y = day.date[2] || n.y;
      if (!day.date[2] && Date.UTC(y, mo, d) < Date.UTC(n.y, n.mo, n.d)) y += 1;
    }
  }
  let h, mi;
  const hasTime = !!time;
  if (time) { h = time.h; mi = time.mi; } else { h = morning; mi = 0; }

  // «В 3» без «дня/ночи» — почти всегда 15:00, а не 3 ночи.
  if (time && !time.part && !time.soft && time.h >= 1 && time.h <= 6) h += 12;

  let at = fromLocal(y, mo, d, h, mi, tz);
  if (time && !time.part && !time.soft && h >= 7 && h <= 9 && at <= nowMs && (!dayFixed || day.today)) {
    // «в 8», когда утро уже прошло: скорее всего, 20:00. А «в 10» днём — это завтра в 10, а не 22:00.
    const pm = fromLocal(y, mo, d, h + 12, mi, tz);
    if (pm > nowMs) at = pm;
  }
  if (at <= nowMs) {
    if (!dayFixed) at = fromLocal(y, mo, d + 1, h, mi, tz);
    else if (day.wd != null && day.sameWd) at = fromLocal(y, mo, d + 7, h, mi, tz);
    else if (!hasTime && day.add === 0) at = nowMs + 3600 * 1000; // «сегодня» без времени, а утро уже прошло — через час
    else return null; // время в прошлом: «вчера в 10», «сегодня в 8» вечером
  }
  const phrase = [time && time.phrase, day && (rel ? rel.phrase : null)].filter(Boolean).join(' ');
  return { at, hasTime, relative: false, phrase };
}

/* Когда присылать: к встрече с точным временем — заранее (за lead минут), остальное — ровно в срок. */
function dueFor(p, prefs, explicit, nowMs) {
  if (!p.hasTime || p.relative || explicit || !prefs.lead) return p.at;
  const due = p.at - prefs.lead * 60000;
  return due > nowMs + 60000 ? due : p.at;
}

/* ================= Подписи ================= */

const WD_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MON_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
export function whenLabel(ms, tz, nowMs) {
  const a = local(ms, tz), n = local(nowMs, tz);
  const hm = `${a.h}:${String(a.mi).padStart(2, '0')}`;
  const days = Math.round((Date.UTC(a.y, a.mo, a.d) - Date.UTC(n.y, n.mo, n.d)) / 86400000);
  const dayStr = days === 0 ? 'сегодня' : days === 1 ? 'завтра' : days === 2 ? 'послезавтра'
    : `${WD_SHORT[a.wd]}, ${a.d} ${MON_SHORT[a.mo]}${a.y !== n.y ? ' ' + a.y : ''}`;
  return `${dayStr} в ${hm}`;
}
function inLabel(ms, nowMs) {
  const min = Math.round((ms - nowMs) / 60000);
  if (min <= 0) return 'сейчас';
  if (min < 60) return `через ${min} мин`;
  const h = Math.floor(min / 60), r = min % 60;
  if (h < 24) return `через ${h} ч${r ? ' ' + r + ' мин' : ''}`;
  return '';
}

/* ================= Настройки ================= */

async function getPrefs(env, owner) {
  const r = await env.DB.prepare('SELECT * FROM nudge_prefs WHERE owner_id = ?').bind(owner).first();
  return { ...DEFAULTS, ...(r || {}), tz: (r && r.tz) || DEFAULTS.tz };
}

/* ================= Создание напоминаний ================= */

async function create(env, h, owner, prefs, { chatId, chatName, msgId, text, source, p, explicit }) {
  const nowMs = Date.now();
  const due = dueFor(p, prefs, explicit, nowMs);
  if (p.at - nowMs < 2 * 60000 && !p.relative) return null; // событие через минуту — напоминать поздно
  const r = await env.DB.prepare(`INSERT INTO nudges (owner_id, chat_id, chat_name, msg_id, text, event_at, due_at, has_time, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .bind(owner, chatId ?? null, chatName || null, msgId ?? null, String(text || '').slice(0, 2000), Math.floor(p.at / 1000), Math.floor(due / 1000), p.hasTime ? 1 : 0, source, Math.floor(nowMs / 1000)).first();
  const row = { id: r.id, chat_name: chatName, text, event_at: Math.floor(p.at / 1000), due_at: Math.floor(due / 1000), has_time: p.hasTime ? 1 : 0 };
  const sent = await h.tg(env, 'sendMessage', {
    chat_id: owner, parse_mode: 'HTML', disable_notification: true,
    text: noticeText(row, prefs.tz),
    reply_markup: { inline_keyboard: [[{ text: 'Отменить', callback_data: `nz:x:${r.id}` }, { text: 'Позже на час', callback_data: `nz:p:${r.id}` }]] },
  });
  if (sent && sent.ok) await env.DB.prepare('UPDATE nudges SET notice_id = ? WHERE id = ?').bind(sent.result.message_id, r.id).run();
  return row;
}

function noticeText(row, tz, nowMs = Date.now()) {
  const ev = row.event_at * 1000, due = row.due_at * 1000;
  const whenStr = whenLabel(due, tz, nowMs);
  const evStr = row.has_time && due !== ev ? ` (встреча в ${whenLabel(ev, tz, nowMs).replace(/^.* в /, '')})` : '';
  return `<b>Напомню</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}\n${whenStr}${evStr}` + quote(row.text);
}

/* ===== Ваше сообщение в личном чате ===== */

export async function nudgeOnOwnMessage(env, h, owner, m) {
  const text = m.text || m.caption;
  if (!text || text.length > 1000) return;
  const prefs = await getPrefs(env, owner);
  if (!prefs.enabled) return;
  const p = parseWhen(text, Date.now(), prefs.tz, { strict: true, morning: prefs.morning });
  if (!p) return;
  const dup = await env.DB.prepare(`SELECT id FROM nudges WHERE owner_id = ? AND chat_id = ? AND msg_id = ?`).bind(owner, m.chat.id, m.message_id).first();
  if (dup) return;
  await create(env, h, owner, prefs, { chatId: m.chat.id, chatName: h.chatName(m.chat), msgId: m.message_id, text, source: 'chat', p, explicit: /напомн/i.test(text) });
}

/* ===== Вы изменили своё сообщение: «в 10» → «в 11» ===== */

export async function nudgeOnOwnEdit(env, h, owner, m) {
  const text = m.text || m.caption || '';
  const row = await env.DB.prepare(`SELECT * FROM nudges WHERE owner_id = ? AND chat_id = ? AND msg_id = ? AND status = 'pending'`).bind(owner, m.chat.id, m.message_id).first();
  if (!row) return nudgeOnOwnMessage(env, h, owner, m);
  const prefs = await getPrefs(env, owner);
  const p = parseWhen(text, Date.now(), prefs.tz, { strict: true, morning: prefs.morning });
  if (!p) {
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(row.id).run();
    if (row.notice_id) await h.tg(env, 'editMessageText', { chat_id: owner, message_id: row.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>: сообщение изменили, времени в нём больше нет.` + quote(text) });
    return;
  }
  const due = dueFor(p, prefs, /напомн/i.test(text), Date.now());
  await env.DB.prepare(`UPDATE nudges SET text = ?, event_at = ?, due_at = ?, has_time = ? WHERE id = ?`)
    .bind(text.slice(0, 2000), Math.floor(p.at / 1000), Math.floor(due / 1000), p.hasTime ? 1 : 0, row.id).run();
  const upd = { ...row, text, event_at: Math.floor(p.at / 1000), due_at: Math.floor(due / 1000), has_time: p.hasTime ? 1 : 0 };
  if (row.notice_id) await h.tg(env, 'editMessageText', {
    chat_id: owner, message_id: row.notice_id, parse_mode: 'HTML', text: noticeText(upd, prefs.tz).replace('<b>Напомню</b>', '<b>Напомню</b> (время изменено)'),
    reply_markup: { inline_keyboard: [[{ text: 'Отменить', callback_data: `nz:x:${row.id}` }, { text: 'Позже на час', callback_data: `nz:p:${row.id}` }]] },
  });
}

/* ===== Вы удалили своё сообщение — напоминание больше не нужно ===== */

export async function nudgeOnDeleted(env, h, owner, chatId, ids) {
  if (!ids || !ids.length) return;
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const rows = (await env.DB.prepare(`SELECT * FROM nudges WHERE owner_id = ? AND chat_id = ? AND status = 'pending' AND msg_id IN (${part.map(() => '?').join(',')})`)
      .bind(owner, chatId, ...part).all()).results;
    for (const r of rows) {
      await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(r.id).run();
      if (r.notice_id) await h.tg(env, 'editMessageText', { chat_id: owner, message_id: r.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>: сообщение удалено.` + quote(r.text) });
    }
  }
}

/* ===== Сообщение прямо боту: «напомни завтра в 9 позвонить в банк» ===== */

export async function nudgeOnBotChat(env, h, owner, m) {
  const text = m.text || '';
  if (text.startsWith('/')) return false;
  const prefs = await getPrefs(env, owner);
  const p = parseWhen(text, Date.now(), prefs.tz, { morning: prefs.morning });
  if (!p) return false;
  const row = await create(env, h, owner, prefs, { chatId: null, chatName: null, msgId: null, text, source: 'bot', p, explicit: true });
  if (!row) await h.tg(env, 'sendMessage', { chat_id: owner, text: 'Это уже прямо сейчас, напоминать поздно.' });
  return true;
}

/* ===== Кнопки под сообщениями бота ===== */

export async function nudgeCallback(env, h, cq) {
  const m = /^nz:([a-z0-9]+):(\d+)$/.exec(cq.data || '');
  if (!m) return false;
  const [, act, idStr] = m;
  const row = await env.DB.prepare('SELECT * FROM nudges WHERE id = ? AND owner_id = ?').bind(+idStr, cq.from.id).first();
  const answer = text => h.tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text });
  if (!row) { await answer('Напоминание не найдено'); return true; }
  const prefs = await getPrefs(env, cq.from.id);
  const msg = cq.message;
  const nowS = Math.floor(Date.now() / 1000);
  const edit = (text, kb) => msg && h.tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, parse_mode: 'HTML', text, reply_markup: kb ? { inline_keyboard: kb } : undefined });

  if (act === 'x') {
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(row.id).run();
    await edit(`<b>Отменено</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Отменено');
  } else if (act === 'p') {
    // «Позже на час» до срабатывания: сдвигаем и время напоминания, и время встречи.
    await env.DB.prepare(`UPDATE nudges SET due_at = due_at + 3600, event_at = event_at + 3600, status = 'pending' WHERE id = ?`).bind(row.id).run();
    const upd = { ...row, due_at: row.due_at + 3600, event_at: row.event_at + 3600 };
    await edit(noticeText(upd, prefs.tz), [[{ text: 'Отменить', callback_data: `nz:x:${row.id}` }, { text: 'Позже на час', callback_data: `nz:p:${row.id}` }]]);
    await answer('Сдвинул на час');
  } else if (act === 's10' || act === 's60' || act === 'stm') {
    // Отложить уже пришедшее напоминание.
    let due = nowS + (act === 's10' ? 600 : 3600);
    if (act === 'stm') { const n = local(Date.now(), prefs.tz); due = Math.floor(fromLocal(n.y, n.mo, n.d + 1, prefs.morning, 0, prefs.tz) / 1000); }
    await env.DB.prepare(`UPDATE nudges SET due_at = ?, status = 'pending' WHERE id = ?`).bind(due, row.id).run();
    await edit(`<b>Отложено</b> до ${whenLabel(due * 1000, prefs.tz, Date.now())}${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Отложено');
  } else if (act === 'd') {
    await env.DB.prepare(`UPDATE nudges SET status = 'done' WHERE id = ?`).bind(row.id).run();
    await edit(`<b>Готово</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Готово');
  } else await answer('');
  return true;
}

/* ===== Раз в минуту: присылаем напоминания, которым пора ===== */

export async function nudgeTick(env, h) {
  const nowS = Math.floor(Date.now() / 1000);
  const rows = (await env.DB.prepare(`SELECT * FROM nudges WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 30`).bind(nowS).all()).results;
  for (const r of rows) {
    // Захватываем запись, чтобы два одновременных запуска не прислали одно и то же дважды.
    const claim = await env.DB.prepare(`UPDATE nudges SET status = 'sending' WHERE id = ? AND status = 'pending'`).bind(r.id).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;
    const prefs = await getPrefs(env, r.owner_id);
    const ev = r.event_at * 1000;
    const late = nowS - r.due_at > 15 * 60 ? '\n<i>Напоминание пришло с опозданием.</i>' : '';
    const evLine = r.has_time ? `${whenLabel(ev, prefs.tz, Date.now())}${ev > Date.now() ? ' · ' + inLabel(ev, Date.now()) : ''}` : '';
    const text = `<b>Напоминание</b>${r.chat_name ? ' · ' + esc(r.chat_name) : ''}${evLine ? '\n' + evLine : ''}` + quote(r.text) + late;
    const res = await h.tg(env, 'sendMessage', {
      chat_id: r.owner_id, parse_mode: 'HTML', text,
      reply_markup: { inline_keyboard: [
        [{ text: 'Через 10 мин', callback_data: `nz:s10:${r.id}` }, { text: 'Через час', callback_data: `nz:s60:${r.id}` }, { text: 'Завтра', callback_data: `nz:stm:${r.id}` }],
        [{ text: 'Готово', callback_data: `nz:d:${r.id}` }],
      ] },
    });
    await env.DB.prepare(`UPDATE nudges SET status = ?, sent_at = ? WHERE id = ?`).bind(res && res.ok ? 'sent' : 'failed', nowS, r.id).run();
  }
  // Старую историю чистим.
  if (Math.random() < 0.05) await env.DB.prepare(`DELETE FROM nudges WHERE status != 'pending' AND due_at < ?`).bind(nowS - 30 * 86400).run();
}

/* ================= API для страницы Kiri → Nudge ================= */

export async function nudgeApi(req, url, env, h, user) {
  const owner = user.id;
  const path = url.pathname;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const nowS = Math.floor(Date.now() / 1000);

  if (path === '/api/nudge/state') {
    const prefs = await getPrefs(env, owner);
    const on = await env.DB.prepare('SELECT 1 FROM conns WHERE user_id = ? AND enabled = 1').bind(owner).first();
    const cols = 'id, chat_name, text, event_at, due_at, has_time, status, source, created_at';
    const upcoming = (await env.DB.prepare(`SELECT ${cols} FROM nudges WHERE owner_id = ? AND status = 'pending' ORDER BY due_at LIMIT 100`).bind(owner).all()).results;
    const recent = (await env.DB.prepare(`SELECT ${cols} FROM nudges WHERE owner_id = ? AND status != 'pending' AND created_at > ? ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 30`).bind(owner, nowS - 14 * 86400).all()).results;
    const cron = await h.getSetting(env, 'nudge_tick');
    return h.json({ prefs, connected: !!on, upcoming, recent, now: nowS, cron: cron ? Number(cron) : null });
  }
  if (path === '/api/nudge/prefs' && req.method === 'POST') {
    const cur = await getPrefs(env, owner);
    const next = {
      enabled: body.enabled == null ? cur.enabled : body.enabled ? 1 : 0,
      lead: [0, 5, 10, 15, 30, 60].includes(body.lead) ? body.lead : cur.lead,
      tz: typeof body.tz === 'string' && validTz(body.tz) ? body.tz : cur.tz,
      morning: Number.isInteger(body.morning) && body.morning >= 5 && body.morning <= 12 ? body.morning : cur.morning,
    };
    await env.DB.prepare(`INSERT INTO nudge_prefs (owner_id, enabled, lead, tz, morning) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET enabled = excluded.enabled, lead = excluded.lead, tz = excluded.tz, morning = excluded.morning`)
      .bind(owner, next.enabled, next.lead, next.tz, next.morning).run();
    return h.json({ ok: true, prefs: next });
  }
  if (path === '/api/nudge/parse' && req.method === 'POST') {
    // Проверка фразы со страницы: как Nudge поймёт сообщение в чате.
    const prefs = await getPrefs(env, owner);
    const text = String(body.text || '').slice(0, 1000);
    const strict = parseWhen(text, Date.now(), prefs.tz, { strict: true, morning: prefs.morning });
    const loose = strict || parseWhen(text, Date.now(), prefs.tz, { morning: prefs.morning });
    if (!loose) return h.json({ ok: false });
    const due = dueFor(loose, prefs, /напомн/i.test(text), Date.now());
    return h.json({ ok: true, inChat: !!strict, event: whenLabel(loose.at, prefs.tz, Date.now()), due: whenLabel(due, prefs.tz, Date.now()), hasTime: loose.hasTime, early: due !== loose.at });
  }
  if (path === '/api/nudge/add' && req.method === 'POST') {
    const prefs = await getPrefs(env, owner);
    const text = String(body.text || '').slice(0, 1000);
    const p = parseWhen(text, Date.now(), prefs.tz, { morning: prefs.morning });
    if (!p) return h.json({ error: 'no_time' }, 400);
    const row = await create(env, h, owner, prefs, { text, source: 'app', p, explicit: true });
    if (!row) return h.json({ error: 'too_soon' }, 400);
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/cancel' && req.method === 'POST') {
    const r = await env.DB.prepare(`SELECT * FROM nudges WHERE id = ? AND owner_id = ?`).bind(body.id, owner).first();
    if (!r) return h.json({ error: 'not_found' }, 404);
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(r.id).run();
    if (r.notice_id && r.status === 'pending') await h.tg(env, 'editMessageText', { chat_id: owner, message_id: r.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>${r.chat_name ? ' · ' + esc(r.chat_name) : ''}` + quote(r.text) });
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/move' && req.method === 'POST') {
    const due = Math.floor(Number(body.due_at));
    if (!due || due < nowS + 30) return h.json({ error: 'bad_time' }, 400);
    await env.DB.prepare(`UPDATE nudges SET due_at = ?, status = 'pending' WHERE id = ? AND owner_id = ?`).bind(due, body.id, owner).run();
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/delete' && req.method === 'POST') {
    if (body.all) await env.DB.prepare(`DELETE FROM nudges WHERE owner_id = ? AND status != 'pending'`).bind(owner).run();
    else await env.DB.prepare(`DELETE FROM nudges WHERE id = ? AND owner_id = ? AND status != 'pending'`).bind(body.id, owner).run();
    return h.json({ ok: true });
  }
  return h.json({ error: 'not_found' }, 404);
}

function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
function esc(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function quote(s) { return s ? `\n<blockquote>${esc(s.length > 1500 ? s.slice(0, 1500) + '…' : s)}</blockquote>` : ''; }
