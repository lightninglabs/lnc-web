import { webcrypto } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceBinder } from './device/DeviceBinder';
import { OriginKeyData, OriginKeyManager } from './origin/OriginKeyManager';
import SessionManager from './sessionManager';
import { SessionCredentials } from './types';

type SessionManagerInternals = {
  deviceBinder: DeviceBinder;
  originKeyManager: OriginKeyManager;
};

const generateOriginKey = async (): Promise<OriginKeyData> => ({
  originKey: (await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  )) as CryptoKey,
  expiresAt: Date.now() + 24 * 60 * 60 * 1000
});

// Use real Web Crypto API from Node.js so wrapping and unwrapping are not
// mocked. Only the browser-only inputs (fingerprint, IndexedDB) are stubbed.
beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    writable: true
  });
});

describe('SessionManager (real crypto)', () => {
  const namespace = 'test-session';
  const storageKey = `lnc-session:${namespace}`;
  const credentials: SessionCredentials = {
    localKey: 'local',
    remoteKey: 'remote',
    pairingPhrase: 'pair',
    serverHost: 'server'
  };

  let originKeyData: OriginKeyData;

  const createManager = (
    options: {
      namespace?: string;
      fingerprint?: string;
      originKey?: OriginKeyData;
    } = {}
  ) => {
    const manager = new SessionManager(options.namespace ?? namespace);
    const internals = manager as unknown as SessionManagerInternals;
    const keyData = options.originKey ?? originKeyData;

    vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
      options.fingerprint ?? 'device-fingerprint'
    );
    vi.spyOn(
      internals.originKeyManager,
      'getOrCreateOriginKey'
    ).mockResolvedValue(keyData);
    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      keyData
    );

    return manager;
  };

  beforeEach(async () => {
    originKeyData = await generateOriginKey();
  });

  it('restores a session on the same device with the same origin key', async () => {
    await createManager().createSession(credentials);

    await expect(createManager().restoreSession()).resolves.toEqual(
      credentials
    );
  });

  it('stores the credentials key wrapped by the origin key only', async () => {
    await createManager().createSession(credentials);

    const stored = JSON.parse(sessionStorage.getItem(storageKey)!);

    expect(stored.origin).toEqual({
      keyB64: expect.any(String),
      ivB64: expect.any(String)
    });
    expect(stored).not.toHaveProperty('device');
  });

  it('does not restore with a different origin key', async () => {
    await createManager().createSession(credentials);

    const otherOriginKey = await generateOriginKey();

    await expect(
      createManager({ originKey: otherOriginKey }).restoreSession()
    ).resolves.toBeUndefined();
  });

  it('does not restore on a different device fingerprint', async () => {
    await createManager().createSession(credentials);

    await expect(
      createManager({ fingerprint: 'other-device' }).restoreSession()
    ).resolves.toBeUndefined();
  });

  it('does not restore when the session ID has changed', async () => {
    await createManager().createSession(credentials);

    const stored = JSON.parse(sessionStorage.getItem(storageKey)!);
    sessionStorage.setItem(
      storageKey,
      JSON.stringify({ ...stored, sessionId: 'other-session' })
    );

    await expect(createManager().restoreSession()).resolves.toBeUndefined();
  });

  it.each(['createdAt', 'expiresAt', 'refreshCount'] as const)(
    'does not restore when %s has been changed',
    async (field) => {
      await createManager().createSession(credentials);

      // Move the value in the direction that would extend the session.
      const stored = JSON.parse(sessionStorage.getItem(storageKey)!);
      const changed = {
        createdAt: stored.createdAt + 1,
        expiresAt: stored.expiresAt + 60 * 60 * 1000,
        refreshCount: stored.refreshCount + 1
      };
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({ ...stored, [field]: changed[field] })
      );

      await expect(createManager().restoreSession()).resolves.toBeUndefined();
    }
  );

  it('does not restore a refreshed session whose refresh count was reset', async () => {
    const manager = createManager();
    await manager.createSession(credentials);
    await expect(manager.refreshSession()).resolves.toBe(true);

    const stored = JSON.parse(sessionStorage.getItem(storageKey)!);
    expect(stored.refreshCount).toBe(1);
    sessionStorage.setItem(
      storageKey,
      JSON.stringify({ ...stored, refreshCount: 0 })
    );

    await expect(createManager().restoreSession()).resolves.toBeUndefined();
  });

  it('does not restore a session copied to another namespace', async () => {
    await createManager().createSession(credentials);

    sessionStorage.setItem(
      'lnc-session:other-namespace',
      sessionStorage.getItem(storageKey)!
    );

    await expect(
      createManager({ namespace: 'other-namespace' }).restoreSession()
    ).resolves.toBeUndefined();
  });

  it('refreshes a session and restores it afterwards', async () => {
    const manager = createManager();
    await manager.createSession(credentials);

    await expect(manager.refreshSession()).resolves.toBe(true);
    await expect(createManager().restoreSession()).resolves.toEqual(
      credentials
    );
  });
});
