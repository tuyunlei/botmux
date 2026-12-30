import { readFileSync } from 'node:fs';
import { classifySendStdin, readSendStdin, sendStdinPolicy } from './send-stdin.js';

export const MESSAGE_USAGE = 'botmux message edit --message-id om_xxx [正文 | --content-file 文件 | stdin]\nbotmux message recall --message-id om_xxx';

export async function parseMessageCommand([action, ...args]: string[]) {
  let messageId: string | undefined;
  let file: string | undefined;
  const body: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--message-id' && messageId === undefined) messageId = args[++i];
    else if (token === '--content-file' && action === 'edit' && file === undefined) {
      file = args[++i];
      if (!file || file.startsWith('-')) throw new Error(MESSAGE_USAGE);
    } else if (token.startsWith('-') || action !== 'edit') throw new Error(MESSAGE_USAGE);
    else body.push(token);
  }
  if (!messageId || !/^om_[a-zA-Z0-9_-]+$/.test(messageId) || (file && body.length)) throw new Error(MESSAGE_USAGE);
  if (action === 'recall') return { action, messageId } as const;
  if (action !== 'edit') throw new Error(MESSAGE_USAGE);
  const text = file ? readFileSync(file, 'utf8') : body.length ? body.join(' ')
    : (await readSendStdin(sendStdinPolicy(classifySendStdin(), { explicitDash: false, hasAttachments: false }))).bytes.toString('utf8');
  if (!text.trim()) throw new Error('编辑正文不能为空');
  return { action: 'edit' as const, messageId, text };
}
