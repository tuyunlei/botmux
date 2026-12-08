import { createHash } from 'node:crypto';
import { MAX_DELIVERY_CONTENT_BYTES } from '../../core/plugins/events/host-events.js';
import { safeScrubAndTruncate } from '../../services/insight/scrub.js';

/** Project the exact provider request after outbound rendering. Provider card
 * acknowledgments often substitute a compatibility placeholder for the body. */
export async function deliveryContent(
  body: string, messageType: string, providerRevision?: unknown,
): Promise<{ content?: string; revision?: string | number }> {
  let revision = typeof providerRevision === 'string' && /^\d{1,32}$/.test(providerRevision)
    ? providerRevision : typeof providerRevision === 'number' && Number.isSafeInteger(providerRevision)
      && providerRevision >= 0 ? providerRevision : undefined;
  if (!['text', 'post', 'interactive'].includes(messageType)) return { revision };

  let rendered: string | undefined;
  try {
    const parsed = JSON.parse(body);
    if (messageType === 'text') {
      rendered = typeof parsed?.text === 'string' ? parsed.text : undefined;
    } else if (messageType === 'post') {
      const { extractPostListenerText } = await import('./message-parser.js');
      rendered = extractPostListenerText(parsed);
    } else {
      const { extractInteractiveCardReplyText } = await import('./card-reply-text.js');
      rendered = extractInteractiveCardReplyText(parsed);
    }
  } catch {
    return { revision };
  }
  if (!rendered?.trim()) return { revision };
  const scrubbed = safeScrubAndTruncate(rendered, MAX_DELIVERY_CONTENT_BYTES);
  const content = scrubbed.text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '<redacted>');
  // Preserve the metadata receipt for content that cannot fit in the journal.
  if (scrubbed.truncated || Buffer.byteLength(JSON.stringify(content)) > MAX_DELIVERY_CONTENT_BYTES) return { revision };
  revision ??= 'sha256:' + createHash('sha256').update(content).digest('hex');
  return { content, revision };
}
