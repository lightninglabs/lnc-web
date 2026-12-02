import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialsEncrypter,
  EncryptedCredentials
} from './crypto/CredentialsEncrypter';
import { KeyWrapper } from './crypto/KeyWrapper';
import { DeviceBinder } from './device/DeviceBinder';
import { OriginKeyData, OriginKeyManager } from './origin/OriginKeyManager';
import SessionManager from './sessionManager';
import { SessionCredentials, SessionData } from './types';

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}));

vi.mock('../util/log', () => ({
  createLogger: vi.fn(() => mockLog)
}));

type SessionManagerInternals = {
  storage: {
    save: (sessionData: SessionData) => void;
    load: () => SessionData | undefined;
    clear: () => void;
  };
  encrypter: CredentialsEncrypter;
  keyWrapper: KeyWrapper;
  deviceBinder: DeviceBinder;
  originKeyManager: OriginKeyManager;
};

describe('SessionManager', () => {
  const namespace = 'test-session';
  const deviceFingerprint = 'device-fingerprint';
  const baseCredentials: SessionCredentials = {
    localKey: 'local',
    remoteKey: 'remote',
    pairingPhrase: 'pair',
    serverHost: 'server'
  };

  let manager: SessionManager;
  let internals: SessionManagerInternals;
  let credentialsKey: CryptoKey;
  let originKeyData: OriginKeyData;
  let encryptedCredentials: EncryptedCredentials;

  beforeEach(() => {
    manager = new SessionManager(namespace);
    internals = manager as unknown as SessionManagerInternals;

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00Z'));
    sessionStorage.clear();
    vi.clearAllMocks();

    credentialsKey = {} as CryptoKey;
    originKeyData = {
      originKey: {} as CryptoKey,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000
    };
    encryptedCredentials = {
      credentialsKey,
      ciphertextB64: 'encrypted-payload',
      ivB64: 'credentials-iv'
    };

    vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
      encryptedCredentials
    );
    vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(baseCredentials);
    vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
      deviceFingerprint
    );
    vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
      keyB64: 'wrapped-origin-key',
      ivB64: 'wrapped-origin-iv'
    });
    vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
      credentialsKey
    );
    vi.spyOn(
      internals.originKeyManager,
      'getOrCreateOriginKey'
    ).mockResolvedValue(originKeyData);
    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      originKeyData
    );
    vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);
    vi.spyOn(internals.originKeyManager, 'clearOriginKey').mockResolvedValue(
      undefined
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates and restores sessions', async () => {
    await manager.createSession(baseCredentials);

    const stored = sessionStorage.getItem(`lnc-session:${namespace}`);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain('pairingPhrase');

    const restored = await manager.restoreSession();

    expect(restored).toEqual(baseCredentials);
    const { sessionId, createdAt, expiresAt } = JSON.parse(stored!);
    const binding = {
      deviceFingerprint,
      namespace,
      sessionId,
      createdAt,
      expiresAt,
      refreshCount: 0
    };

    expect(internals.deviceBinder.generateFingerprint).toHaveBeenCalledTimes(2);
    expect(internals.keyWrapper.wrapCredentialsKey).toHaveBeenCalledWith(
      credentialsKey,
      originKeyData.originKey,
      binding
    );
    expect(internals.keyWrapper.unwrapCredentialsKey).toHaveBeenCalledWith(
      {
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      },
      originKeyData.originKey,
      binding
    );
    expect(internals.encrypter.decrypt).toHaveBeenCalledWith({
      credentialsKey,
      ciphertextB64: 'encrypted-payload',
      ivB64: 'credentials-iv'
    });
  });

  it('throws when session creation fails', async () => {
    vi.spyOn(internals.storage, 'save').mockImplementation(() => {
      throw new Error('save failed');
    });

    await expect(manager.createSession(baseCredentials)).rejects.toThrow(
      'save failed'
    );
  });

  it('returns undefined when no session is stored', async () => {
    await expect(manager.restoreSession()).resolves.toBeUndefined();
  });

  it('uses crypto.randomUUID when available', async () => {
    const uuidSpy = vi.fn(() => 'uuid-123');
    const originalRandomUUID = crypto.randomUUID;

    Object.assign(crypto, { randomUUID: uuidSpy });

    await manager.createSession(baseCredentials);

    const stored = sessionStorage.getItem(`lnc-session:${namespace}`);
    expect(stored).toContain('uuid-123');
    expect(uuidSpy).toHaveBeenCalled();

    Object.assign(crypto, { randomUUID: originalRandomUUID });
  });

  it('returns undefined for expired sessions', async () => {
    await manager.createSession(baseCredentials);

    vi.advanceTimersByTime(25 * 60 * 60 * 1000);

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(manager.hasActiveSession).toBe(false);
  });

  it('returns undefined when the device fingerprint does not match', async () => {
    await manager.createSession(baseCredentials);

    // A different fingerprint produces a different binding, which causes
    // the AES-GCM unwrap to fail -- no explicit comparison needed.
    vi.mocked(internals.deviceBinder.generateFingerprint).mockResolvedValue(
      'other-device'
    );
    vi.mocked(internals.keyWrapper.unwrapCredentialsKey).mockRejectedValue(
      new Error('Origin key unwrapping failed')
    );

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(manager.hasActiveSession).toBe(false);
  });

  it('returns undefined when origin key is missing', async () => {
    await manager.createSession(baseCredentials);
    vi.mocked(internals.originKeyManager.loadOriginKey).mockResolvedValue(
      undefined
    );

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(manager.hasActiveSession).toBe(false);
  });

  it('returns undefined when origin key is expired', async () => {
    await manager.createSession(baseCredentials);
    vi.mocked(internals.originKeyManager.isExpired).mockReturnValue(true);

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(manager.hasActiveSession).toBe(false);
  });

  it('refreshes sessions with re-encryption and re-wrapping', async () => {
    await manager.createSession(baseCredentials);

    const success = await manager.refreshSession();
    const remaining = manager.sessionTimeRemaining;

    expect(success).toBe(true);
    expect(remaining).toBeGreaterThan(0);
    expect(internals.encrypter.encrypt).toHaveBeenCalledTimes(2);
    expect(internals.keyWrapper.wrapCredentialsKey).toHaveBeenCalledTimes(2);
  });

  it('binds the refreshed expiry and refresh count to the wrapped key', async () => {
    await manager.createSession(baseCredentials);
    vi.advanceTimersByTime(1000);

    await manager.refreshSession();

    const refreshed = JSON.parse(
      sessionStorage.getItem(`lnc-session:${namespace}`)!
    );
    expect(refreshed.refreshCount).toBe(1);
    expect(internals.keyWrapper.wrapCredentialsKey).toHaveBeenLastCalledWith(
      credentialsKey,
      originKeyData.originKey,
      {
        deviceFingerprint,
        namespace,
        sessionId: refreshed.sessionId,
        createdAt: refreshed.createdAt,
        expiresAt: refreshed.expiresAt,
        refreshCount: 1
      }
    );
  });

  it('preserves original createdAt and sessionId after refresh', async () => {
    await manager.createSession(baseCredentials);
    const beforeRefresh = internals.storage.load()!;

    // Advance time so the refreshed expiresAt is measurably later.
    vi.advanceTimersByTime(1000);

    await manager.refreshSession();
    const afterRefresh = internals.storage.load()!;

    expect(afterRefresh.createdAt).toBe(beforeRefresh.createdAt);
    expect(afterRefresh.sessionId).toBe(beforeRefresh.sessionId);
    expect(afterRefresh.refreshCount).toBe(beforeRefresh.refreshCount + 1);
    expect(afterRefresh.expiresAt).toBeGreaterThan(beforeRefresh.expiresAt);
  });

  it('returns false when refreshing without a session', async () => {
    await expect(manager.refreshSession()).resolves.toBe(false);
  });

  it('returns the in-flight promise for concurrent refresh calls without duplicating work', async () => {
    await manager.createSession(baseCredentials);

    // Make the first refreshSession block until we resolve the promise.
    let resolveEncrypt!: (value: EncryptedCredentials) => void;
    vi.mocked(internals.encrypter.encrypt).mockReturnValueOnce(
      new Promise<EncryptedCredentials>((r) => {
        resolveEncrypt = r;
      })
    );

    // Start the first refresh — it will block inside encrypt.
    const first = manager.refreshSession();

    // The second call receives the same in-flight promise so it sees the
    // real outcome rather than an optimistic true. This ensures the circuit
    // breaker in SessionRefreshManager counts failures accurately.
    const second = manager.refreshSession();
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Refresh already in progress; waiting for result'
    );

    // Let the first call complete — both callers should resolve together.
    resolveEncrypt(encryptedCredentials);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
  });

  it('propagates in-flight errors to concurrent refresh callers', async () => {
    await manager.createSession(baseCredentials);

    // Make the origin key lookup fail so refreshSessionInternal throws.
    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      undefined
    );

    // Both callers should see the same infrastructure error rather than
    // the second caller receiving a misleading success.
    const first = manager.refreshSession();
    const second = manager.refreshSession();

    await expect(first).rejects.toThrow('Origin key missing');
    await expect(second).rejects.toThrow('Origin key missing');
  });

  it('propagates restore errors when refresh cannot restore session', async () => {
    await manager.createSession(baseCredentials);
    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      undefined
    );

    await expect(manager.refreshSession()).rejects.toThrow(
      'Origin key missing'
    );
  });

  it('does not clear storage when refreshSession encounters infrastructure errors', async () => {
    await manager.createSession(baseCredentials);

    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      undefined
    );

    await expect(manager.refreshSession()).rejects.toThrow(
      'Origin key missing'
    );

    // Storage must survive so the refresh manager's circuit breaker can retry.
    expect(internals.storage.load()).not.toBeNull();
  });

  it('tracks active session status', async () => {
    expect(manager.hasActiveSession).toBe(false);

    await manager.createSession(baseCredentials);

    expect(manager.hasActiveSession).toBe(true);
  });

  it('reports session time remaining', async () => {
    expect(manager.sessionTimeRemaining).toBe(0);

    await manager.createSession(baseCredentials);

    const remaining = manager.sessionTimeRemaining;
    expect(remaining).toBeGreaterThan(0);
  });

  it('clears sessions', async () => {
    await manager.createSession(baseCredentials);

    manager.clearSession();

    expect(manager.hasActiveSession).toBe(false);
  });

  it('removes the origin key when the session is cleared', async () => {
    await manager.createSession(baseCredentials);

    manager.clearSession();

    expect(internals.originKeyManager.clearOriginKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the origin key when there is no session to clear', () => {
    // Another tab on the same namespace may still depend on the key.
    manager.clearSession();

    expect(internals.originKeyManager.clearOriginKey).not.toHaveBeenCalled();
  });

  it('waits for the origin key removal before creating the next session', async () => {
    let finishRemoval: () => void = () => undefined;
    vi.mocked(internals.originKeyManager.clearOriginKey).mockReturnValue(
      new Promise<void>((resolve) => {
        finishRemoval = resolve;
      })
    );

    await manager.createSession(baseCredentials);
    manager.clearSession();
    vi.mocked(internals.originKeyManager.getOrCreateOriginKey).mockClear();

    const created = manager.createSession(baseCredentials);
    await vi.advanceTimersByTimeAsync(0);

    // The removal has not finished, so the new session must not have picked
    // up the key that is about to be deleted.
    expect(
      internals.originKeyManager.getOrCreateOriginKey
    ).not.toHaveBeenCalled();

    finishRemoval();
    await created;

    expect(
      internals.originKeyManager.getOrCreateOriginKey
    ).toHaveBeenCalledTimes(1);
    expect(manager.hasActiveSession).toBe(true);
  });

  it('checks auto-restore availability', async () => {
    expect(manager.canAutoRestore).toBe(false);

    await manager.createSession(baseCredentials);

    expect(manager.canAutoRestore).toBe(true);
  });

  it('validates session availability', async () => {
    await manager.createSession(baseCredentials);

    await expect(manager.hasValidSession()).resolves.toBe(true);

    vi.advanceTimersByTime(25 * 60 * 60 * 1000);

    await expect(manager.hasValidSession()).resolves.toBe(false);
  });

  it('handles restore errors gracefully', async () => {
    vi.spyOn(internals.storage, 'load').mockImplementation(() => {
      throw new Error('load failed');
    });

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(mockLog.error).toHaveBeenCalled();
  });

  it('clears storage when restoreSession catches an infrastructure error', async () => {
    await manager.createSession(baseCredentials);
    vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
      undefined
    );

    const clearSpy = vi.spyOn(internals.storage, 'clear');
    await manager.restoreSession();

    expect(clearSpy).toHaveBeenCalled();
  });

  it('clears storage when session is expired', async () => {
    await manager.createSession(baseCredentials);

    // Advance past session expiry.
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);

    const clearSpy = vi.spyOn(internals.storage, 'clear');
    const result = await manager.restoreSession();

    expect(result).toBeUndefined();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('clears storage when no session data exists', async () => {
    const clearSpy = vi.spyOn(internals.storage, 'clear');
    const result = await manager.restoreSession();

    expect(result).toBeUndefined();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('propagates storage errors from refreshSession to caller', async () => {
    vi.spyOn(internals.storage, 'load').mockImplementation(() => {
      throw new Error('load failed');
    });

    await expect(manager.refreshSession()).rejects.toThrow('load failed');
  });

  it('exposes the session namespace', () => {
    expect(manager.getNamespace()).toBe(namespace);
  });

  it('propagates fingerprint generation failure from createSession', async () => {
    vi.mocked(internals.deviceBinder.generateFingerprint).mockRejectedValue(
      new Error('fingerprint failed')
    );

    await expect(manager.createSession(baseCredentials)).rejects.toThrow(
      'fingerprint failed'
    );
  });

  it('propagates encryption failure from createSession', async () => {
    vi.mocked(internals.encrypter.encrypt).mockRejectedValue(
      new Error('encrypt failed')
    );

    await expect(manager.createSession(baseCredentials)).rejects.toThrow(
      'encrypt failed'
    );
  });

  it('propagates key wrapping failure from createSession', async () => {
    vi.mocked(internals.keyWrapper.wrapCredentialsKey).mockRejectedValue(
      new Error('wrap failed')
    );

    await expect(manager.createSession(baseCredentials)).rejects.toThrow(
      'wrap failed'
    );
  });

  it('propagates origin key creation failure from createSession', async () => {
    vi.mocked(
      internals.originKeyManager.getOrCreateOriginKey
    ).mockRejectedValue(new Error('origin key failed'));

    await expect(manager.createSession(baseCredentials)).rejects.toThrow(
      'origin key failed'
    );
  });

  it('returns undefined when key unwrap fails during restore', async () => {
    await manager.createSession(baseCredentials);
    vi.mocked(internals.keyWrapper.unwrapCredentialsKey).mockRejectedValue(
      new Error('unwrap failed')
    );

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(mockLog.error).toHaveBeenCalled();
  });

  it('returns undefined when fingerprint generation fails during restore', async () => {
    await manager.createSession(baseCredentials);
    vi.mocked(internals.deviceBinder.generateFingerprint).mockRejectedValue(
      new Error('fingerprint failed')
    );

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(mockLog.error).toHaveBeenCalled();
  });

  it('returns undefined when decrypt fails during restore', async () => {
    await manager.createSession(baseCredentials);
    vi.mocked(internals.encrypter.decrypt).mockRejectedValue(
      new Error('decrypt failed')
    );

    const restored = await manager.restoreSession();

    expect(restored).toBeUndefined();
    expect(mockLog.error).toHaveBeenCalled();
  });

  describe('validateConfig', () => {
    it('throws when sessionDurationMs is zero', () => {
      expect(
        () => new SessionManager(namespace, { sessionDurationMs: 0 })
      ).toThrow('sessionDurationMs must be a finite positive number');
    });

    it('throws when sessionDurationMs is negative', () => {
      expect(
        () => new SessionManager(namespace, { sessionDurationMs: -1 })
      ).toThrow('sessionDurationMs must be a finite positive number');
    });

    it('throws when sessionDurationMs is NaN', () => {
      expect(
        () => new SessionManager(namespace, { sessionDurationMs: NaN })
      ).toThrow('sessionDurationMs must be a finite positive number');
    });

    it('throws when sessionDurationMs is Infinity', () => {
      expect(
        () => new SessionManager(namespace, { sessionDurationMs: Infinity })
      ).toThrow('sessionDurationMs must be a finite positive number');
    });

    it('uses default when sessionDurationMs is explicitly undefined', () => {
      const mgr = new SessionManager(namespace, {
        sessionDurationMs: undefined
      });
      expect(mgr.config.sessionDurationMs).toBe(24 * 60 * 60 * 1000);
    });

    it('throws when maxRefreshes is negative', () => {
      expect(() => new SessionManager(namespace, { maxRefreshes: -1 })).toThrow(
        'maxRefreshes must be a non-negative integer'
      );
    });

    it('throws when maxRefreshes is NaN', () => {
      expect(
        () => new SessionManager(namespace, { maxRefreshes: NaN })
      ).toThrow('maxRefreshes must be a non-negative integer');
    });

    it('throws when maxSessionAgeMs is zero', () => {
      expect(
        () => new SessionManager(namespace, { maxSessionAgeMs: 0 })
      ).toThrow('maxSessionAgeMs must be a finite positive number');
    });

    it('throws when maxSessionAgeMs is NaN', () => {
      expect(
        () => new SessionManager(namespace, { maxSessionAgeMs: NaN })
      ).toThrow('maxSessionAgeMs must be a finite positive number');
    });

    it('throws when maxRefreshes is fractional', () => {
      expect(
        () => new SessionManager(namespace, { maxRefreshes: 2.7 })
      ).toThrow('maxRefreshes must be a non-negative integer');
    });

    it('throws when enableActivityRefresh is not a boolean', () => {
      expect(
        () =>
          new SessionManager(namespace, {
            enableActivityRefresh: 1 as unknown as boolean
          })
      ).toThrow('enableActivityRefresh must be a boolean');
    });

    it('throws when maxSessionAgeMs is less than sessionDurationMs', () => {
      expect(
        () =>
          new SessionManager(namespace, {
            sessionDurationMs: 10000,
            maxSessionAgeMs: 5000
          })
      ).toThrow('maxSessionAgeMs must be >= sessionDurationMs');
    });
  });

  describe('refreshSession limits', () => {
    const MINUTE = 60 * 1000;

    /**
     * Replace the manager with one using the given config, with the same
     * stubbed crypto as the default manager.
     */
    const useManagerWithConfig = (config: {
      sessionDurationMs: number;
      maxSessionAgeMs: number;
    }) => {
      manager = new SessionManager(namespace, config);
      internals = manager as unknown as SessionManagerInternals;

      vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
        encryptedCredentials
      );
      vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(
        baseCredentials
      );
      vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
        deviceFingerprint
      );
      vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      });
      vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
        credentialsKey
      );
      vi.spyOn(
        internals.originKeyManager,
        'getOrCreateOriginKey'
      ).mockResolvedValue(originKeyData);
      vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
        originKeyData
      );
      vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);
    };

    const readStoredSession = (): SessionData =>
      JSON.parse(sessionStorage.getItem(`lnc-session:${namespace}`) as string);

    it('caps a refreshed session at the maximum session age', async () => {
      useManagerWithConfig({
        sessionDurationMs: 60 * MINUTE,
        maxSessionAgeMs: 90 * MINUTE
      });
      const createdAt = Date.now();
      await manager.createSession(baseCredentials);

      // A full extension from here would end at 110 minutes, past the limit.
      vi.setSystemTime(createdAt + 50 * MINUTE);
      await expect(manager.refreshSession()).resolves.toBe(true);

      expect(readStoredSession().expiresAt).toBe(createdAt + 90 * MINUTE);

      // The session stops restoring once it reaches the maximum age.
      vi.setSystemTime(createdAt + 91 * MINUTE);
      await expect(manager.restoreSession()).resolves.toBeUndefined();
    });

    it('extends by the full duration when the maximum age is further away', async () => {
      useManagerWithConfig({
        sessionDurationMs: 60 * MINUTE,
        maxSessionAgeMs: 300 * MINUTE
      });
      const createdAt = Date.now();
      await manager.createSession(baseCredentials);

      vi.setSystemTime(createdAt + 50 * MINUTE);
      await expect(manager.refreshSession()).resolves.toBe(true);

      expect(readStoredSession().expiresAt).toBe(createdAt + 110 * MINUTE);
    });

    it('returns false when the session already lasts until its maximum age', async () => {
      useManagerWithConfig({
        sessionDurationMs: 60 * MINUTE,
        maxSessionAgeMs: 90 * MINUTE
      });
      const createdAt = Date.now();
      await manager.createSession(baseCredentials);

      vi.setSystemTime(createdAt + 50 * MINUTE);
      await expect(manager.refreshSession()).resolves.toBe(true);

      // There is nothing left to extend, so a second refresh must not spend
      // another refresh or rewrite the session.
      vi.setSystemTime(createdAt + 80 * MINUTE);
      await expect(manager.refreshSession()).resolves.toBe(false);

      const stored = readStoredSession();
      expect(stored.refreshCount).toBe(1);
      expect(stored.expiresAt).toBe(createdAt + 90 * MINUTE);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Session already lasts until its maximum age'
      );
    });

    it('returns false when max refresh count is reached', async () => {
      manager = new SessionManager(namespace, { maxRefreshes: 1 });
      internals = manager as unknown as SessionManagerInternals;

      vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
        encryptedCredentials
      );
      vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(
        baseCredentials
      );
      vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
        deviceFingerprint
      );
      vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      });
      vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
        credentialsKey
      );
      vi.spyOn(
        internals.originKeyManager,
        'getOrCreateOriginKey'
      ).mockResolvedValue(originKeyData);
      vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
        originKeyData
      );
      vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);

      await manager.createSession(baseCredentials);

      // First refresh succeeds (refreshCount goes from 0 to 1).
      const first = await manager.refreshSession();
      expect(first).toBe(true);

      // Second refresh is blocked (refreshCount is now 1 which equals maxRefreshes).
      const second = await manager.refreshSession();
      expect(second).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Maximum refresh count reached'
      );
    });

    it('returns false when max session age is exceeded', async () => {
      const shortAge = 2 * 60 * 60 * 1000; // 2 hours
      manager = new SessionManager(namespace, {
        sessionDurationMs: 1 * 60 * 60 * 1000, // 1 hour
        maxSessionAgeMs: shortAge
      });
      internals = manager as unknown as SessionManagerInternals;

      vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
        encryptedCredentials
      );
      vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(
        baseCredentials
      );
      vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
        deviceFingerprint
      );
      vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      });
      vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
        credentialsKey
      );
      vi.spyOn(
        internals.originKeyManager,
        'getOrCreateOriginKey'
      ).mockResolvedValue(originKeyData);
      vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
        originKeyData
      );
      vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);

      await manager.createSession(baseCredentials);

      // Advance past the max session age.
      vi.advanceTimersByTime(shortAge + 1);

      const result = await manager.refreshSession();
      expect(result).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith('Maximum session age exceeded');
    });

    it('returns false when session age equals maxSessionAgeMs exactly', async () => {
      const shortAge = 2 * 60 * 60 * 1000; // 2 hours
      manager = new SessionManager(namespace, {
        sessionDurationMs: 1 * 60 * 60 * 1000,
        maxSessionAgeMs: shortAge
      });
      internals = manager as unknown as SessionManagerInternals;

      vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
        encryptedCredentials
      );
      vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(
        baseCredentials
      );
      vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
        deviceFingerprint
      );
      vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      });
      vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
        credentialsKey
      );
      vi.spyOn(
        internals.originKeyManager,
        'getOrCreateOriginKey'
      ).mockResolvedValue(originKeyData);
      vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
        originKeyData
      );
      vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);

      await manager.createSession(baseCredentials);

      // Advance to exactly the max session age boundary.
      vi.advanceTimersByTime(shortAge);

      const result = await manager.refreshSession();
      expect(result).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith('Maximum session age exceeded');
    });

    it('returns false immediately when maxRefreshes is 0', async () => {
      manager = new SessionManager(namespace, { maxRefreshes: 0 });
      internals = manager as unknown as SessionManagerInternals;

      vi.spyOn(internals.encrypter, 'encrypt').mockResolvedValue(
        encryptedCredentials
      );
      vi.spyOn(internals.encrypter, 'decrypt').mockResolvedValue(
        baseCredentials
      );
      vi.spyOn(internals.deviceBinder, 'generateFingerprint').mockResolvedValue(
        deviceFingerprint
      );
      vi.spyOn(internals.keyWrapper, 'wrapCredentialsKey').mockResolvedValue({
        keyB64: 'wrapped-origin-key',
        ivB64: 'wrapped-origin-iv'
      });
      vi.spyOn(internals.keyWrapper, 'unwrapCredentialsKey').mockResolvedValue(
        credentialsKey
      );
      vi.spyOn(
        internals.originKeyManager,
        'getOrCreateOriginKey'
      ).mockResolvedValue(originKeyData);
      vi.spyOn(internals.originKeyManager, 'loadOriginKey').mockResolvedValue(
        originKeyData
      );
      vi.spyOn(internals.originKeyManager, 'isExpired').mockReturnValue(false);

      await manager.createSession(baseCredentials);

      const result = await manager.refreshSession();
      expect(result).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Maximum refresh count reached'
      );
    });
  });

  it('returns false when session expires between precondition check and restore', async () => {
    await manager.createSession(baseCredentials);

    // First storage.load() in refreshSession returns valid (non-expired) data
    // so precondition checks pass. Then advance time past expiry so that
    // restoreSessionOrThrow sees the session as expired and returns undefined.
    const originalLoad = internals.storage.load.bind(internals.storage);
    let loadCount = 0;
    vi.spyOn(internals.storage, 'load').mockImplementation(() => {
      loadCount++;
      if (loadCount === 2) {
        // Simulate time advancing past expiry before the restore reads.
        vi.advanceTimersByTime(25 * 60 * 60 * 1000);
      }
      return originalLoad();
    });

    const result = await manager.refreshSession();
    expect(result).toBe(false);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Refresh aborted: session could not be restored'
    );
  });

  describe('refreshSession error propagation', () => {
    it('propagates encryption errors during re-encryption', async () => {
      await manager.createSession(baseCredentials);

      // First encrypt call (createSession) already resolved. The next one
      // (inside refreshSession re-encryption) rejects.
      vi.mocked(internals.encrypter.encrypt).mockRejectedValueOnce(
        new Error('re-encrypt failed')
      );

      await expect(manager.refreshSession()).rejects.toThrow(
        're-encrypt failed'
      );
    });

    it('propagates key wrapping errors during re-wrap', async () => {
      await manager.createSession(baseCredentials);

      // First wrapCredentialsKey call (createSession) already resolved. The
      // next one (inside refreshSession re-wrap) rejects.
      vi.mocked(internals.keyWrapper.wrapCredentialsKey).mockRejectedValueOnce(
        new Error('wrap failed')
      );

      await expect(manager.refreshSession()).rejects.toThrow('wrap failed');
    });

    it('propagates decrypt errors from restoreSessionOrThrow', async () => {
      await manager.createSession(baseCredentials);

      vi.mocked(internals.encrypter.decrypt).mockRejectedValueOnce(
        new Error('decrypt failed')
      );

      await expect(manager.refreshSession()).rejects.toThrow('decrypt failed');
    });
  });
});
