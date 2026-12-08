/** Input delivery is independent of the terminal that remains attached to the CLI. */
export type InputTransportName = 'tmux' | 'inbox';
export type InputKind = 'prompt' | 'terminal-control';

export interface InputTransportLaunch {
  readonly id: string;
  readonly nonce: string;
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface InputTransportRegistration {
  nonce: string;
  nativeSessionId: string;
  address: string;
}

export interface InputTransportBinding {
  transportId: string;
  endpoint: InputTransportRegistration;
  endpointIdentity: string;
  pid: number;
  processStart: string;
}

export interface InputTransport {
  readonly launch: InputTransportLaunch;
  supports(kind: InputKind): boolean;
  register(endpoint: InputTransportRegistration, expectedIdentity?: string): string | undefined;
  /** 'untouched' is the only result that permits terminal fallback. */
  write(prompt: string, isCurrent: () => boolean, onWriteAttempt?: () => void,
    submitAtBoundary?: (write: () => void) => void): Promise<'written' | 'unknown' | 'untouched'>;
}

export type InputTransportFactory = (nonce: string) => InputTransport;
export type InputTransportFactories = Partial<Record<InputTransportName, InputTransportFactory>>;

export function selectInputTransport(
  configured: InputTransportName | undefined,
  factories: InputTransportFactories | undefined,
  nonce: string,
): InputTransport | undefined {
  return configured && configured !== 'tmux' ? factories?.[configured]?.(nonce) : undefined;
}

export async function submitCliInput<T>(
  transport: InputTransport | undefined,
  kind: InputKind,
  prompt: string,
  isCurrent: () => boolean,
  terminal: () => Promise<T>,
  awaitReceipt: (result: 'written' | 'unknown') => Promise<T>,
  onWriteAttempt?: () => void,
  submitAtBoundary?: (write: () => void) => void,
): Promise<T> {
  if (transport?.supports(kind)) {
    const result = await transport.write(prompt, isCurrent, onWriteAttempt, submitAtBoundary);
    if (result !== 'untouched') return awaitReceipt(result);
  }
  if (!isCurrent()) throw new Error('CLI changed before input submission');
  return terminal();
}
