// Internal helpers shared by the TextIn and Mistral OCR adapters. Provider-specific
// limits, error wording, decode policy and Markdown dialects stay with each adapter.

export function ocrBytes(bytes, provider) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  throw new Error(`${provider} bytes must be an ArrayBuffer or typed array`);
}

export async function readBoundedJson(response, {maxBytes, provider, decode, onRawBody}) {
  const sizeLabel = maxBytes % (1024 * 1024) === 0 ? `${maxBytes / 1024 / 1024} MiB` : `${maxBytes} bytes`;
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`${provider} response exceeds ${sizeLabel}`);
  }
  if (!response.body) throw new Error(`${provider} response has no body`);

  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  let completed = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value?.length) continue;
      length += value.length;
      if (length > maxBytes) throw new Error(`${provider} response exceeds ${sizeLabel}`);
      chunks.push(value);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
  }

  const encoded = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    encoded.set(chunk, offset);
    offset += chunk.length;
  }
  if (onRawBody) await onRawBody(encoded);
  return decode(encoded);
}

export function markdownToPlainText(value, {unescapeBackslashes = false} = {}) {
  return value
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
    .split('\n')
    .map(line => {
      if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) return '';
      return line
        .replace(/^\s{0,3}```.*$/, '')
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*[-+*]\s+/, '')
        .replace(/^\s*\d+[.)]\s+/, '');
    })
    .join('\n')
    .replace(/\\([\\|])/g, unescapeBackslashes ? '$1' : '$&')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*\*|\*\*|\*|___|__|_|~~)/g, ' ')
    .replace(/\|/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => safeCodePoint(Number(decimal)))
    .replace(/\s+/g, ' ')
    .trim();
}

function safeCodePoint(codePoint) {
  return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : ' ';
}
