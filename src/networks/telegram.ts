import { commonValidate, Network, NetworkError, PublishResult } from './types.js';

/**
 * Telegram Bot API. One connection = one bot + one chat (channel, group or supergroup).
 * Ported from the TimeToPost provider. Change: groups are accepted besides channels.
 */
const TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/;
const CHAT_RE = /^(?:-?\d{5,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

class TelegramError extends NetworkError {
  constructor(message: string, status: number, readonly retryAfter?: number, readonly deliveryUnknown = false) { super(message, status); }
}

async function call<T>(fetchImpl: typeof fetch, botToken: string, method: string, body: Record<string, unknown> | FormData, sending = false): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
      ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
    });
  } catch {
    // Never surface fetch errors: the request URL contains the bot token.
    throw new TelegramError(sending ? 'Telegram delivery is uncertain. Check the chat before retrying to avoid a duplicate post.' : 'Could not reach Telegram.', 502, undefined, sending);
  }
  const data = await response.json().catch(() => null) as any;
  if (data?.ok === true) return data.result as T;
  const code = Number(data?.error_code || response.status) || 502;
  const definiteRejection = data?.ok === false && code >= 400 && code < 500 && code !== 408;
  const retryAfter = Number(data?.parameters?.retry_after) || undefined;
  const message = code === 401 ? 'Telegram bot token was revoked or is invalid. Reconnect the chat.'
    : code === 403 ? 'The bot cannot post in this chat. Add it to the chat and allow it to post.'
    : code === 429 ? `Telegram rate limit reached. Retry after ${retryAfter || 60} seconds.`
    : code >= 500 ? 'Telegram is unavailable. Delivery may be uncertain; check the chat before retrying.'
    : 'Telegram rejected this request. Check the chat permissions and the post content.';
  throw new TelegramError(message, code, retryAfter, sending && !definiteRejection);
}

interface Chat { id: number; type: string; title?: string; username?: string; first_name?: string }
interface Message { message_id: number; chat: Chat }

function messageUrl(chat: Chat, messageId: number): string | undefined {
  if (chat.username && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(chat.username)) return `https://t.me/${chat.username}/${messageId}`;
  const id = String(chat.id);
  return id.startsWith('-100') ? `https://t.me/c/${id.slice(4)}/${messageId}` : undefined;
}

export const telegram: Network = {
  id: 'telegram',
  label: 'Telegram',
  kind: 'token',
  connectHelp: 'Create a bot with @BotFather, add it to your channel or group with permission to post, then paste the bot token and the chat ID.',
  textLimit: 4096,
  image: 'optional',
  fields: [
    { name: 'botToken', label: 'Bot token', type: 'password', placeholder: '123456789:AA...' },
    { name: 'chatId', label: 'Chat ID or @channel', placeholder: '-1001234567890 or @mychannel', help: 'Channels and supergroups start with -100.' },
  ],
  validate({ text, hasImage }) {
    const errors = commonValidate(text, hasImage, { ...this, textLimit: hasImage ? 1024 : 4096 });
    return errors;
  },
  async connect(input, ctx) {
    const botToken = (input.botToken || '').trim();
    const chatInput = (input.chatId || '').trim();
    if (!TOKEN_RE.test(botToken)) throw new NetworkError('Enter a valid bot token from BotFather.');
    if (!CHAT_RE.test(chatInput)) throw new NetworkError('Enter a numeric chat ID or a channel @username.');
    const bot = await call<{ id: number; is_bot: boolean; username: string }>(ctx.fetch, botToken, 'getMe', {});
    if (!bot.is_bot) throw new NetworkError('This token does not belong to a bot.');
    const chat = await call<Chat>(ctx.fetch, botToken, 'getChat', { chat_id: chatInput });
    if (!['channel', 'group', 'supergroup'].includes(chat.type)) throw new NetworkError('Connect a channel or group. Private chats are not supported.');
    if (chat.type === 'channel') {
      const member = await call<{ status: string; can_post_messages?: boolean }>(ctx.fetch, botToken, 'getChatMember', { chat_id: chat.id, user_id: bot.id });
      if (member.status !== 'creator' && !(member.status === 'administrator' && member.can_post_messages === true)) {
        throw new NetworkError('Make the bot a channel administrator with permission to post messages.');
      }
    }
    // The numeric id is pinned so a renamed @username cannot redirect scheduled posts.
    return {
      externalId: String(chat.id),
      displayName: `${chat.title || chat.username || chat.id} (via @${bot.username})`,
      credentials: { botToken, chatId: String(chat.id) },
    };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const { botToken, chatId } = creds as { botToken: string; chatId: string };
    try {
      let message: Message;
      if (input.image) {
        const form = new FormData();
        form.set('chat_id', chatId);
        if (input.text) form.set('caption', input.text);
        form.set('photo', new Blob([new Uint8Array(input.image.bytes)], { type: input.image.mime }), 'image');
        message = await call<Message>(ctx.fetch, botToken, 'sendPhoto', form, true);
      } else {
        message = await call<Message>(ctx.fetch, botToken, 'sendMessage', { chat_id: chatId, text: input.text }, true);
      }
      if (!Number.isSafeInteger(message?.message_id) || String(message.chat?.id) !== chatId) {
        return { ok: false, error: 'Telegram returned an unexpected receipt. Check the chat before retrying.', deliveryUnknown: true };
      }
      return { ok: true, remoteId: String(message.message_id), url: messageUrl(message.chat, message.message_id) };
    } catch (error) {
      const e = error instanceof TelegramError ? error : new TelegramError('Telegram publishing failed.', 0, undefined, true);
      return { ok: false, error: e.message, deliveryUnknown: e.deliveryUnknown, retryable: !e.deliveryUnknown && e.status === 429, retryAfterSeconds: e.retryAfter };
    }
  },
};
