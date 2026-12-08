import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const url = config.url;
  let data;
  if (url.includes('/auth/')) data = { code: 0, tenant_access_token: 'test-token', expire: 7200 };
  else if (url.endsWith('/im/v1/messages') || url.endsWith('/im/v1/messages/om_test_target/reply')) {
    const body = JSON.parse(config.data);
    console.log('CAPTURE_TARGET=' + JSON.stringify({ reply: url.endsWith('/reply'), inThread: !!body.reply_in_thread }));
    console.log('CAPTURE_CARD=' + body.content);
    data = { code: 0, data: { message_id: 'om_test_sent' } };
  } else if (url.endsWith('/im/v1/messages/om_test_target')) {
    data = { code: 0, data: { items: [{ message_id: 'om_test_target', chat_id: 'oc_test' }] } };
  } else if (url.includes('/im/v1/chats/')) data = { code: 0, data: { chat_mode: 'group', chat_type: 'private' } };
  else if (url.endsWith('/im/v1/images')) data = { code: 0, data: { image_key: 'img_v3_test_upload' } };
  else throw new Error('Unexpected HTTP request: ' + url);
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};
process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
await import('../../src/cli.js');
