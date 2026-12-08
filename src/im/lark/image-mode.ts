export const SEND_IMAGE_MODES = ['fit_horizontal', 'medium', 'small', 'tiny'] as const;
export type SendImageMode = typeof SEND_IMAGE_MODES[number];
export const DEFAULT_SEND_IMAGE_MODE: SendImageMode = 'fit_horizontal';

export function isSendImageMode(value: unknown): value is SendImageMode {
  return SEND_IMAGE_MODES.some(mode => value === mode);
}
