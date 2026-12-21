/*
 * Kiri Echo — сервер бота (Cloudflare Worker).
 *
 * Что делает:
 *  1. Telegram Business присылает сюда копию каждого сообщения из личных чатов владельца.
 *     Мы сохраняем сообщения собеседников в базу D1 (это SQLite-база Cloudflare).
 *  2. Когда собеседник удаляет или меняет сообщение, Telegram сообщает только номер сообщения.
 *     Мы находим сохранённую копию и присылаем её владельцу в чат с ботом.
 *  3. Если владелец ответит на исчезающее фото или видео, бот сохранит его и пришлёт.
 *  4. Отдаёт архив мини-приложению Kiri → Echo (адреса /api/...).
 *
 * Нужно в настройках воркера:
 *  - секрет BOT_TOKEN — токен бота из @BotFather;
 *  - привязка D1 с именем DB;
 *  - необязательно: переменная OWNER_ID — ваш числовой ID в Telegram. Тогда бот работает только с вами.
 * Таблицы создаются сами при первом запуске, а бот подключается к серверу при первом открытии его адреса.
 *
 * Здесь же живёт Nudge (файл nudge.js): напоминания из переписки. Telegram разрешает подключить
 * в «Автоматизацию чатов» только одного бота, поэтому Echo и Nudge получают сообщения через одно подключение.
 * Раз в минуту Cloudflare будит сервер (Cron Trigger в wrangler.jsonc), и Nudge присылает напоминания.
 */

import { NUDGE_SCHEMA, nudgeOnOwnMessage, nudgeOnOwnEdit, nudgeOnDeleted, nudgeOnBotChat, nudgeCallback, nudgeTick, nudgeApi } from './nudge.js';

const KEEP_DAYS = 30; // обычные сообщения храним 30 дней; удалённые, изменённые и исчезающие — пока не удалите сами

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));
    try {
      if (!env.BOT_TOKEN) return page('Не задан секрет BOT_TOKEN. Добавьте его в Settings → Variables and Secrets.', 500);
      if (!env.DB) return page('Не подключена база. Добавьте привязку D1 с именем DB в Settings → Bindings.', 500);
      await ensureSchema(env);
      if (url.pathname !== '/webhook') await ensureWebhook(url.origin, env);

      if (url.pathname === '/webhook' && req.method === 'POST') {
        // Заодно проверяем напоминания: на случай, если будильник Cloudflare ещё не включился.
        ctx.waitUntil(safe('nudge tick', () => nudgeTick(env, H)));
        return await webhook(req, env);
      }
      if (url.pathname === '/setup') return await setup(url, env);
      if (url.pathname.startsWith('/api/')) return withCors(await api(req, url, env));
      return await setup(url, env);
    } catch (e) {
      console.log('error', e && e.stack || e);
      const body = { error: String(e && e.message || e) };
      return url.pathname.startsWith('/api/') ? withCors(json(body, 500)) : page('Ошибка: ' + body.error, 500);
    }
  },
  // Будильник Cloudflare: раз в минуту присылаем напоминания, которым пора.
  async scheduled(event, env, ctx) {
    if (!env.BOT_TOKEN || !env.DB) return;
    await ensureSchema(env);
    await setSetting(env, 'nudge_tick', now());
    await nudgeTick(env, H);
  },
};

// То, что нужно модулю Nudge от сервера.
const H = { tg: (...a) => tg(...a), json: (...a) => json(...a), chatName: c => chatName(c), getSetting: (...a) => getSetting(...a) };
// Ошибка в Nudge не должна ломать Echo.
async function safe(what, fn) { try { return await fn(); } catch (e) { console.log(what + ' failed', e && e.stack || e); } }

/* ================= База ================= */

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS conns (id TEXT PRIMARY KEY, user_id INTEGER, enabled INTEGER, date INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS msgs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL,
      chat_name TEXT, from_name TEXT,
      text TEXT, old_text TEXT, media TEXT, file_id TEXT,
      date INTEGER, status TEXT NOT NULL DEFAULT 'normal', changed_at INTEGER,
      UNIQUE (owner_id, chat_id, msg_id))`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS msgs_list ON msgs (owner_id, status, changed_at)`),
    // Близкие, которых владелец пригласил. У каждого свой архив: сообщения хранятся по owner_id.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS members (user_id INTEGER PRIMARY KEY, name TEXT, added_at INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_at INTEGER, used_by INTEGER, used_at INTEGER)`),
    // Настройки уведомлений: общий режим и правила для отдельных людей. У каждого свои.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS prefs (owner_id INTEGER PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'all')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rules (owner_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, chat_name TEXT, rule TEXT NOT NULL, PRIMARY KEY (owner_id, chat_id))`),
    ...NUDGE_SCHEMA.map(q => env.DB.prepare(q)),
  ]);
  // Новая колонка: 1 — сообщение владельца (нужно для контекста). В старой базе её нет, добавляем один раз.
  try { await env.DB.prepare(`ALTER TABLE msgs ADD COLUMN from_me INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) { /* уже есть */ }
  schemaReady = true;
}

async function getSetting(env, k) {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k = ?').bind(k).first();
  return r ? r.v : null;
}
async function setSetting(env, k, v) {
  await env.DB.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, String(v)).run();
}
// Владелец бота: из настройки OWNER_ID, если она задана, иначе тот, кто первым подключил бота.
async function getOwner(env) {
  if (env.OWNER_ID && Number(env.OWNER_ID)) return Number(env.OWNER_ID);
  return Number(await getSetting(env, 'owner_id')) || null;
}
// Кому можно пользоваться ботом: владельцу и приглашённым.
async function isAllowed(env, userId) {
  if (!userId) return false;
  if (userId === await getOwner(env)) return true;
  return !!(await env.DB.prepare('SELECT 1 FROM members WHERE user_id = ?').bind(userId).first());
}
const INVITE_TTL = 24 * 3600; // приглашение действует сутки и только один раз
const MAX_MEMBERS = 10;

// Подключение по его номеру. Если сервер его не знает (например, Telegram прислал сигнал о подключении,
// когда сервер ещё не работал), спрашиваем у Telegram и записываем.
async function getConn(env, id) {
  if (!id) return null;
  const row = await env.DB.prepare('SELECT * FROM conns WHERE id = ?').bind(id).first();
  if (row) return row;
  const r = await tg(env, 'getBusinessConnection', { business_connection_id: id });
  if (!r.ok) return null;
  await onConnection(r.result, env);
  return env.DB.prepare('SELECT * FROM conns WHERE id = ?').bind(id).first();
}
async function getRow(env, owner, chat, msgId) {
  return env.DB.prepare('SELECT * FROM msgs WHERE owner_id = ? AND chat_id = ? AND msg_id = ?').bind(owner, chat, msgId).first();
}

/* ================= Telegram ================= */

async function tg(env, method, body) {
  const base = env.TG_API || 'https://api.telegram.org';
  const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({ ok: false, description: 'bad response' }));
  if (!j.ok) console.log('telegram error', method, j.description);
  return j;
}

// Секрет, по которому мы узнаём, что запрос на /webhook пришёл именно от Telegram.
async function webhookSecret(env) {
  const d = await crypto.subtle.digest('SHA-256', enc('kiri-echo:' + env.BOT_TOKEN));
  return hex(d).slice(0, 48);
}

// Сообщаем Telegram, куда присылать сообщения. Делается само при первом открытии адреса сервера
// и повторяется, только если адрес сервера сменился.
let hookChecked = false;
const HOOK_VERSION = 'v2 '; // меняется, когда нужно заново отправить Telegram настройки вебхука
async function ensureWebhook(origin, env, force) {
  if (hookChecked && !force) return true;
  if (!force && await getSetting(env, 'hook_url') === HOOK_VERSION + `${origin}/webhook`) { hookChecked = true; return true; }
  const me = await tg(env, 'getMe');
  if (!me.ok) return me;
  await setSetting(env, 'bot_username', me.result.username);
  const hook = await tg(env, 'setWebhook', {
    url: `${origin}/webhook`,
    secret_token: await webhookSecret(env),
    allowed_updates: [], // пустой список = все обычные типы событий, включая новые, если Telegram их добавит
  });
  if (!hook.ok) return hook;
  await setSetting(env, 'hook_url', HOOK_VERSION + `${origin}/webhook`);
  await setSetting(env, 'origin', origin);
  hookChecked = true;
  return true;
}

async function setup(url, env) {
  const me = await tg(env, 'getMe');
  if (!me.ok) return page('Telegram не принял токен. Проверьте секрет BOT_TOKEN: ' + (me.description || ''), 500);
  const hook = await ensureWebhook(url.origin, env, url.pathname === '/setup');
  if (hook !== true) return page('Не удалось подключить сервер к боту: ' + (hook.description || ''), 500);
  const lines = [
    `Готово. Бот @${me.result.username} подключён к этому серверу.`,
    '',
    me.result.can_connect_to_business
      ? 'Бизнес-режим у бота включён.'
      : 'ВНИМАНИЕ: у бота выключен бизнес-режим. Откройте @BotFather → ваш бот → Bot Settings → Business Mode → Turn on.',
    '',
    `Адрес сервера для Kiri → Echo: ${url.origin}`,
  ];
  return page(lines.join('\n'));
}

async function webhook(req, env) {
  if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await webhookSecret(env)) return new Response('forbidden', { status: 403 });
  const u = await req.json();
  const kind = Object.keys(u).find(k => k !== 'update_id') || '?';
  try {
    await setSetting(env, 'last_update', JSON.stringify({ kind, at: now() }));
    if (u.business_connection) await onConnection(u.business_connection, env);
    else if (u.business_message) await onMessage(u.business_message, env);
    else if (u.edited_business_message) await onEdited(u.edited_business_message, env);
    else if (u.deleted_business_messages) await onDeleted(u.deleted_business_messages, env);
    else if (u.message) await onBotChat(u.message, env);
    else if (u.callback_query) await safe('nudge button', () => nudgeCallback(env, H, u.callback_query));
    else await setSetting(env, 'last_unknown', JSON.stringify({ kind, at: now() }));
    if (Math.random() < 0.02) await cleanup(env);
  } catch (e) {
    // Отвечаем Telegram «принято» даже при ошибке, иначе он будет присылать то же самое снова и снова.
    console.log('update failed', e && e.stack || e);
  }
  return new Response('ok');
}

/* ===== Подключение бота (Настройки → Автоматизация чатов) ===== */

async function onConnection(c, env) {
  const owner = await getOwner(env);
  if (owner && !(await isAllowed(env, c.user.id))) {
    // Бот личный: чужое подключение помечаем как заблокированное (enabled = -1), его сообщения не сохраняем.
    await env.DB.prepare('INSERT INTO conns (id, user_id, enabled, date) VALUES (?, ?, -1, ?) ON CONFLICT(id) DO UPDATE SET enabled = -1')
      .bind(c.id, c.user.id, c.date || now()).run();
    if (c.is_enabled) await tg(env, 'sendMessage', { chat_id: c.user_chat_id, text: 'Этот бот личный. Подключиться можно только по приглашению владельца. Отключите бота в Настройки → Автоматизация чатов.' });
    return;
  }
  if (!owner) await setSetting(env, 'owner_id', c.user.id);
  await env.DB.prepare('INSERT INTO conns (id, user_id, enabled, date) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, date = excluded.date')
    .bind(c.id, c.user.id, c.is_enabled ? 1 : 0, c.date || now()).run();
  const text = c.is_enabled
    ? '<b>Echo подключён.</b>\nТеперь я сохраняю сообщения из ваших личных чатов. Если собеседник удалит или изменит сообщение, я пришлю его сюда.\n\n'
      + '<b>Исчезающие фото и видео.</b> Ответьте на такое сообщение (свайп влево, можно не открывая), и я пришлю его копию.\n\n'
      + 'Архив: Kiri → Echo. Адрес сервера, который он попросит (нажмите, чтобы скопировать):\n'
      + `<code>${esc(await getSetting(env, 'origin') || '')}</code>`
    : '<b>Echo отключён.</b> Новые сообщения больше не сохраняются. Архив остался, его можно очистить в Kiri → Echo.';
  await tg(env, 'sendMessage', { chat_id: c.user_chat_id, text, parse_mode: 'HTML' });
}

/* ===== Новое сообщение в личном чате ===== */

async function onMessage(m, env) {
  const conn = await getConn(env, m.business_connection_id);
  if (!conn || conn.enabled !== 1) return;
  const owner = conn.user_id;
  const mine = !!(m.from && m.from.id === owner);
  if (mine) await safe('nudge message', () => nudgeOnOwnMessage(env, H, owner, m)); // Nudge: «договорились в 10»

  if (mine) {
    // Владелец ответил на сообщение собеседника с медиа, которого у нас нет. Обычно это исчезающее фото или видео:
    // такие сообщения не приходят боту сами по себе, но приходят вложенными в ответ.
    // Копию присылаем всегда, даже в тихом режиме: владелец сам об этом попросил, ответив на сообщение.
    const r = m.reply_to_message;
    if (r && r.from && r.from.id !== owner) {
      const [type, fileId] = mediaOf(r);
      const have = fileId ? await getRow(env, owner, m.chat.id, r.message_id) : null;
      if (fileId && !(have && have.file_id)) {
        await saveMessage(env, owner, r, m.chat, 'onetime', false);
        await sendMedia(env, owner, type, fileId, `<b>Исчезающее</b> · ${esc(chatName(m.chat))}` + quote(textOf(r)));
      }
    }
  }
  if ((await getRule(env, owner, m.chat.id)) === 'ignore') return; // с этим человеком переписку не сохраняем
  // Свои сообщения тоже храним: они нужны, чтобы показать удалённое в контексте разговора.
  await saveMessage(env, owner, m, m.chat, 'normal', mine);
}

async function saveMessage(env, owner, m, chat, status, mine) {
  const [type, fileId] = mediaOf(m);
  const changed = status === 'normal' ? null : now();
  await env.DB.prepare(`INSERT INTO msgs (owner_id, chat_id, msg_id, chat_name, from_name, text, media, file_id, date, status, changed_at, from_me)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_id, chat_id, msg_id) DO UPDATE SET
        media = excluded.media, file_id = excluded.file_id,
        status = CASE WHEN msgs.status = 'normal' THEN excluded.status ELSE msgs.status END,
        changed_at = COALESCE(msgs.changed_at, excluded.changed_at)`)
    .bind(owner, chat.id, m.message_id, chatName(chat), personName(m.from), textOf(m), type, fileId, m.date || now(), status, changed, mine ? 1 : 0).run();
}

/* ===== Настройки уведомлений ===== */
// Правило для человека: 'normal' — как обычно, 'important' — важный, 'silent' — без уведомлений, 'ignore' — не сохранять.
async function getRule(env, owner, chatId) {
  const r = await env.DB.prepare('SELECT rule FROM rules WHERE owner_id = ? AND chat_id = ?').bind(owner, chatId).first();
  return r ? r.rule : 'normal';
}
// Режим: 'all' — обо всех, 'important' — только о важных, 'quiet' — без уведомлений, только архив.
async function getMode(env, owner) {
  const r = await env.DB.prepare('SELECT mode FROM prefs WHERE owner_id = ?').bind(owner).first();
  return r ? r.mode : 'all';
}
async function shouldNotify(env, owner, chatId) {
  const rule = await getRule(env, owner, chatId);
  if (rule === 'ignore' || rule === 'silent') return false;
  const mode = await getMode(env, owner);
  if (mode === 'quiet') return false;
  if (mode === 'important') return rule === 'important';
  return true;
}

/* ===== Собеседник изменил сообщение ===== */

async function onEdited(m, env) {
  const conn = await getConn(env, m.business_connection_id);
  if (!conn || conn.enabled !== 1) return;
  const owner = conn.user_id;
  if (m.from && m.from.id === owner) await safe('nudge edit', () => nudgeOnOwnEdit(env, H, owner, m)); // Nudge: «в 10» → «в 11»
  if ((await getRule(env, owner, m.chat.id)) === 'ignore') return;
  const mine = !!(m.from && m.from.id === owner);
  const row = await getRow(env, owner, m.chat.id, m.message_id);
  if (!row) { await saveMessage(env, owner, m, m.chat, 'normal', mine); return; } // оригинал пришёл до подключения бота: сравнить не с чем
  const newText = textOf(m);
  if (newText === row.text) return;
  const [type, fileId] = mediaOf(m);
  if (mine) {
    // Свои правки просто запоминаем, без уведомлений: так контекст показывает актуальный текст.
    await env.DB.prepare('UPDATE msgs SET text = ?, media = COALESCE(?, media), file_id = COALESCE(?, file_id) WHERE id = ?').bind(newText, type, fileId, row.id).run();
    return;
  }
  await env.DB.prepare(`UPDATE msgs SET old_text = COALESCE(old_text, text), text = ?, media = COALESCE(?, media), file_id = COALESCE(?, file_id),
      status = CASE WHEN status = 'deleted' THEN status ELSE 'edited' END, changed_at = ? WHERE id = ?`)
    .bind(newText, type, fileId, now(), row.id).run();
  if (!(await shouldNotify(env, owner, m.chat.id))) return;
  await tg(env, 'sendMessage', {
    chat_id: owner, parse_mode: 'HTML',
    text: cut(`<b>Изменено</b> · ${esc(row.chat_name)}\nБыло:${quote(row.text) || ' —'}\nСтало:${quote(newText) || ' —'}`, 4000),
  });
}

/* ===== Собеседник удалил сообщения ===== */

async function onDeleted(d, env) {
  const conn = await getConn(env, d.business_connection_id);
  if (!conn || conn.enabled !== 1) return;
  const owner = conn.user_id;
  const ids = d.message_ids || [];
  await safe('nudge delete', () => nudgeOnDeleted(env, H, owner, d.chat.id, ids)); // Nudge: сообщение удалено — напоминание не нужно
  const rows = [];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const q = `SELECT * FROM msgs WHERE owner_id = ? AND chat_id = ? AND msg_id IN (${part.map(() => '?').join(',')}) AND status != 'deleted' ORDER BY msg_id`;
    const res = await env.DB.prepare(q).bind(owner, d.chat.id, ...part).all();
    rows.push(...res.results);
  }
  // Свои удалённые сообщения просто забываем: уведомлять о них незачем.
  const own = rows.filter(r => r.from_me);
  if (own.length) await env.DB.batch(own.map(r => env.DB.prepare('DELETE FROM msgs WHERE id = ?').bind(r.id)));
  const theirs = rows.filter(r => !r.from_me);
  if (!theirs.length) return; // этих сообщений у нас нет: они пришли до подключения бота

  const t = now();
  await env.DB.batch(theirs.map(r => env.DB.prepare(`UPDATE msgs SET status = 'deleted', changed_at = ? WHERE id = ?`).bind(t, r.id)));
  if (!(await shouldNotify(env, owner, d.chat.id))) return;

  const who = esc(theirs[0].chat_name || chatName(d.chat));
  const texts = theirs.filter(r => !r.file_id && r.text);
  const files = theirs.filter(r => r.file_id);
  if (texts.length) {
    const head = `<b>Удалено</b> · ${who}` + (texts.length > 1 ? ` · ${texts.length} сообщ.` : '');
    let body = head;
    for (const r of texts) {
      const piece = quote(r.text);
      if ((body + piece).length > 3900) { await tg(env, 'sendMessage', { chat_id: owner, parse_mode: 'HTML', text: body }); body = head; }
      body += piece;
    }
    await tg(env, 'sendMessage', { chat_id: owner, parse_mode: 'HTML', text: body });
  }
  for (const r of files.slice(0, 10)) await sendMedia(env, owner, r.media, r.file_id, `<b>Удалено</b> · ${who}` + quote(r.text));
  if (files.length > 10) await tg(env, 'sendMessage', { chat_id: owner, text: `И ещё ${files.length - 10} вложений. Они в архиве: Kiri → Echo.` });
}

/* ===== Приглашения ===== */

async function acceptInvite(env, m, code) {
  const reply = text => tg(env, 'sendMessage', { chat_id: m.chat.id, text, parse_mode: 'HTML' });
  const user = m.from;
  if (await isAllowed(env, user.id)) return reply('У вас уже есть доступ к Echo. Подключение: Настройки → Автоматизация чатов → этот бот.');
  const inv = await env.DB.prepare('SELECT * FROM invites WHERE code = ?').bind(code).first();
  if (!inv || inv.used_by || now() - inv.created_at > INVITE_TTL) return reply('Это приглашение недействительно: его уже использовали или прошли сутки. Попросите новое.');
  const count = (await env.DB.prepare('SELECT COUNT(*) AS n FROM members').first()).n;
  if (count >= MAX_MEMBERS) return reply('Мест больше нет. Попросите владельца освободить место.');
  const name = personName(user) || 'Без имени';
  await env.DB.batch([
    env.DB.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?').bind(user.id, now(), code),
    env.DB.prepare('INSERT INTO members (user_id, name, added_at) VALUES (?, ?, ?)').bind(user.id, name, now()),
    // Если человек уже добавлял бота до приглашения, его подключение было отклонено. Забываем его:
    // при следующем сообщении сервер спросит Telegram заново и подключит уже как своего.
    env.DB.prepare('DELETE FROM conns WHERE user_id = ? AND enabled = -1').bind(user.id),
  ]);
  await reply('<b>Приглашение принято.</b> Теперь Echo будет сохранять удалённые и изменённые сообщения из ваших личных чатов. '
    + 'Ваш архив видите только вы.\n\n'
    + '<b>Осталось:</b>\n1. Обновите Телеграм до последней версии.\n2. Настройки → <b>Автоматизация чатов</b> → добавьте этого бота. '
    + 'Если он там уже есть, удалите и добавьте заново.\n3. Я пришлю «Echo подключён» и адрес для архива в Kiri → Echo.');
  const owner = await getOwner(env);
  if (owner) await tg(env, 'sendMessage', { chat_id: owner, parse_mode: 'HTML', text: `${esc(name)} принял(а) приглашение в Echo.` });
}

/* ===== Сообщения боту в его собственном чате ===== */

async function onBotChat(m, env) {
  if (!m.chat || m.chat.type !== 'private' || !m.text) return;
  const owner = await getOwner(env);
  const invite = /^\/start\s+inv_([A-Za-z0-9]+)/.exec(m.text);
  if (invite) return acceptInvite(env, m, invite[1]);
  if (owner && await isAllowed(env, m.from.id) && await safe('nudge bot chat', () => nudgeOnBotChat(env, H, m.from.id, m))) return;
  let text;
  if (owner && await isAllowed(env, m.from.id)) {
    const on = await env.DB.prepare('SELECT 1 FROM conns WHERE user_id = ? AND enabled = 1').bind(m.from.id).first();
    text = (on ? 'Echo работает и сохраняет ваши личные чаты. Архив: Kiri → Echo.' : 'Echo сейчас отключён. Чтобы включить, добавьте меня в Настройки → Автоматизация чатов.')
      + `\n\nАдрес сервера для Kiri → Echo (нажмите, чтобы скопировать):\n<code>${esc(await getSetting(env, 'origin') || '')}</code>`;
  } else if (owner) {
    text = 'Этот бот личный. Подключиться можно только по приглашению владельца.';
  } else {
    text = 'Echo сохраняет удалённые, изменённые и исчезающие сообщения из ваших личных чатов.\n\n'
      + 'Как включить: Настройки → Автоматизация чатов → добавьте этого бота.';
  }
  await tg(env, 'sendMessage', { chat_id: m.chat.id, text, parse_mode: 'HTML' });
}

async function sendMedia(env, chatId, type, fileId, caption) {
  const method = { photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation', voice: 'sendVoice', video_note: 'sendVideoNote', audio: 'sendAudio', document: 'sendDocument', sticker: 'sendSticker' }[type];
  if (!method) return tg(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: caption });
  const noCaption = type === 'video_note' || type === 'sticker';
  let r = await tg(env, method, noCaption ? { chat_id: chatId, [type]: fileId } : { chat_id: chatId, [type]: fileId, caption: cut(caption, 1000), parse_mode: 'HTML' });
  if (!r.ok) {
    // Файлы исчезающих сообщений Telegram может не разрешать пересылать по номеру.
    // Тогда скачиваем сам файл и загружаем его заново, как новое фото или видео.
    const up = await reupload(env, chatId, method, type, fileId, noCaption ? null : caption);
    if (up.ok) r = up;
    else {
      r = { ok: false, description: `${r.description || 'ошибка'}; повторная загрузка: ${up.description || 'ошибка'}` };
      await setSetting(env, 'last_send_error', JSON.stringify({ type, error: r.description, at: now() }));
    }
  }
  if (r.ok && noCaption && caption) await tg(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: caption });
  return r;
}

async function reupload(env, chatId, method, type, fileId, caption) {
  const base = env.TG_API || 'https://api.telegram.org';
  const f = await tg(env, 'getFile', { file_id: fileId });
  if (!f.ok || !f.result || !f.result.file_path) return { ok: false, description: 'getFile: ' + (f.description || 'файл недоступен') };
  const res = await fetch(`${base}/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  if (!res.ok) return { ok: false, description: 'скачивание: HTTP ' + res.status };
  const name = f.result.file_path.split('/').pop() || type;
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append(type, new File([await res.arrayBuffer()], name));
  if (caption) { fd.append('caption', cut(caption, 1000)); fd.append('parse_mode', 'HTML'); }
  const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: fd });
  const j = await r.json().catch(() => ({ ok: false, description: 'bad response' }));
  if (!j.ok) console.log('reupload error', method, j.description);
  return j;
}

async function cleanup(env) {
  await env.DB.prepare(`DELETE FROM msgs WHERE status = 'normal' AND date < ?`).bind(now() - KEEP_DAYS * 86400).run();
}

/* ================= API для мини-приложения ================= */

async function api(req, url, env) {
  const user = await checkInitData(req.headers.get('X-Init-Data'), env.BOT_TOKEN);
  if (!user) return json({ error: 'auth' }, 401);
  const admin = await getOwner(env);
  const bot = await getSetting(env, 'bot_username');
  const path = url.pathname;
  const allowed = await isAllowed(env, user.id);
  const owner = user.id; // у каждого свой архив
  const isAdmin = !!admin && admin === user.id;

  if (path === '/api/state') {
    if (!allowed) return json({ bot, connected: false, foreign: !!admin });
    const on = await env.DB.prepare('SELECT 1 FROM conns WHERE user_id = ? AND enabled = 1').bind(owner).first();
    const c = await env.DB.prepare(`SELECT status, COUNT(*) AS n FROM msgs WHERE owner_id = ? AND from_me = 0 GROUP BY status`).bind(owner).all();
    const counts = { deleted: 0, edited: 0, onetime: 0, normal: 0 };
    for (const r of c.results) counts[r.status] = r.n;
    return json({ bot, connected: !!on, owner: true, admin: isAdmin, counts, keepDays: KEEP_DAYS });
  }
  if (!allowed) return json({ error: 'not_owner' }, 403);
  if (path.startsWith('/api/nudge/')) return nudgeApi(req, url, env, H, user);

  if (path === '/api/members') {
    if (!isAdmin) return json({ error: 'not_admin' }, 403);
    const res = await env.DB.prepare(`SELECT m.user_id, m.name, m.added_at, EXISTS (SELECT 1 FROM conns c WHERE c.user_id = m.user_id AND c.enabled = 1) AS connected
        FROM members m ORDER BY m.added_at`).all();
    return json({ members: res.results, max: MAX_MEMBERS });
  }
  if (path === '/api/invite' && req.method === 'POST') {
    if (!isAdmin) return json({ error: 'not_admin' }, 403);
    const code = hex(crypto.getRandomValues(new Uint8Array(12)));
    await env.DB.prepare('INSERT INTO invites (code, created_at) VALUES (?, ?)').bind(code, now()).run();
    await env.DB.prepare('DELETE FROM invites WHERE used_by IS NULL AND created_at < ?').bind(now() - INVITE_TTL).run();
    return json({ link: `https://t.me/${bot}?start=inv_${code}`, hours: INVITE_TTL / 3600 });
  }
  if (path === '/api/members/remove' && req.method === 'POST') {
    if (!isAdmin) return json({ error: 'not_admin' }, 403);
    const { user_id } = await req.json();
    if (!user_id || user_id === admin) return json({ error: 'bad_user' }, 400);
    // Убираем доступ и стираем его архив: это его личные данные.
    await env.DB.batch([
      env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(user_id),
      env.DB.prepare('UPDATE conns SET enabled = -1 WHERE user_id = ?').bind(user_id),
      env.DB.prepare('DELETE FROM msgs WHERE owner_id = ?').bind(user_id),
      env.DB.prepare('DELETE FROM prefs WHERE owner_id = ?').bind(user_id),
      env.DB.prepare('DELETE FROM rules WHERE owner_id = ?').bind(user_id),
    ]);
    await tg(env, 'sendMessage', { chat_id: user_id, text: 'Владелец бота закрыл вам доступ к Echo. Ваш архив удалён. Отключите бота в Настройки → Автоматизация чатов.' });
    return json({ ok: true });
  }

  if (path === '/api/prefs' && req.method === 'GET') {
    const chats = (await env.DB.prepare(`SELECT chat_id, MAX(chat_name) AS chat_name, MAX(date) AS last FROM msgs
        WHERE owner_id = ? GROUP BY chat_id ORDER BY last DESC LIMIT 200`).bind(owner).all()).results;
    const rules = (await env.DB.prepare('SELECT chat_id, chat_name, rule FROM rules WHERE owner_id = ?').bind(owner).all()).results;
    const byId = new Map(chats.map(c => [c.chat_id, { ...c, rule: 'normal' }]));
    for (const r of rules) {
      if (byId.has(r.chat_id)) byId.get(r.chat_id).rule = r.rule;
      else byId.set(r.chat_id, { chat_id: r.chat_id, chat_name: r.chat_name, last: 0, rule: r.rule });
    }
    return json({ mode: await getMode(env, owner), chats: [...byId.values()] });
  }
  if (path === '/api/prefs' && req.method === 'POST') {
    const { mode } = await req.json();
    if (!['all', 'important', 'quiet'].includes(mode)) return json({ error: 'bad_mode' }, 400);
    await env.DB.prepare('INSERT INTO prefs (owner_id, mode) VALUES (?, ?) ON CONFLICT(owner_id) DO UPDATE SET mode = excluded.mode').bind(owner, mode).run();
    return json({ ok: true });
  }
  if (path === '/api/rule' && req.method === 'POST') {
    const { chat_id, rule, chat_name } = await req.json();
    if (!chat_id || !['normal', 'important', 'silent', 'ignore'].includes(rule)) return json({ error: 'bad_rule' }, 400);
    if (rule === 'normal') await env.DB.prepare('DELETE FROM rules WHERE owner_id = ? AND chat_id = ?').bind(owner, chat_id).run();
    else await env.DB.prepare('INSERT INTO rules (owner_id, chat_id, chat_name, rule) VALUES (?, ?, ?, ?) ON CONFLICT(owner_id, chat_id) DO UPDATE SET rule = excluded.rule')
      .bind(owner, chat_id, String(chat_name || '').slice(0, 100), rule).run();
    // «Не сохранять» — стираем то, что уже накопилось по этому человеку.
    if (rule === 'ignore') await env.DB.prepare('DELETE FROM msgs WHERE owner_id = ? AND chat_id = ?').bind(owner, chat_id).run();
    return json({ ok: true });
  }
  if (path === '/api/context') {
    const id = Number(url.searchParams.get('id'));
    const r = await env.DB.prepare('SELECT chat_id, msg_id FROM msgs WHERE id = ? AND owner_id = ?').bind(id, owner).first();
    if (!r) return json({ error: 'not_found' }, 404);
    const cols = 'id, msg_id, from_me, text, old_text, media, date, status';
    const before = (await env.DB.prepare(`SELECT ${cols} FROM msgs WHERE owner_id = ? AND chat_id = ? AND msg_id < ? ORDER BY msg_id DESC LIMIT 5`).bind(owner, r.chat_id, r.msg_id).all()).results.reverse();
    const self = await env.DB.prepare(`SELECT ${cols} FROM msgs WHERE id = ?`).bind(id).first();
    const after = (await env.DB.prepare(`SELECT ${cols} FROM msgs WHERE owner_id = ? AND chat_id = ? AND msg_id > ? ORDER BY msg_id LIMIT 3`).bind(owner, r.chat_id, r.msg_id).all()).results;
    return json({ items: [...before, self, ...after], focus: id });
  }

  if (path === '/api/rehook' && req.method === 'POST') {
    if (!isAdmin) return json({ error: 'not_admin' }, 403);
    const r = await ensureWebhook(url.origin, env, true);
    return json({ ok: r === true, error: r === true ? null : r.description || 'error' });
  }
  if (path === '/api/diag') {
    const [me, wh] = await Promise.all([tg(env, 'getMe'), tg(env, 'getWebhookInfo')]);
    const conns = (await env.DB.prepare('SELECT user_id, enabled, date FROM conns WHERE user_id = ? OR (? AND enabled = -1) ORDER BY date DESC').bind(owner, isAdmin ? 1 : 0).all()).results;
    const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM msgs WHERE owner_id = ?').bind(owner).first()).n;
    const parse = v => { try { return JSON.parse(v); } catch { return null; } };
    return json({
      secretary: me.ok ? !!me.result.can_connect_to_business : null,
      webhook: wh.ok ? {
        same: wh.result.url === `${url.origin}/webhook`,
        pending: wh.result.pending_update_count || 0,
        error: wh.result.last_error_message || null,
        error_at: wh.result.last_error_date || null,
      } : null,
      last_update: parse(await getSetting(env, 'last_update')),
      last_unknown: parse(await getSetting(env, 'last_unknown')),
      last_send_error: parse(await getSetting(env, 'last_send_error')),
      conns: conns.map(c => ({ mine: c.user_id === owner, enabled: c.enabled, date: c.date })),
      total,
    });
  }

  if (path === '/api/list') {
    const kind = ['deleted', 'edited', 'onetime'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'deleted';
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const res = await env.DB.prepare(`SELECT id, chat_name, text, old_text, media, file_id IS NOT NULL AS has_file, date, changed_at
        FROM msgs WHERE owner_id = ? AND status = ? AND from_me = 0 ORDER BY changed_at DESC, id DESC LIMIT 40 OFFSET ?`)
      .bind(owner, kind, offset).all();
    return json({ items: res.results });
  }
  if (path === '/api/send' && req.method === 'POST') {
    const { id } = await req.json();
    const r = await env.DB.prepare('SELECT * FROM msgs WHERE id = ? AND owner_id = ?').bind(id, owner).first();
    if (!r) return json({ error: 'not_found' }, 404);
    const label = { deleted: 'Удалено', edited: 'Изменено', onetime: 'Исчезающее' }[r.status] || 'Сообщение';
    const caption = `<b>${label}</b> · ${esc(r.chat_name)}` + quote(r.text);
    const res = r.file_id ? await sendMedia(env, owner, r.media, r.file_id, caption) : await tg(env, 'sendMessage', { chat_id: owner, parse_mode: 'HTML', text: cut(caption, 4000) });
    return json({ ok: !!(res && res.ok), error: res && !res.ok ? res.description || null : null });
  }
  if (path === '/api/delete' && req.method === 'POST') {
    const { id, all } = await req.json();
    if (all) await env.DB.prepare('DELETE FROM msgs WHERE owner_id = ?').bind(owner).run();
    else await env.DB.prepare('DELETE FROM msgs WHERE id = ? AND owner_id = ?').bind(id, owner).run();
    return json({ ok: true });
  }
  return json({ error: 'not_found' }, 404);
}

// Проверка подписи Telegram: мини-приложение присылает initData, подписанные токеном бота.
// Подделать их без токена нельзя, так мы узнаём, кто открыл архив.
async function checkInitData(raw, token) {
  if (!raw) return null;
  const p = new URLSearchParams(raw);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(enc('WebAppData'), enc(token));
  if (hex(await hmac(secret, enc(dcs))) !== hash) return null;
  if (now() - Number(p.get('auth_date')) > 2 * 86400) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

/* ================= Мелочи ================= */

function mediaOf(m) {
  if (m.photo && m.photo.length) return ['photo', m.photo[m.photo.length - 1].file_id];
  for (const t of ['video', 'animation', 'voice', 'video_note', 'audio', 'document', 'sticker']) if (m[t]) return [t, m[t].file_id];
  return [null, null];
}
function textOf(m) {
  if (m.text || m.caption) return m.text || m.caption;
  if (m.location) return '[геопозиция]';
  if (m.contact) return '[контакт]';
  if (m.poll) return '[опрос] ' + (m.poll.question || '');
  if (m.sticker) return m.sticker.emoji || '';
  return '';
}
function personName(u) { return u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? '@' + u.username : '') : ''; }
function chatName(c) { return c ? [c.first_name, c.last_name].filter(Boolean).join(' ') || c.title || (c.username ? '@' + c.username : 'Собеседник') : 'Собеседник'; }
function esc(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function quote(s) { return s ? `\n<blockquote>${esc(s.length > 3000 ? s.slice(0, 3000) + '…' : s)}</blockquote>` : ''; }
function cut(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function now() { return Math.floor(Date.now() / 1000); }
function enc(s) { return new TextEncoder().encode(s); }
function hex(buf) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8' } }); }
function page(text, status = 200) { return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } }); }
function withCors(res) {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Headers', 'X-Init-Data, Content-Type');
  h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  return new Response(res.body, { status: res.status, headers: h });
}
