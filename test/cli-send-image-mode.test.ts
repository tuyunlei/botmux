import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { parseSendInvocation, validateClientSendInvocation } from '../src/cli/send-invocation.js';
import { buildImageCardElements } from '../src/im/lark/md-card.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function run(args: string[], sendImageMode?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-image-mode-'));
  try {
    return spawnSyncTsScript(cli, args, {
      env: { PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: join(dir, 'data'),
        BOTS_CONFIG: join(dir, 'bots.json'), BOTMUX_GLOBAL_CONFIG_FILE: configFile(dir, sendImageMode) },
      encoding: 'utf8', timeout: 30_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function configFile(dir: string, sendImageMode?: string): string {
  const path = join(dir, 'config.json');
  if (sendImageMode !== undefined) writeFileSync(path, JSON.stringify({ sendImageMode }));
  return path;
}

describe('send --image-mode validation', () => {
  it.each(['fit_horizontal', 'tiny'])('shows the machine default %s in help', mode => {
    for (const args of [['send', '--help'], ['--help']]) {
      const result = run(args, mode === 'tiny' ? mode : undefined);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`（默认：${mode}）`);
    }
  });

  it('renders a standalone Markdown image in dry-run using the machine setting', () => {
    const result = run(['send', '--dry-run', '![截图](img_v3_test_upload)'], 'tiny');
    expect(result.status, String(result.stderr)).toBe(0);
    expect(JSON.parse(String(result.stdout)).card.body.elements[0].columns).toHaveLength(4);
  });

  it.each([
    ['--image-mode', 'invalid'], ['--image-mode=SMALL'], ['--image-mode'],
    ['--image-mode='], ['--image-mode', 'large'], ['--image-mode=crop_center'], ['--image-mode', '--images', '/tmp/screenshot.png'],
  ])('rejects invalid or missing mode in parser: %j', (...args) => {
    const res = validateClientSendInvocation(parseSendInvocation(args), { cwd: process.cwd(), statFile: () => 'not-file' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('--image-mode');
  });

  it.each(['fit_horizontal', 'medium', 'small', 'tiny'])('accepts valid mode %s in parser', mode => {
    const res = validateClientSendInvocation(
      parseSendInvocation([`--image-mode=${mode}`, '--no-mention', 'caption']),
      { cwd: process.cwd(), statFile: () => 'not-file' },
    );
    expect(res.ok).toBe(true);
  });

  it('rejects invalid mode and accepts valid mode through the real CLI entrypoint', () => {
    const invalid = run(['send', '--image-mode', 'invalid']);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('--image-mode 仅支持');

    // Valid mode passes argv parsing and reaches attachment validation without uploading.
    const valid = run(['send', '--image-mode=medium', '--images', '-']);
    expect(valid.status).toBe(1);
    expect(valid.stderr).toContain('不能把 stdin');
  });
});

describe('cmdSend outbound card JSON for --image-mode', () => {
  it.each([
    ['medium', 2], ['small', 3], ['tiny', 4], ['fit_horizontal', 0],
  ] as const)('builds exact column layout for %s (both uploaded and inline markdown)', (mode, columnCount) => {
    for (const upload of [false, true]) {
      const elements = upload
        ? buildImageCardElements('截图', ['img_v3_test_upload'], process.cwd(), 'filesystem', mode)
        : buildImageCardElements('![截图](img_v3_test_upload)', [], process.cwd(), 'filesystem', mode);
      const row = elements.find((e: any) => e.tag === 'column_set');
      if (columnCount) {
        expect(row).toMatchObject({ flex_mode: 'none', horizontal_spacing: '0px' });
        expect(row.columns).toHaveLength(columnCount);
        for (const column of row.columns) expect(column).toMatchObject({ width: 'weighted', weight: 1 });
        for (const column of row.columns.slice(1)) expect(column.elements).toEqual([]);
        expect(row.columns[0].elements).toEqual([{
          tag: 'img',
          img_key: 'img_v3_test_upload',
          alt: { tag: 'plain_text', content: upload ? '' : '截图' },
          scale_type: 'fit_horizontal',
          preview: true,
        }]);
        expect(row.columns[0].elements[0]).not.toHaveProperty('mode');
        expect(row.columns[0].elements[0]).not.toHaveProperty('size');
      } else {
        expect(row).toBeUndefined();
        expect(elements.some((e: any) => e.tag === 'markdown' && e.content.includes('(img_v3_test_upload)'))).toBe(true);
      }
    }
  });

  it.each([
    ['tiny', 2, 4], ['tiny', 3, 4], ['tiny', 4, 4], ['tiny', 5, 5],
    ['small', 2, 3], ['medium', 2, 2], ['fit_horizontal', 2, 2],
  ] as const)('uses mode %s for %i images in %i columns', (mode, imageCount, columnCount) => {
    const images = Array.from({ length: imageCount }, (_, index) => `img_v3_test_${index}`);
    const indices = images.map((_, index) => index).join(',');
    const row = buildImageCardElements(`![](img:${indices})`, images, undefined, undefined, mode)[0];
    expect(row).toMatchObject({ tag: 'column_set', flex_mode: 'none' });
    expect(row.columns).toHaveLength(columnCount);
    for (const [index, column] of row.columns.entries()) {
      expect(column).toMatchObject({ tag: 'column', width: 'weighted', weight: 1 });
      if (index < imageCount) {
        expect(column.elements).toHaveLength(1);
        expect(column.elements[0]).toMatchObject({ tag: 'img', img_key: images[index], scale_type: 'fit_horizontal', preview: true });
        expect(column.elements[0]).not.toHaveProperty('mode');
        expect(column.elements[0]).not.toHaveProperty('size');
      } else {
        expect(column.elements).toEqual([]);
      }
    }
  });

  it.each([
    { defaultMode: undefined, mode: undefined, upload: true, body: '截图', columnCount: 0 },
    { defaultMode: 'tiny', mode: undefined, upload: true, body: '截图', columnCount: 4 },
    { defaultMode: 'tiny', mode: undefined, upload: true, body: undefined, columnCount: 4 },
    { defaultMode: 'tiny', mode: undefined, upload: false, body: '![截图](img_v3_test_upload)', columnCount: 4 },
    { defaultMode: 'tiny', mode: undefined, upload: true, body: '截图', columnCount: 4, route: '--quote' },
    { defaultMode: 'tiny', mode: undefined, upload: true, body: '截图', columnCount: 4, route: '--into' },
    { defaultMode: 'tiny', mode: 'medium', upload: true, body: '截图', columnCount: 2 },
    { defaultMode: 'tiny', mode: 'fit_horizontal', upload: false, body: '![截图](img_v3_test_upload)', columnCount: 0 },
  ])('delivers the effective mode (default=$defaultMode, override=$mode, upload=$upload, body=$body, route=$route)',
    ({ defaultMode, mode, upload, body, columnCount, route }) => {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-image-card-'));
      try {
        const path = join(dir, 'screenshot.png');
        writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64'));
        const result = spawnSyncTsScript(fileURLToPath(new URL('./fixtures/send-image-mode-capture.ts', import.meta.url)), [
          'send', '--no-mention',
          ...(route ? [route, 'om_test_target'] : ['--top-level']),
          ...(mode ? ['--image-mode', mode] : []),
          ...(upload ? ['--images', path] : []),
          ...(body ? [body] : []),
        ], {
          env: {
            PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: join(dir, 'data'), BOTS_CONFIG: join(dir, 'bots.json'),
            BOTMUX_GLOBAL_CONFIG_FILE: configFile(dir, defaultMode),
            BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_LARK_APP_SECRET: 'test',
            BOTMUX_SESSION_ID: 'test-image-mode', BOTMUX_CHAT_ID: 'oc_test', BOTMUX_SESSION_SCOPE: 'chat',
          },
          encoding: 'utf8', timeout: 30_000,
        });
        expect(result.status, String(result.stderr)).toBe(0);
        expect(String(result.stdout)).toContain('CAPTURE_TARGET=' + JSON.stringify({
          reply: route !== undefined, inThread: route === '--into',
        }));
        const captured = String(result.stdout).split('\n').find(line => line.startsWith('CAPTURE_CARD='));
        expect(captured, String(result.stdout)).toBeTruthy();
        const card = JSON.parse(captured!.slice('CAPTURE_CARD='.length));
        expect(card.schema).toBe('2.0');
        const row = card.body.elements.find((e: any) => e.tag === 'column_set');
        if (columnCount) {
          expect(row).toMatchObject({ flex_mode: 'none', horizontal_spacing: '0px' });
          expect(row.columns).toHaveLength(columnCount);
          expect(row.columns[0].elements).toEqual([{
            tag: 'img',
            img_key: 'img_v3_test_upload',
            alt: { tag: 'plain_text', content: upload ? '' : '截图' },
            scale_type: 'fit_horizontal',
            preview: true,
          }]);
        } else {
          expect(row).toBeUndefined();
          expect(card.body.elements.some((e: any) => e.tag === 'markdown' && e.content.includes('(img_v3_test_upload)'))).toBe(true);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
});
