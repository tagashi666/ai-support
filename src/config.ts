import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Читает .env, если он есть рядом. Уже заданные переменные окружения не
 * трогает: в Docker их подставляет env_file, и файл там просто не нужен.
 * Терпим к тому, как строку могли записать руками — пробелы вокруг '=',
 * кавычки, необязательный export, CR из Windows.
 */
function loadEnvFile(path = process.env['ENV_FILE'] ?? '.env'): void {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim().replace(/\r$/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, name, rawValue] = match as unknown as [string, string, string];
    if (process.env[name] !== undefined) continue;
    const value = rawValue.trim().replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');
    process.env[name] = value;
  }
}

loadEnvFile();

/** Версия из package.json. Печатается везде, где легко нарваться на старый образ. */
export const version: string = (() => {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type Level = keyof typeof LEVELS;

/** Имена переменных, которые код реально читает: selfcheck по ним ловит опечатки. */
export const knownEnvKeys = new Set<string>([
  'ENV_FILE',
  // Читаются условно (при заданном *_JSON их пропускают), но ключи валидные.
  'BOT_TOKEN', 'REMNAWAVE_ENABLED', 'REMNAWAVE_URL', 'REMNAWAVE_TOKEN', 'REMNAWAVE_READONLY',
  // Читает docker compose (публикация порта), приложению они не нужны.
  'PANEL_PUBLISH_PORT', 'PANEL_BIND',
]);

function env(name: string, fallback?: string): string {
  knownEnvKeys.add(name);
  const raw = process.env[name]?.trim();
  if (raw) return raw;
  if (fallback !== undefined) return fallback;
  throw new Error(`Не задана обязательная переменная окружения ${name}`);
}

const optional = (name: string): string => { knownEnvKeys.add(name); return process.env[name]?.trim() ?? ''; };

/**
 * Список ключей из одной переменной: через запятую, пробел или перенос.
 * У бесплатных тарифов лимит на ключ, а не на аккаунт — несколько ключей
 * дают ровно кратный запас без смены провайдера.
 */
const keyList = (name: string): string[] =>
  optional(name).split(/[\s,;]+/).map((key) => key.trim()).filter(Boolean);
const num = (name: string, fallback: number): number => {
  knownEnvKeys.add(name);
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} должно быть числом, а не "${raw}"`);
  return parsed;
};
const bool = (name: string, fallback: boolean): boolean => {
  knownEnvKeys.add(name);
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on', 'да'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off', 'нет'].includes(raw)) return false;
  throw new Error(`${name} должно быть true или false — получено "${raw}"`);
};
const megabytes = (name: string, fallback: number): number => {
  const value = num(name, fallback);
  if (value <= 0) throw new Error(`${name} должно быть больше нуля`);
  return Math.floor(value * 1024 * 1024);
};

const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
function jsonArray<T>(name: string): T[] {
  const raw = optional(name);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${name} должен содержать корректный JSON`); }
  if (!Array.isArray(parsed)) throw new Error(`${name} должен быть JSON-массивом`);
  return parsed as T[];
}

export interface TelegramBotConfig { id: string; name: string; token: string }
export interface RemnawavePanelConfig { id: string; name: string; url: string; token: string; readOnly: boolean }

const telegramBots = jsonArray<Partial<TelegramBotConfig>>('TELEGRAM_BOTS_JSON').map((entry, index) => ({
  id: String(entry.id ?? `telegram-${index + 1}`).trim(),
  name: String(entry.name ?? `Telegram ${index + 1}`).trim(),
  token: String(entry.token ?? '').trim(),
}));
if (!telegramBots.length && optional('BOT_TOKEN')) {
  telegramBots.push({ id: 'telegram-default', name: 'Telegram', token: optional('BOT_TOKEN') });
}

const remnawavePanels = jsonArray<Partial<RemnawavePanelConfig>>('REMNAWAVE_PANELS_JSON').map((entry, index) => ({
  id: String(entry.id ?? `remnawave-${index + 1}`).trim(),
  name: String(entry.name ?? `Remnawave ${index + 1}`).trim(),
  url: String(entry.url ?? '').trim(),
  token: String(entry.token ?? '').trim(),
  readOnly: entry.readOnly !== false,
}));
if (!remnawavePanels.length && bool('REMNAWAVE_ENABLED', false)) {
  remnawavePanels.push({
    id: 'remnawave-default', name: 'Remnawave', url: optional('REMNAWAVE_URL'),
    token: optional('REMNAWAVE_TOKEN'), readOnly: bool('REMNAWAVE_READONLY', true),
  });
}

function validateSources(items: Array<{ id: string; name: string }>, envName: string): void {
  const ids = new Set<string>();
  for (const item of items) {
    if (!SOURCE_ID_RE.test(item.id)) throw new Error(`${envName}: недопустимый id "${item.id}"`);
    if (!item.name || item.name.length > 120) throw new Error(`${envName}: имя источника обязательно и не длиннее 120 символов`);
    if (ids.has(item.id)) throw new Error(`${envName}: id "${item.id}" повторяется`);
    ids.add(item.id);
  }
}
validateSources(telegramBots, 'TELEGRAM_BOTS_JSON');
validateSources(remnawavePanels, 'REMNAWAVE_PANELS_JSON');

export type AiMode = 'off' | 'shadow' | 'suggest' | 'auto';

const aiKeys = keyList('AI_API_KEY');
// Голая панель должна подниматься без внешних интеграций. Если ключей AI
// нет и режим явно не задан, безопасный режим — off, а не авария на старте.
const aiMode = optional('AI_MODE') || (aiKeys.length ? 'suggest' : 'off');
if (!['off', 'shadow', 'suggest', 'auto'].includes(aiMode)) {
  throw new Error(`AI_MODE должен быть off, shadow, suggest или auto — получено "${aiMode}"`);
}

export const config = {
  // Один токен обслуживает и Telegram Business, и обычную личку бота.
  // Он необязателен: локальная панель, шаблоны и база знаний работают сами.
  botToken: telegramBots[0]?.token ?? '',
  telegramBots,
  alertChatId: optional('ALERT_CHAT_ID'),
  // Внешний адрес панели: нужен, чтобы из уведомления можно было сразу
  // открыть нужный диалог, а не искать его руками.
  panelUrl: optional('PANEL_URL'),
  // all — каждое сообщение и каждое действие AI, important — только то,
  // что требует вмешательства, minimal — передачи человеку и просрочки.
  // Какая панель открывается на `/` у тех, кто сам не выбирал (план, раздел 12):
  // next — новая (по умолчанию с 3.0), classic — классика для всей установки.
  // Пусто — решает настройка «Система → Панель»; заданная переменная сильнее неё.
  panelUi: (['classic', 'next'].includes(optional('PANEL_UI')) ? optional('PANEL_UI') : '') as '' | 'classic' | 'next',
  notifyLevel: (['all', 'important', 'minimal'].includes(optional('NOTIFY_LEVEL'))
    ? optional('NOTIFY_LEVEL')
    : 'all') as 'all' | 'important' | 'minimal',

  dbPath: env('DB_PATH', './data/ai-support.db'),
  mediaDir: env('MEDIA_DIR', './data/media'),
  // Кэш аватарок Telegram рядом с вложениями: без него каждый показ списка
  // ходил в getFile и скачивал файл заново.
  avatarDir: env('AVATAR_DIR', join(dirname(env('MEDIA_DIR', './data/media')), 'avatars')),
  // Ограничения защищают память и диск от бесконечного потока вложений.
  mediaMaxFileBytes: megabytes('MEDIA_MAX_FILE_MB', 45),
  mediaMaxTotalBytes: megabytes('MEDIA_MAX_TOTAL_MB', 1024),
  kbDir: env('KB_DIR', './kb'),
  // Черновики намеренно лежат ВНЕ kb: опубликованные статьи и результаты
  // майнинга не должны смешиваться. Панель может писать в оба каталога, но
  // индексатор читает только корень kb и никогда не подхватывает черновики.
  draftDir: env('DRAFT_DIR', './data/kb-draft'),

  panelPort: num('PANEL_PORT', 8080),
  panelHost: env('PANEL_HOST', '127.0.0.1'),
  panelToken: env('PANEL_TOKEN'),

  update: {
    enabled: bool('UPDATE_ENABLED', true),
    repository: env('UPDATE_REPOSITORY', 'tagashi666/ai-support'),
    channel: env('UPDATE_CHANNEL', 'stable') as 'stable' | 'prerelease',
    checkMinutes: num('UPDATE_CHECK_MINUTES', 15),
    // Файл находится в bind-mounted data. Веб-процесс не получает доступ
    // ни к Docker socket, ни к systemd. Применение возможно только если
    // администратор отдельно настроил ограниченный хостовый обработчик.
    requestFile: env('UPDATE_REQUEST_FILE', './data/update-request.json'),
    // Результат пишет только хостовый обработчик. Панель читает его и
    // показывает этапы, backup и доступность отката, не управляя сервисами.
    statusFile: env('UPDATE_STATUS_FILE', './data/update-status.json'),
  },

  sourceManagement: {
    // Как и обновления, подключение нового источника выполняется не веб-
    // процессом, а отдельным root-only исполнителем. В запросе секрет живёт
    // только до применения и никогда не возвращается через API.
    requestFile: env('SOURCE_REQUEST_FILE', './data/source-request.json'),
    statusFile: env('SOURCE_STATUS_FILE', './data/source-status.json'),
  },

  bedolaga: {
    enabled: bool('BEDOLAGA_ENABLED', false),
    url: optional('BEDOLAGA_API_URL'),
    token: optional('BEDOLAGA_API_TOKEN'),
    pollSeconds: num('BEDOLAGA_POLL_SECONDS', 20),
    language: env('BEDOLAGA_FAQ_LANGUAGE', 'ru'),
  },

  minishop: {
    enabled: bool('MINISHOP_ENABLED', false),
    name: env('MINISHOP_NAME', 'MiniShop'),
    url: optional('MINISHOP_API_URL'),
    token: optional('MINISHOP_API_TOKEN'),
    mode: (() => {
      const mode = env('MINISHOP_API_MODE', 'plugin');
      if (mode !== 'plugin' && mode !== 'admin') {
        throw new Error(`MINISHOP_API_MODE должен быть plugin или admin — получено "${mode}"`);
      }
      return mode;
    })() as 'plugin' | 'admin',
    pollSeconds: num('MINISHOP_POLL_SECONDS', 30),
  },

  supportApi: {
    enabled: bool('SUPPORT_API_ENABLED', false),
    url: optional('SUPPORT_API_URL'),
    token: optional('SUPPORT_API_TOKEN'),
    userPath: env('SUPPORT_API_USER_PATH', '/api/support/user_info'),
  },

  remnawave: {
    enabled: remnawavePanels.length > 0,
    url: remnawavePanels[0]?.url ?? '',
    token: remnawavePanels[0]?.token ?? '',
    // Запрет разрушающих действий на уровне кода. Даже получив доступ к
    // панели, сбросить устройства или перевыпустить подписку нельзя.
    readOnly: remnawavePanels[0]?.readOnly ?? true,
  },
  remnawavePanels,

  nodes: {
    // Состояние узлов для ответов вида «всё ли в порядке с Германией».
    enabled: bool('NODES_STATUS_ENABLED', false),
    pollSeconds: num('NODES_POLL_SECONDS', 120),
    // Слепок старше этого срока модель обязана считать отсутствующим.
    staleMinutes: num('NODES_STALE_MINUTES', 15),
  },

  ai: {
    mode: aiMode as AiMode,
    baseUrl: env('AI_BASE_URL', 'https://api.groq.com/openai/v1'),
    apiKeys: aiKeys,
    // Qwen 3.6 снимается Groq с обслуживания 14 сентября 2026 года.
    // 3.8 — его официальный мультимодальный преемник.
    model: env('AI_MODEL', 'qwen/qwen3.8-27b'),
    // Production-модель страхует текстовые обращения. Для фото она не
    // используется: provider проверяет возможности модели до отправки.
    fallbackModel: env('AI_MODEL_FALLBACK', 'openai/gpt-oss-120b'),
    // 'none' у Qwen полностью выключает рассуждения. Для GPT-OSS provider
    // автоматически заменяет его на минимально допустимое значение 'low'.
    reasoningEffort: optional('AI_REASONING_EFFORT'),
    temperature: num('AI_TEMPERATURE', 0.3),
    // Потолок ответа. Если у модели включены рассуждения (reasoning_effort
    // не 'none'), provider поднимает его до 1000: размышление расходует тот
    // же лимит, и на 700 JSON ответа обрывается на полуслове.
    maxTokens: num('AI_MAX_TOKENS', 700),
    // response_format=json_schema для черновиков ответа. Поддержка у
    // провайдеров разная, поэтому выключено; на 400 — повтор с json_object.
    jsonSchema: bool('AI_JSON_SCHEMA', false),
    timeoutMs: num('AI_TIMEOUT_MS', 45000),
    // Порог самооценки модели для автоответа. По диалогам 0.8 отсекает
    // слабо: у отклонённых черновиков ~0.65, у принятых ~0.9. Значение из
    // панели (настройки) перекрывает этот default.
    minConfidence: num('AI_MIN_CONFIDENCE', 0.9),
    // Предохранитель от зацикливания в одном диалоге, не общий лимит.
    // 0 — без предела.
    autoPerHour: num('AI_AUTO_PER_HOUR', 12),
    humanHoldMinutes: num('AI_HUMAN_HOLD_MINUTES', 30),
    kbLimit: num('AI_KB_LIMIT', 5),
    // Потолок на один кусок статьи (совместимость: раньше — на статью целиком).
    kbChars: num('AI_KB_CHARS', 4200),
    // Общий бюджет символов базы знаний в одном запросе: статьи режутся на
    // разделы, в промпт идут лучшие куски в пределах бюджета.
    kbBudgetChars: num('AI_KB_BUDGET_CHARS', 3500),
    // Потолок содержимого одного запроса при майнинге. Считается против TPM
    // провайдера: у Groq на qwen это 8K токенов в минуту, и один жирный
    // запрос упирается в лимит целиком.
    mineBudgetTokens: num('AI_MINE_BUDGET_TOKENS', 4500),
    // Отдельный потолок ответа: 700 токенов хватает на одну реплику клиенту,
    // но не на пачку статей — модель начинает ужимать их до огрызков.
    mineMaxTokens: num('AI_MINE_MAX_TOKENS', 3500),
    minePaceMs: num('AI_MINE_PACE_MS', 20000),
    // История диалога в промпте: не больше N сообщений и не больше M
    // символов (свежие важнее, старые отрезаются первыми).
    historyLimit: num('AI_HISTORY_LIMIT', 20),
    historyChars: num('AI_HISTORY_CHARS', 2500),
    // «Печатает…» и короткая пауза перед автоответом в Telegram.
    typingIndicator: bool('AI_TYPING_INDICATOR', true),
    // Ответ бота «печатается» черновиком Telegram (только чат с ботом, не Business).
    streamReply: bool('AI_STREAM_REPLY', true),
    // Похожие ответы оператора из прошлых диалогов — образец манеры.
    // 0 — выключено. Бюджет маленький: лимит Groq ~8K токенов в минуту.
    examples: num('AI_EXAMPLES', 3),
    examplesChars: num('AI_EXAMPLES_CHARS', 900),
    maxAgeMinutes: num('AI_MAX_AGE_MINUTES', 60),
    // Пауза перед разбором: клиент дописывает мысль в несколько сообщений.
    debounceSeconds: num('AI_DEBOUNCE_SECONDS', 12),
    handoffMessage: env('AI_HANDOFF_MESSAGE',
      'Это проверит специалист — он ответит здесь же. Чтобы было быстрее, опишите, что именно не так, ' +
      'и пришлите скриншот, если он есть.'),
    handoffRepeatMinutes: num('AI_HANDOFF_REPEAT_MINUTES', 180),
    // Предохранитель отказал, а ответ с опорой на базу у помощника есть:
    // оператор получает предложку, а если за столько минут не ответил —
    // ответ уходит сам (0 — не отправлять). Порог — ниже общего minConfidence.
    fallbackMinutes: num('AI_FALLBACK_MINUTES', 10),
    fallbackConfidence: num('AI_FALLBACK_CONFIDENCE', 0.6),
    brand: env('AI_BRAND', 'Поддержка'),
    replyStyle: env('AI_REPLY_STYLE',
      'Отвечай в два-четыре предложения. Если нужна инструкция — до пяти коротких нумерованных шагов, ' +
      'по одному действию в шаге. Обращайся на «вы», без канцелярита и без извинений.'),
    // Нет опоры в базе знаний — ответ не уходит клиенту сам, ни в каком режиме.
    requireKb: bool('AI_REQUIRE_KB', true),
    // Модели, которым разрешено передавать изображения. Список явный:
    // ошибочная отправка фото в текстовую модель хуже безопасного отказа.
    vision: bool('AI_VISION', true),
    visionModels: env('AI_VISION_MODELS', 'qwen/qwen3.8-27b')
      .split(/[\s,;]+/).map((model) => model.trim()).filter(Boolean),
    visionMaxImages: Math.min(3, Math.max(1, Math.floor(num('AI_VISION_MAX_IMAGES', 3)))),
    // Вложение скачивает отдельный воркер. Коротко ждём его, чтобы фото,
    // пришедшее вместе с текстом, не потерялось из-за гонки.
    visionWaitMs: Math.min(15_000, Math.max(0, Math.floor(num('AI_VISION_WAIT_MS', 4_000)))),
    // Адреса, которые AI разрешено называть клиенту: сайт, страница подписки.
    allowedDomains: env('AI_ALLOWED_DOMAINS', '').split(/[\s,;]+/).filter(Boolean),
    // Закрытые диалоги превращаются в черновики, а не публикуются сами:
    // оператор сохраняет контроль над тем, чему будет доверять модель.
    autoLearn: bool('AI_AUTO_LEARN', false),
    // Сколько закрытых диалогов копить перед одним проходом автообучения.
    autoLearnBatch: Math.max(1, Math.floor(num('AI_AUTO_LEARN_BATCH', 5))),
    // Автообучение не чаще раза в N часов: накопленная очередь — одной пачкой.
    autoLearnMinHours: Math.max(0, num('AI_AUTO_LEARN_MIN_HOURS', 6)),
  },

  transcribe: {
    enabled: bool('TRANSCRIBE_ENABLED', false),
    baseUrl: optional('TRANSCRIBE_BASE_URL'),
    apiKeys: keyList('TRANSCRIBE_API_KEY'),
    model: env('TRANSCRIBE_MODEL', 'whisper-large-v3-turbo'),
  },

  sla: {
    firstResponseMinutes: num('SLA_FIRST_RESPONSE_MINUTES', 30),
    checkSeconds: num('SLA_CHECK_SECONDS', 120),
    maxAgeHours: num('SLA_MAX_AGE_HOURS', 24),
    maxAlertsPerCycle: num('SLA_MAX_ALERTS_PER_CYCLE', 5),
  },

  logLevel: (optional('LOG_LEVEL') || 'info') as Level,
};

if (config.panelToken.length < 16) {
  throw new Error('PANEL_TOKEN короче 16 символов — панель будет открыта наружу практически без защиты');
}

if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.update.repository)) {
  throw new Error('UPDATE_REPOSITORY должен иметь вид owner/repository');
}
if (config.update.channel !== 'stable' && config.update.channel !== 'prerelease') {
  throw new Error('UPDATE_CHANNEL должен быть stable или prerelease');
}

// Заголовок Authorization — ByteString: кириллица и эмодзи в нём физически
// не передаются, браузер упадёт на fetch. Ловим на старте, а не в проде.
if (!/^[\x21-\x7E]+$/.test(config.panelToken)) {
  throw new Error(
    'PANEL_TOKEN должен состоять только из ASCII без пробелов. Сгенерируй: openssl rand -hex 32',
  );
}

if (config.bedolaga.enabled && !(config.bedolaga.url && config.bedolaga.token)) {
  throw new Error('BEDOLAGA_ENABLED=true, но не заданы BEDOLAGA_API_URL и BEDOLAGA_API_TOKEN');
}

if (config.minishop.enabled && !(config.minishop.url && config.minishop.token)) {
  throw new Error('MINISHOP_ENABLED=true, но не заданы MINISHOP_API_URL и MINISHOP_API_TOKEN');
}
if (config.minishop.enabled) {
  if (config.minishop.mode === 'plugin' && config.minishop.token.length < 24) {
    throw new Error('MINISHOP_API_TOKEN в режиме plugin должен быть не короче 24 символов');
  }
  let minishopUrl: URL;
  try { minishopUrl = new URL(config.minishop.url); } catch { throw new Error('MINISHOP_API_URL должен быть полным URL'); }
  if (minishopUrl.protocol !== 'https:' && !(minishopUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(minishopUrl.hostname))) {
    throw new Error('Для внешнего MiniShop нужен HTTPS');
  }
  if (config.minishop.pollSeconds < 5) throw new Error('MINISHOP_POLL_SECONDS должен быть не меньше 5');
}

if (config.ai.mode !== 'off' && !config.ai.apiKeys.length) {
  throw new Error(`AI_MODE=${config.ai.mode}, но AI_API_KEY пуст`);
}

if (config.remnawave.enabled && !(config.remnawave.url && config.remnawave.token)) {
  throw new Error('REMNAWAVE_ENABLED=true, но не заданы REMNAWAVE_URL и REMNAWAVE_TOKEN');
}

if (config.telegramBots.some((item) => !item.token)) {
  throw new Error('TELEGRAM_BOTS_JSON: у каждого бота должен быть token');
}
if (config.remnawavePanels.some((item) => !(item.url && item.token))) {
  throw new Error('REMNAWAVE_PANELS_JSON: у каждой панели должны быть url и token');
}

if (config.transcribe.enabled && !(config.transcribe.baseUrl && config.transcribe.apiKeys.length)) {
  throw new Error('TRANSCRIBE_ENABLED=true, но не заданы TRANSCRIBE_BASE_URL и TRANSCRIBE_API_KEY');
}

if (config.supportApi.enabled && !(config.supportApi.url && config.supportApi.token)) {
  throw new Error('SUPPORT_API_ENABLED=true, но не заданы SUPPORT_API_URL и SUPPORT_API_TOKEN');
}

const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level: Level, msg: string, extra?: unknown): void {
  if (LEVELS[level] < threshold) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  extra === undefined ? out(line) : out(line, extra);
}

export const log = {
  debug: (m: string, e?: unknown) => emit('debug', m, e),
  info: (m: string, e?: unknown) => emit('info', m, e),
  warn: (m: string, e?: unknown) => emit('warn', m, e),
  error: (m: string, e?: unknown) => emit('error', m, e),
};
