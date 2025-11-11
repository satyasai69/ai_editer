export interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_PARSER_MODEL?: string;
  OPENROUTER_IMAGE_MODEL?: string;
  OPENROUTER_APP_NAME?: string;
  OPENROUTER_IMAGE_API?: string;
  OPENROUTER_IMAGE_ASPECT_RATIO?: string;
  OPENROUTER_MAX_OUTPUT_TOKENS?: string;
}

interface EditRequest {
  imageUrl: string;
  changeSummary: string;
}

interface EditResponse {
  ok: boolean;
  edited?: string;
  method?: string;
  error?: string;
  timestamp?: string;
}

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_IMAGE_GENERATION_URL = 'https://openrouter.ai/api/v1/images/generations';
const DEFAULT_PARSER_MODEL = 'google/gemini-2.5-flash';
const DEFAULT_IMAGE_MODEL = 'google/gemini-2.5-flash-image-preview';
const DEFAULT_APP_NAME = 'Telegram Image Editor';
const DEFAULT_REFERRER = 'https://github.com/satyasaichava/ai_image_editer';
const DEFAULT_EDIT_PROMPT = 'Improve the image quality while keeping the subject recognizable.';
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

interface ParsedIntent {
  summary: string;
  style?: string;
  constraints?: string[];
  negative?: string[];
}

function getMaxOutputTokens(env: Env, fallback: number = DEFAULT_MAX_OUTPUT_TOKENS): number {
  const raw = env.OPENROUTER_MAX_OUTPUT_TOKENS;
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, 2048);
}

function getParserMaxTokens(env: Env): number {
  return Math.min(getMaxOutputTokens(env, 512), 512);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/api/edit') {
      return handleEdit(request, env);
    }

    if (request.method === 'POST' && url.pathname === '/api/telegram') {
      return handleTelegram(request, env);
    }

    if (url.pathname === '/' && request.method === 'GET') {
      return Response.json({ ok: true, service: 'telegram-image-editor-worker' });
    }

    return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
};

async function handleEdit(request: Request, env: Env): Promise<Response> {
  try {
    const body = (await request.json()) as EditRequest;

    if (!body.imageUrl || !body.changeSummary) {
      return Response.json({ ok: false, error: 'Image URL and change summary are required.' }, { status: 400 });
    }

    const result = await performEdit(env, body.imageUrl, body.changeSummary);
    const status = result.ok ? 200 : 500;

    return Response.json(result, { status });
  } catch (error) {
    console.error('edit handler failure', error);
    return Response.json(
      { ok: false, error: 'Invalid request payload.' },
      { status: 400 }
    );
  }
}

async function handleTelegram(request: Request, env: Env): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return Response.json({ ok: false, error: 'TELEGRAM_BOT_TOKEN not configured.' }, { status: 500 });
  }

  let update: any;
  try {
    update = await request.json();
  } catch (error) {
    console.error('telegram webhook invalid payload', error);
    return Response.json({ ok: false, error: 'Invalid update payload.' }, { status: 400 });
  }

  const message = update?.message ?? update?.edited_message;
  if (!message) {
    return Response.json({ ok: true, skipped: 'No message payload.' });
  }

  const chatId = message.chat?.id as number | undefined;
  const photos = message.photo as Array<{ file_id: string; file_size?: number }> | undefined;
  const requestText: string | undefined =
    message.caption ?? message.text ?? message?.reply_to_message?.text ?? undefined;

  if (!chatId) {
    return Response.json({ ok: true, skipped: 'Missing chat id.' });
  }

  if (!photos || photos.length === 0) {
    await sendTelegramMessage(env, chatId, 'Please send a photo along with the edit instructions.');
    return Response.json({ ok: true, skipped: 'No photo provided.' });
  }

  if (!requestText) {
    await sendTelegramMessage(env, chatId, 'Please add a caption describing the edits you need.');
    return Response.json({ ok: true, skipped: 'No caption provided.' });
  }

  try {
    const largestPhoto = pickLargestPhoto(photos);
    const sourceImageUrl = await resolveTelegramFileUrl(env, largestPhoto.file_id);
    const editResult = await performEdit(env, sourceImageUrl, requestText);

    if (!editResult.ok || !editResult.edited) {
      const fallbackCaption = 'Here is the original photo. AI edit currently unavailable.';
      await sendTelegramMessage(
        env,
        chatId,
        editResult.error ?? 'Sorry, I could not complete that edit. Sending the original photo instead.'
      );
      await sendTelegramExistingPhoto(env, chatId, largestPhoto.file_id, fallbackCaption);
      return Response.json({ ok: true, result: 'Edit failed.' });
    }

    const caption = `Here is your edited image.\nMethod: ${editResult.method ?? 'unknown'}`;
    await sendTelegramPhoto(env, chatId, editResult.edited, caption);

    return Response.json({ ok: true, result: 'Photo sent.' });
  } catch (error) {
    console.error('telegram webhook error', error);
    await sendTelegramMessage(
      env,
      chatId,
      'Something went wrong while editing your photo. Please try again later.'
    );
    try {
      await sendTelegramExistingPhoto(
        env,
        chatId,
        message.photo?.[message.photo.length - 1]?.file_id,
        'Resending your original photo while the editor recovers.'
      );
    } catch (fallbackError) {
      console.error('failed to send fallback photo', fallbackError);
    }
    return Response.json({ ok: true, error: 'Processing error.' });
  }
}

async function performEdit(env: Env, imageUrl: string, changeSummary: string): Promise<EditResponse> {
  if (!env.OPENROUTER_API_KEY) {
    console.error('OPENROUTER_API_KEY missing from environment.');
    return {
      ok: false,
      error: 'OPENROUTER_API_KEY is not configured.',
      timestamp: new Date().toISOString()
    };
  }

  try {
    const imageResponse = await fetch(imageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; telegram-image-editor/1.0)'
      }
    });

    if (!imageResponse.ok) {
      throw new Error(`Failed to fetch image: ${imageResponse.status} ${imageResponse.statusText}`);
    }

    const imageArrayBuffer = await imageResponse.arrayBuffer();
    const mimeType = imageResponse.headers.get('content-type') ?? 'image/jpeg';
    const base64Image = arrayBufferToBase64(imageArrayBuffer);
    const safeSummary =
      changeSummary && changeSummary.trim().length > 0 ? changeSummary.trim() : DEFAULT_EDIT_PROMPT;

    const parsedIntent = await parseEditIntent(env, safeSummary);
    const instructionText = buildInstructionPrompt(parsedIntent, safeSummary);
    const editResult = await generateEditedImage(env, instructionText, mimeType, base64Image, imageUrl);

    if (!editResult) {
      console.warn('OpenRouter did not return any images. Falling back to original.');
      const originalDataUrl = `data:${mimeType};base64,${base64Image}`;
      return {
        ok: true,
        edited: originalDataUrl,
        method: 'original_fallback',
        timestamp: new Date().toISOString()
      };
    }

    return editResult;
  } catch (error) {
    console.error('performEdit failed', error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to execute edit.',
      timestamp: new Date().toISOString()
    };
  }
}

async function parseEditIntent(env: Env, changeSummary: string): Promise<ParsedIntent> {
  const cleanSummary = changeSummary?.trim();
  const fallback: ParsedIntent = {
    summary: cleanSummary && cleanSummary.length > 0 ? cleanSummary : DEFAULT_EDIT_PROMPT
  };
  if (!env.OPENROUTER_API_KEY) {
    return fallback;
  }

  try {
    const payload = {
      model: env.OPENROUTER_PARSER_MODEL ?? DEFAULT_PARSER_MODEL,
      response_format: { type: 'json_object' },
      max_output_tokens: getParserMaxTokens(env),
      messages: [
        {
          role: 'system',
          content: [
            'You are an image-edit request parser.',
            'Convert the user instructions into concise JSON with keys:',
            '{ "summary": string, "style": string, "constraints": string[], "negative": string[] }.',
            'Use short imperative language. Return JSON only.'
          ].join(' ')
        },
        {
          role: 'user',
          content: cleanSummary && cleanSummary.length > 0 ? cleanSummary : DEFAULT_EDIT_PROMPT
        }
      ]
    };

    const data = await callOpenRouter(env, payload);
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    const text = extractOutputText(content);
    if (!text) {
      return fallback;
    }
    const parsed = JSON.parse(text);
    return {
      summary: parsed.summary?.trim()?.length ? parsed.summary : fallback.summary,
      style: parsed.style ?? undefined,
      constraints: Array.isArray(parsed.constraints) ? parsed.constraints : undefined,
      negative: Array.isArray(parsed.negative) ? parsed.negative : undefined
    };
  } catch (error) {
    console.error('parseEditIntent failed', error);
    return fallback;
  }
}

function buildInstructionPrompt(intent: ParsedIntent, original: string): string {
  const primary =
    intent.summary?.trim() ||
    original?.trim() ||
    DEFAULT_EDIT_PROMPT;
  const lines = [`Primary edit goal: ${primary}`];
  if (intent.style) {
    lines.push(`Preferred style: ${intent.style}`);
  }
  if (intent.constraints?.length) {
    lines.push(`Constraints: ${intent.constraints.join('; ')}`);
  }
  if (intent.negative?.length) {
    lines.push(`Avoid: ${intent.negative.join('; ')}`);
  }
  return lines.join('\n');
}

async function generateEditedImage(
  env: Env,
  instructionText: string,
  mimeType: string,
  base64Image: string,
  sourceImageUrl: string
): Promise<EditResponse | undefined> {
  const model = env.OPENROUTER_IMAGE_MODEL ?? DEFAULT_IMAGE_MODEL;
  const safeInstruction =
    instructionText && instructionText.trim().length > 0 ? instructionText : DEFAULT_EDIT_PROMPT;
  if (shouldUseGenerationApi(env)) {
    return generateWithImagesEndpoint(env, model, safeInstruction, sourceImageUrl, base64Image, mimeType);
  }
  return generateWithChatEndpoint(env, model, safeInstruction, mimeType, base64Image, sourceImageUrl);
}

function shouldUseGenerationApi(env: Env): boolean {
  return (env.OPENROUTER_IMAGE_API ?? 'chat').toLowerCase() === 'generations';
}

async function generateWithChatEndpoint(
  env: Env,
  model: string,
  safeInstruction: string,
  mimeType: string,
  base64Image: string,
  sourceImageUrl: string
): Promise<EditResponse | undefined> {
  const imageParts = [];
  if (sourceImageUrl && sourceImageUrl.length > 0) {
    imageParts.push({ type: 'image_url', image_url: { url: sourceImageUrl } });
  }
  if (base64Image && base64Image.length > 0) {
    imageParts.push({ type: 'image', image_base64: base64Image, mime_type: mimeType });
  }
  if (imageParts.length === 0) {
    throw new Error('No image data available for OpenRouter call.');
  }
  const payload = {
    model,
    max_output_tokens: getMaxOutputTokens(env),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: safeInstruction },
          ...imageParts
        ]
      }
    ]
  };

  const data = await callOpenRouter(env, payload);
  const choices = data?.choices ?? [];
  for (const choice of choices) {
    const content = choice?.message?.content;
    const candidate = findImageInContent(content, mimeType ?? 'image/png');
    if (candidate) {
      return {
        ok: true,
        edited: candidate,
        method: `openrouter:${model}`,
        timestamp: new Date().toISOString()
      };
    }
  }
  return void 0;
}

async function generateWithImagesEndpoint(
  env: Env,
  model: string,
  safeInstruction: string,
  sourceImageUrl: string,
  base64Image: string,
  mimeType: string
): Promise<EditResponse | undefined> {
  const payload: Record<string, unknown> = {
    model,
    prompt: safeInstruction,
    image_url: sourceImageUrl ?? undefined,
    image_base64: base64Image ?? undefined
  };

  if (env.OPENROUTER_IMAGE_ASPECT_RATIO) {
    payload.image_config = { aspect_ratio: env.OPENROUTER_IMAGE_ASPECT_RATIO };
  }
  if (!sourceImageUrl) {
    payload.mime_type = mimeType;
  }

  const data = await callOpenRouter(env, payload, OPENROUTER_IMAGE_GENERATION_URL);
  const first = data?.data?.[0];
  const imageUrl = first?.url ?? first?.image_url ?? first?.image;
  if (typeof imageUrl === 'string' && imageUrl.length > 0) {
    return {
      ok: true,
      edited: imageUrl,
      method: `openrouter:${model}-generations`,
      timestamp: new Date().toISOString()
    };
  }
  const base64 = first?.b64_json ?? first?.image_base64 ?? first?.data;
  if (typeof base64 === 'string' && base64.length > 0) {
    return {
      ok: true,
      edited: buildDataUrl(base64, first?.mime_type ?? mimeType ?? 'image/png'),
      method: `openrouter:${model}-generations`,
      timestamp: new Date().toISOString()
    };
  }
  return void 0;
}

async function callOpenRouter(env: Env, body: Record<string, unknown>, url: string = OPENROUTER_URL): Promise<any> {
  if (!env.OPENROUTER_API_KEY) {
    throw new Error('OPENROUTER_API_KEY is not configured.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
    'HTTP-Referer': DEFAULT_REFERRER,
    'X-Title': env.OPENROUTER_APP_NAME ?? DEFAULT_APP_NAME
  };

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter error: ${response.status} ${errorText}`);
  }

  return response.json();
}

function extractOutputText(content: any): string | undefined {
  if (!content) {
    return;
  }
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim().length > 0) {
        return part;
      }
      if (part?.text) {
        return part.text;
      }
      if (part?.type === 'output_text' && part?.text) {
        return part.text;
      }
    }
  }
  if (content?.text) {
    return content.text;
  }
  return;
}

function findImageInContent(content: any, fallbackMime: string): string | undefined {
  if (!content) {
    return;
  }
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('data:image/')) {
      return trimmed;
    }
    if (/^https?:\/\//.test(trimmed)) {
      return trimmed;
    }
    try {
      const parsed = JSON.parse(trimmed);
      return findImageInContent(parsed, fallbackMime);
    } catch {
      return;
    }
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      const candidate = findImageInContent(part, fallbackMime);
      if (candidate) {
        return candidate;
      }
    }
    return;
  }
  if (typeof content === 'object') {
    if (typeof content.image_base64 === 'string' && content.image_base64.length > 0) {
      return buildDataUrl(content.image_base64, content.mime_type ?? fallbackMime);
    }
    if (content.image?.b64_json) {
      return buildDataUrl(content.image.b64_json, content.image.mime_type ?? fallbackMime);
    }
    if (content.b64_json) {
      return buildDataUrl(content.b64_json, content.mime_type ?? fallbackMime);
    }
    if (typeof content.data === 'string' && content.data.length > 0 && !content.data.startsWith('{')) {
      return buildDataUrl(content.data, content.mime_type ?? fallbackMime);
    }
    if (content.image_url?.url) {
      return content.image_url.url;
    }
    if (typeof content.image_url === 'string') {
      return content.image_url;
    }
    if (typeof content.url === 'string') {
      return content.url;
    }
    if (typeof content.text === 'string') {
      return findImageInContent(content.text, fallbackMime);
    }
    if (content.parts) {
      return findImageInContent(content.parts, fallbackMime);
    }
  }
  return;
}

function buildDataUrl(base64: string, mimeType: string): string {
  const safeMime = mimeType || 'image/png';
  return `data:${safeMime};base64,${base64}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    let chunkBinary = '';
    for (let j = 0; j < chunk.length; j++) {
      chunkBinary += String.fromCharCode(chunk[j]);
    }
    binary += chunkBinary;
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binaryString = atob(base64);
  const length = binaryString.length;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function callTelegram(env: Env, method: string, init: RequestInit): Promise<any> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('Telegram API unavailable. Missing TELEGRAM_BOT_TOKEN.');
  }

  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: init.method ?? 'POST',
    headers: init.headers,
    body: init.body
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Telegram API ${method} failed: ${response.status} ${text}`);
  }

  return response.json();
}

async function sendTelegramMessage(env: Env, chatId: number, text: string): Promise<void> {
  try {
    await callTelegram(env, 'sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text
      })
    });
  } catch (error) {
    console.error('Failed to send Telegram message', error);
  }
}

async function sendTelegramPhoto(env: Env, chatId: number, dataUrl: string, caption?: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('Telegram API unavailable. Missing TELEGRAM_BOT_TOKEN.');
  }

  const match = dataUrl.match(/^data:(.+);base64,(.+)$/);
  if (!match) {
    throw new Error('Edited image is not a base64 data URL.');
  }

  const [, mimeType, base64] = match;
  const blob = base64ToBlob(base64, mimeType);
  const extension = mimeType.split('/')[1] ?? 'jpg';

  const form = new FormData();
  form.append('chat_id', chatId.toString());
  if (caption) {
    form.append('caption', caption);
  }
  form.append('photo', blob, `edit.${extension}`);

  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
    method: 'POST',
    body: form
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Telegram sendPhoto failed: ${response.status} ${text}`);
  }
}

async function sendTelegramExistingPhoto(env: Env, chatId: number, fileId?: string, caption?: string): Promise<void> {
  if (!fileId) {
    throw new Error('Missing Telegram file id for fallback photo.');
  }

  try {
    await callTelegram(env, 'sendPhoto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        photo: fileId,
        caption
      })
    });
  } catch (error) {
    console.error('Failed to send fallback Telegram photo', error);
    throw error;
  }
}

async function resolveTelegramFileUrl(env: Env, fileId: string): Promise<string> {
  const fileResponse = await callTelegram(env, 'getFile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId })
  });

  if (!fileResponse.ok || !fileResponse.result?.file_path) {
    throw new Error('Unable to resolve Telegram file path.');
  }

  return `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileResponse.result.file_path}`;
}

function pickLargestPhoto(photos: Array<{ file_id: string; file_size?: number }>) {
  return photos.reduce((largest, photo) => {
    const largestSize = largest.file_size ?? 0;
    const photoSize = photo.file_size ?? 0;
    return photoSize > largestSize ? photo : largest;
  });
}
