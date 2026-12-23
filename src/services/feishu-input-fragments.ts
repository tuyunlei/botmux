import { escapeXmlText } from '../utils/xml.js';

/** A proposal source must also be addressable by the recall ledger. */
export function isFeishuSourceMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^om_[A-Za-z0-9_-]{1,252}$/.test(value);
}

/** App and source chat are bound by the host event, never by plugin text. */
export interface FeishuInputFragment {
  messageId?: string | null;
  text: string;
}

const fragmentPattern = /<feishu_fragment source="(om_[A-Za-z0-9_-]+|unknown)">([\s\S]*?)<\/feishu_fragment>/g;
const packetPattern = /<botmux_feishu_input>[\s\S]*?<\/botmux_feishu_input>/g;

export function renderFeishuInputFragments(fragments: readonly FeishuInputFragment[]): string {
  return '<botmux_feishu_input>\n' + fragments.map(fragment =>
    `<feishu_fragment source="${fragment.messageId ?? 'unknown'}">${escapeXmlText(fragment.text)}</feishu_fragment>`,
  ).join('\n') + '\n</botmux_feishu_input>';
}

export function feishuFragmentSources(text: string): string[] {
  return [...new Set((text.match(packetPattern) ?? []).flatMap(packet =>
    [...packet.matchAll(fragmentPattern)].flatMap(([, source]) => source === 'unknown' ? [] : [source])))];
}

/** Only the packet counts. A nonempty envelope, history or plugin prefix
 * cannot establish delivery of a forwarded message. */
export function emptyFeishuPacket(text: string): boolean {
  return (text.match(packetPattern) ?? []).some(packet =>
    ![...packet.matchAll(fragmentPattern)].some(([, , body]) => body.trim()));
}

export function redactFeishuInputFragments(text: string, recalled: readonly string[], omitUnknown: boolean): string {
  if (!recalled.length && !omitUnknown) return text;
  const ids = new Set(recalled);
  return text.replace(packetPattern, packet => packet.replace(fragmentPattern, (fragment, source: string) =>
    (source === 'unknown' ? omitUnknown : ids.has(source)) ? '' : fragment));
}

export function containsUnknownFeishuFragment(text: string): boolean {
  return (text.match(packetPattern) ?? []).some(packet => packet.includes('<feishu_fragment source="unknown">'));
}
