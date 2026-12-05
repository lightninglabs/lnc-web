import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WrappedKey } from '../types';
import { KeyWrapper, SessionBinding } from './KeyWrapper';

describe('KeyWrapper', () => {
  const mockCryptoService = {
    wrapWithOriginKey: vi.fn(),
    unwrapWithOriginKey: vi.fn()
  };

  let keyWrapper: KeyWrapper;
  let credentialsKey: CryptoKey;
  let originKey: CryptoKey;

  const wrappedKey: WrappedKey = {
    keyB64: 'origin-key',
    ivB64: 'origin-iv'
  };

  const binding: SessionBinding = {
    deviceFingerprint: 'device-fingerprint',
    sessionId: 'session-id',
    namespace: 'test-namespace',
    createdAt: 1000,
    expiresAt: 2000,
    refreshCount: 3
  };

  const encodedBinding = new TextEncoder().encode(
    JSON.stringify([
      'device-fingerprint',
      'session-id',
      'test-namespace',
      1000,
      2000,
      3
    ])
  );

  beforeEach(() => {
    vi.clearAllMocks();

    credentialsKey = {} as CryptoKey;
    originKey = {} as CryptoKey;

    mockCryptoService.wrapWithOriginKey.mockResolvedValue(wrappedKey);
    mockCryptoService.unwrapWithOriginKey.mockResolvedValue(credentialsKey);

    keyWrapper = new KeyWrapper(mockCryptoService as any);
  });

  it('wraps the credentials key with the origin key and the binding', async () => {
    const result = await keyWrapper.wrapCredentialsKey(
      credentialsKey,
      originKey,
      binding
    );

    expect(result).toEqual(wrappedKey);
    expect(mockCryptoService.wrapWithOriginKey).toHaveBeenCalledWith(
      credentialsKey,
      originKey,
      encodedBinding
    );
  });

  it('propagates wrapWithOriginKey failures', async () => {
    mockCryptoService.wrapWithOriginKey.mockRejectedValueOnce(
      new Error('origin wrap failed')
    );

    await expect(
      keyWrapper.wrapCredentialsKey(credentialsKey, originKey, binding)
    ).rejects.toThrow('origin wrap failed');
  });

  it('unwraps the credentials key with the origin key and the binding', async () => {
    const unwrapped = await keyWrapper.unwrapCredentialsKey(
      wrappedKey,
      originKey,
      binding
    );

    expect(unwrapped).toBe(credentialsKey);
    expect(mockCryptoService.unwrapWithOriginKey).toHaveBeenCalledWith(
      originKey,
      'origin-key',
      'origin-iv',
      encodedBinding
    );
  });

  it('propagates unwrap failures', async () => {
    mockCryptoService.unwrapWithOriginKey.mockRejectedValueOnce(
      new Error('origin unwrap failed')
    );

    await expect(
      keyWrapper.unwrapCredentialsKey(wrappedKey, originKey, binding)
    ).rejects.toThrow('origin unwrap failed');
  });

  it('encodes each part of the binding separately', async () => {
    const encodings = [
      binding,
      { ...binding, deviceFingerprint: 'other-device' },
      { ...binding, sessionId: 'other-session' },
      { ...binding, namespace: 'other-namespace' },
      { ...binding, createdAt: 1001 },
      { ...binding, expiresAt: 2001 },
      { ...binding, refreshCount: 4 },
      // Moving a separator between fields must not produce the same bytes.
      { ...binding, sessionId: 'session', namespace: '-id","test-namespace' }
    ];

    for (const each of encodings) {
      await keyWrapper.wrapCredentialsKey(credentialsKey, originKey, each);
    }

    const encoded = mockCryptoService.wrapWithOriginKey.mock.calls.map((call) =>
      new TextDecoder().decode(call[2])
    );

    expect(new Set(encoded).size).toBe(encodings.length);
  });
});
