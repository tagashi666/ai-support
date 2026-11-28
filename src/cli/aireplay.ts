/**
 * Прогон помощника на реальных обращениях инсталляции — «до и после» правок
 * правил отправки. Работает только с КОПИЕЙ базы и ничего не отправляет:
 * берёт сообщения клиентов, на которые помощник уже отвечал, заново
 * спрашивает модель с той же историей и базой знаний и решает, что ушло бы
 * клиенту по текущим правилам.
 *
 *   node dist/cli/aireplay.js extract --db copy.db --from 2026-08-11 --out cases.json [--answered 40]
 *   node dist/cli/aireplay.js run --db copy.db --cases cases.json --out report.json [--settings values.json]
 *
 * Отчёт содержит тексты клиентов: держите его рядом с базой, не в git.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { config } from '../config.js';
import { openDatabase } from '../core/db.js';
import { Store, type Conversation, type Message } from '../core/store.js';
import { applySettings, loadSettings, resolveService, runtime } from '../core/settings.js';
import { AiProvider, completeDraft } from '../ai/provider.js';
import { personalTopics } from '../ai/gate.js';
import { activeInterfaceKnowledge, effectiveInterfaceMode } from '../ai/interface-kb.js';
import { buildReplyMessages, examplesBlock, kbQuery, renderCustomer, renderHistory, replayRoute, type ReplayOutcome } from '../ai/responder.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

export interface ReplayCase {
  id: string;
  conversation: number;
  /** Сообщения клиента, на которые отвечал помощник (как их видел Responder — пачкой). */
  text: string;
  at: number;
  /** Что тогда ушло клиенту: шаблон передачи или ответ по существу. */
  was: 'handoff' | 'answer';
  history: { direction: 'in' | 'out'; author: string; text: string; at: number }[];
}

const HANDOFF_RE = /^\s*передал[аи]?\b/iu;

/** Случаи: каждый ответ помощника и сообщения клиента перед ним. */
export function extractCases(store: Store, from: number, answered: number): ReplayCase[] {
  const db = store.db;
  const handoffText = runtime.handoffMessage.trim();
  const isHandoff = (text: string): boolean => HANDOFF_RE.test(text) || (!!handoffText && text.trim() === handoffText);
  const rows = db.prepare(`SELECT id, conversation_id, text, created_at FROM message
    WHERE direction = 'out' AND author = 'ai' AND created_at >= ? AND text IS NOT NULL ORDER BY id`).all(from) as
    { id: number; conversation_id: number; text: string; created_at: number }[];
  const handoffs: ReplayCase[] = [];
  const answers: ReplayCase[] = [];
  for (const row of rows) {
    const before = db.prepare(`SELECT id, direction, author, text, created_at FROM message
      WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT 30`).all(row.conversation_id, row.id) as
      { id: number; direction: 'in' | 'out'; author: string; text: string | null; created_at: number }[];
    const pending: string[] = [];
    let index = 0;
    for (; index < before.length && before[index]!.direction === 'in'; index++) {
      if (before[index]!.text) pending.unshift(before[index]!.text!);
    }
    if (!pending.length) continue;
    const history = before.slice(index, index + 12).reverse()
      .filter((message) => message.text)
      .map((message) => ({ direction: message.direction, author: message.author, text: message.text!, at: message.created_at }));
    const item: ReplayCase = {
      id: `m${row.id}`, conversation: row.conversation_id, text: pending.join('\n'), at: before[0]!.created_at,
      was: isHandoff(row.text) ? 'handoff' : 'answer', history,
    };
    (item.was === 'handoff' ? handoffs : answers).push(item);
  }
  // Ответы по существу — равномерной выборкой: проверка, что правки их не ломают.
  const step = answers.length > answered && answered > 0 ? answers.length / answered : 1;
  const sample = answered > 0 ? answers.filter((_, i) => Math.floor(i % step) === 0).slice(0, answered) : [];
  return [...handoffs, ...sample];
}

export interface ReplayRow {
  id: string;
  conversation: number;
  was: ReplayCase['was'];
  now: ReplayOutcome;
  reason: string;
  confidence: number | null;
  needsHuman: boolean | null;
  text: string;
  reply: string;
}

async function runCase(store: Store, provider: AiProvider, item: ReplayCase, now: number): Promise<ReplayRow> {
  // Время истории сдвигается к «сейчас»: окна правил (уточнение, пауза) считаются от Date.now().
  const shift = now - item.at;
  const history: Message[] = item.history.map((entry, index) => ({
    id: index + 1, conversation_id: item.conversation, direction: entry.direction, author: entry.author,
    text: entry.text, media_type: null, media_file_id: null, created_at: entry.at + shift,
  }) as unknown as Message);
  const real = store.getConversation(item.conversation);
  const conversation = { channel: 'telegram', ...(real ?? {}), id: item.conversation, ai_mode: 'auto', escalated: 0, handoff_at: null, handoff_notified_at: null,
    last_inbound_at: now, last_resolved_at: null } as unknown as Conversation;
  const searchText = kbQuery(item.text, history);
  const hits = store.searchKb(searchText, config.ai.kbLimit);
  const topics = personalTopics(item.text);
  const service = real ? resolveService(store, real) : { serviceName: runtime.brand };
  const { messages, sources } = buildReplyMessages({
    serviceName: service.serviceName,
    hits,
    interfaceScreens: activeInterfaceKnowledge(searchText, runtime.bedolagaInterfaceKb, undefined, effectiveInterfaceMode(runtime.bedolagaInterfaceMode)),
    // Карточки клиента в прогоне нет: интеграции не опрашиваются.
    customer: renderCustomer(null, { connected: false, topics }),
    examples: examplesBlock(store, searchText, item.conversation),
    history: renderHistory(history, undefined, now),
    clientText: item.text,
  });
  const base = { id: item.id, conversation: item.conversation, was: item.was, text: item.text };
  try {
    const result = await completeDraft(provider, messages, 'eval');
    const route = replayRoute({ store, conversation, history, clientText: item.text, draft: result.draft, sources, now });
    return { ...base, now: route.outcome, reason: route.reason, confidence: result.draft?.confidence ?? null,
      needsHuman: result.draft?.needsHuman ?? null, reply: route.text };
  } catch (err) {
    return { ...base, now: 'error', reason: (err as Error).message.slice(0, 160), confidence: null, needsHuman: null, reply: '' };
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const dbPath = arg('db');
  if (!dbPath) throw new Error('--db обязателен (копия базы, не рабочая)');
  const store = new Store(openDatabase(dbPath));
  loadSettings(store);
  if (command === 'extract') {
    const from = Date.parse(arg('from') ?? '2026-08-11T00:00:00Z');
    const cases = extractCases(store, from, Number(arg('answered') ?? 40));
    writeFileSync(arg('out') ?? 'cases.json', JSON.stringify(cases));
    console.log(`случаев: ${cases.length} (передач ${cases.filter((c) => c.was === 'handoff').length})`);
    return;
  }
  if (command !== 'run') throw new Error('команда: extract | run');
  // Настройки «как будут после выкатки» — только в копии базы, той же проверкой, что в панели.
  const settingsFile = arg('settings');
  if (settingsFile) {
    const result = applySettings(store, JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>);
    if (!result.ok) throw new Error(`настройки: ${result.error}`);
  }
  if (!config.ai.apiKeys.length) throw new Error('AI_API_KEY не задан');
  const cases = JSON.parse(readFileSync(arg('cases') ?? 'cases.json', 'utf8')) as ReplayCase[];
  const provider = new AiProvider(config.ai.baseUrl, config.ai.apiKeys, arg('model'));
  const rows: ReplayRow[] = [];
  for (const item of cases) {
    const row = await runCase(store, provider, item, Date.now());
    rows.push(row);
    console.log(`${row.id.padEnd(8)} было ${row.was.padEnd(7)} стало ${row.now.padEnd(14)} ${row.reason}`);
  }
  writeFileSync(arg('out') ?? 'replay.json', JSON.stringify(rows));
  const count = (was: string, now: string): number => rows.filter((row) => row.was === was && row.now === now).length;
  const outcomes = [...new Set(rows.map((row) => row.now))];
  for (const was of ['handoff', 'answer']) {
    console.log(`\nбыло ${was}: ${rows.filter((row) => row.was === was).length} → ${outcomes.map((o) => `${o} ${count(was, o)}`).join(', ')}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
