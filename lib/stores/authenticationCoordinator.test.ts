import { describe, expect, it, Mock, vi } from 'vitest';
import { AuthenticationCoordinator } from './authenticationCoordinator';
import { AuthStrategy } from './authStrategy';
import { CredentialCache } from './credentialCache';
import { SessionCoordinator } from './sessionCoordinator';
import { StrategyManager } from './strategyManager';

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}));

vi.mock('../util/log', () => ({
  createLogger: vi.fn(() => mockLog)
}));

const createStrategy = (method: AuthStrategy['method']) => ({
  method,
  isSupported: true,
  isUnlocked: true,
  hasAnyCredentials: false,
  unlock: vi.fn().mockResolvedValue(true),
  getCredential: vi.fn().mockResolvedValue(undefined),
  setCredential: vi.fn().mockResolvedValue(undefined),
  clear: vi.fn(),
  hasStoredAuthData: vi.fn(),
  getCredentialId: vi.fn()
});

const createSessionCoordinator = (overrides?: Partial<SessionCoordinator>) => {
  const base = {
    isSessionAvailable: true,
    createSession: vi.fn().mockResolvedValue(undefined),
    hasActiveSession: false,
    getTimeRemaining: vi.fn().mockResolvedValue(0),
    clearSession: vi.fn(),
    tryAutoRestore: vi.fn().mockResolvedValue({
      localKey: 'local',
      remoteKey: 'remote',
      pairingPhrase: 'pairing',
      serverHost: 'server'
    }),
    getSessionManager: vi.fn().mockReturnValue({
      config: { sessionDurationMs: 1000 }
    })
  };

  return Object.assign(base, overrides) as unknown as SessionCoordinator &
    Partial<SessionCoordinator> & {
      createSession: Mock;
      getTimeRemaining: Mock;
      clearSession: Mock;
      tryAutoRestore: Mock;
      getSessionManager: Mock;
    } & Partial<SessionCoordinator>;
};

describe('AuthenticationCoordinator', () => {
  it('returns false when strategy is missing', async () => {
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(undefined)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });

    expect(result).toBe(false);
  });

  it('returns false when unlock fails', async () => {
    const strategy = createStrategy('password');
    strategy.unlock.mockResolvedValue(false);

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });

    expect(result).toBe(false);
  });

  it('returns false when unlock throws', async () => {
    const strategy = createStrategy('password');
    strategy.unlock.mockRejectedValue(new Error('boom'));

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });

    expect(result).toBe(false);
    expect(mockLog.error).toHaveBeenCalled();
  });

  it('clears cache when loadCredentialsFromStrategy throws', async () => {
    const strategy = createStrategy('password');
    // First two keys succeed, third throws — simulating partial load.
    let callCount = 0;
    strategy.getCredential.mockImplementation(async () => {
      callCount++;
      if (callCount === 3) {
        throw new Error('storage corrupted');
      }
      return `value-${callCount}`;
    });

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });

    expect(result).toBe(false);
    expect(coordinator.isUnlocked).toBe(false);
    // Cache must be empty after partial load failure.
    expect(cache.get('localKey')).toBeUndefined();
    expect(cache.get('remoteKey')).toBeUndefined();
  });

  it('loads credentials into cache on unlock (no persist or session side effects)', async () => {
    const strategy = createStrategy('password');
    strategy.getCredential.mockImplementation(async (key: string) => {
      return `value-${key}`;
    });

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: true,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });

    expect(result).toBe(true);
    // unlock() only loads credentials into cache — no persist or session creation.
    expect(strategy.setCredential).not.toHaveBeenCalled();
    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    expect(cache.get('pairingPhrase')).toBe('value-pairingPhrase');
  });

  it('returns the active strategy after unlock', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });

    expect(coordinator.getActiveStrategy()).toBe(strategy);
  });

  it('logs when loading credentials fails', async () => {
    const strategy = createStrategy('password');
    strategy.getCredential.mockRejectedValue(new Error('boom'));

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });

    expect(mockLog.error).toHaveBeenCalled();
  });

  it('persistCachedCredentials throws when persistence fails', async () => {
    const strategy = createStrategy('password');
    strategy.setCredential.mockRejectedValue(new Error('boom'));

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await expect(
      coordinator.persistCachedCredentials(strategy)
    ).rejects.toThrow('Failed to persist credentials: localKey');
    expect(mockLog.error).toHaveBeenCalledWith(
      'Failed to persist localKey:',
      expect.any(Error)
    );
  });

  it('attempts all keys and reports all failures in persistence', async () => {
    const strategy = createStrategy('password');
    strategy.setCredential.mockRejectedValue(new Error('storage full'));

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    cache.set('remoteKey', 'remote');
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await expect(
      coordinator.persistCachedCredentials(strategy)
    ).rejects.toThrow('localKey');
    // Both cached keys should have been attempted despite individual failures.
    expect(strategy.setCredential).toHaveBeenCalledTimes(2);
  });

  it('skips persistence for session strategy', async () => {
    const strategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'session'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({ method: 'session' });

    expect(result).toBe(true);
    expect(strategy.setCredential).not.toHaveBeenCalled();
  });

  it('returns authentication info with session state', async () => {
    const passkeyStrategy = createStrategy('passkey');
    passkeyStrategy.hasStoredAuthData.mockReturnValue(true);

    const strategyManager = {
      getStrategy: vi.fn((method: string) => {
        if (method === 'passkey') return passkeyStrategy;
        return undefined;
      }),
      hasAnyCredentials: true,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      hasActiveSession: true,
      getTimeRemaining: vi.fn().mockResolvedValue(1234)
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const info = await coordinator.getAuthenticationInfo();

    expect(info.hasActiveSession).toBe(true);
    expect(info.sessionTimeRemaining).toBe(1234);
    expect(info.supportsPasskeys).toBe(true);
    expect(info.hasPasskey).toBe(true);
  });

  it('returns passkeyCredentialId from strategy when hasPasskey is true', async () => {
    const passkeyStrategy = createStrategy('passkey');
    passkeyStrategy.hasStoredAuthData.mockReturnValue(true);
    passkeyStrategy.getCredentialId = vi.fn().mockReturnValue('cred-id-abc');

    const strategyManager = {
      getStrategy: vi.fn((method: string) => {
        if (method === 'passkey') return passkeyStrategy;
        return undefined;
      }),
      hasAnyCredentials: true,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const info = await coordinator.getAuthenticationInfo();

    expect(info.passkeyCredentialId).toBe('cred-id-abc');
  });

  it('returns undefined passkeyCredentialId when strategy has no getCredentialId', async () => {
    const passkeyStrategy = createStrategy('passkey');
    passkeyStrategy.hasStoredAuthData.mockReturnValue(true);
    delete (passkeyStrategy as any).getCredentialId;

    const strategyManager = {
      getStrategy: vi.fn((method: string) => {
        if (method === 'passkey') return passkeyStrategy;
        return undefined;
      }),
      hasAnyCredentials: true,
      preferredMethod: 'password'
    } as unknown as StrategyManager;

    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const info = await coordinator.getAuthenticationInfo();

    expect(info.hasPasskey).toBe(true);
    expect(info.passkeyCredentialId).toBeUndefined();
  });

  it('skips session restoration when sessions are unavailable', async () => {
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(undefined),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await expect(coordinator.getAuthenticationInfo()).resolves.toMatchObject({
      hasStoredCredentials: false
    });
  });

  it('falls back to manual auto-restore when cache init is missing', async () => {
    const sessionStrategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy),
      hasAnyCredentials: false,
      preferredMethod: 'session'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const tryRestoreSpy = vi.spyOn(coordinator, 'tryAutoRestore');
    (
      coordinator as unknown as { initializeCachePromise?: Promise<void> }
    ).initializeCachePromise = undefined;

    await coordinator.getAuthenticationInfo();

    expect(tryRestoreSpy).toHaveBeenCalled();
  });

  it('initializes cache from active strategy when no session is restored', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    // Use a coordinator whose tryAutoRestore returns undefined (failure) so
    // that the constructor's initializeCache does not set sessionRestored.
    const sessionCoordinator = createSessionCoordinator({
      tryAutoRestore: vi.fn().mockResolvedValue(undefined)
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // Wait for the constructor's initializeCache to finish.
    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    // Set up state: an active strategy but no session restored.
    (
      coordinator as unknown as { activeStrategy?: AuthStrategy }
    ).activeStrategy = strategy;
    (coordinator as unknown as { sessionRestored: boolean }).sessionRestored =
      false;

    const loadSpy = vi.spyOn(
      coordinator as unknown as {
        loadCredentialsFromStrategy: () => Promise<void>;
      },
      'loadCredentialsFromStrategy'
    );

    await (
      coordinator as unknown as { initializeCache: () => Promise<void> }
    ).initializeCache();

    expect(loadSpy).toHaveBeenCalled();
  });

  it('restores session credentials during auto-restore', async () => {
    const sessionStrategy = createStrategy('session');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const restored = await coordinator.tryAutoRestore();

    expect(restored).toBe(true);
    expect(cache.get('localKey')).toBe('local');
  });

  it('short-circuits unlock({session}) when tryAutoRestore already succeeded', async () => {
    const sessionStrategy = createStrategy('session');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      hasActiveSession: true
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // Wait for auto-restore to complete (populates cache + sets sessionRestored).
    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    // Subsequent unlock({session}) should short-circuit without calling
    // strategy.unlock() or the crypto restore pipeline.
    const result = await coordinator.unlock({ method: 'session' });

    expect(result).toBe(true);
    expect(sessionStrategy.unlock).not.toHaveBeenCalled();
    expect(cache.get('localKey')).toBe('local');
  });

  it('rejects unlock({session}) once the restored session has expired', async () => {
    const sessionStrategy = createStrategy('session');
    // The strategy cannot restore an expired session.
    sessionStrategy.unlock.mockResolvedValue(false);

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      hasActiveSession: true
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    // The page stays open until the session expires.
    (sessionCoordinator as { hasActiveSession: boolean }).hasActiveSession =
      false;

    const result = await coordinator.unlock({ method: 'session' });

    expect(result).toBe(false);
    expect(sessionStrategy.unlock).toHaveBeenCalledTimes(1);
    // Credentials loaded earlier stay in memory for the open connection.
    expect(cache.get('localKey')).toBe('local');
  });

  it('handles auto-restore failures gracefully', async () => {
    const sessionStrategy = createStrategy('session');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      tryAutoRestore: vi.fn().mockRejectedValue(new Error('boom'))
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // Wait for the constructor's initializeCache to settle.
    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    await expect(coordinator.tryAutoRestore()).resolves.toBe(false);
    expect(mockLog.error).toHaveBeenCalled();
  });

  it('creates session after connection without persisting to strategy', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    cache.set('remoteKey', 'remote');
    cache.set('pairingPhrase', 'pairing');
    cache.set('serverHost', 'server');

    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // A session is only created after a new pairing or unlock.
    coordinator.beginPairing();

    await coordinator.createSessionAfterConnection();

    // createSessionAfterConnection only creates the session — no strategy persistence.
    expect(strategy.setCredential).not.toHaveBeenCalled();
    expect(sessionCoordinator.createSession).toHaveBeenCalled();
  });

  it('keeps the restored session after connecting with it', async () => {
    const sessionStrategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // Wait for auto-restore to complete so the session is the active strategy.
    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    await coordinator.createSessionAfterConnection();

    // Replacing the session here would restart its lifetime and refresh count.
    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('keeps the session after connecting with a session unlock', async () => {
    const sessionStrategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      tryAutoRestore: vi.fn().mockResolvedValue(undefined)
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await expect(coordinator.unlock({ method: 'session' })).resolves.toBe(true);
    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('creates a new session after pairing replaces a restored session', async () => {
    const sessionStrategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    // pair() replaces the restored credentials with the new pairing.
    coordinator.beginPairing();
    cache.set('pairingPhrase', 'new pairing');
    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ pairingPhrase: 'new pairing' })
    );
  });

  describe('session creation after a new authentication', () => {
    const setup = async (
      sessionOverrides?: Parameters<typeof createSessionCoordinator>[0]
    ) => {
      const passwordStrategy = createStrategy('password');
      const strategyManager = {
        getStrategy: vi.fn().mockReturnValue(passwordStrategy),
        lockAll: vi.fn()
      } as unknown as StrategyManager;
      const sessionCoordinator = createSessionCoordinator({
        tryAutoRestore: vi.fn().mockResolvedValue(undefined),
        ...sessionOverrides
      } as never);
      const coordinator = new AuthenticationCoordinator(
        strategyManager,
        new CredentialCache(),
        sessionCoordinator
      );
      await (
        coordinator as unknown as { initializeCachePromise: Promise<void> }
      ).initializeCachePromise;

      return { coordinator, sessionCoordinator };
    };

    it('creates a session only on the first connection after a password unlock', async () => {
      const { coordinator, sessionCoordinator } = await setup();
      await coordinator.unlock({ method: 'password', password: 'pw' });

      await coordinator.createSessionAfterConnection();
      // A later reconnect must not replace the session, which would restart
      // its lifetime without the user authenticating again.
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(1);
    });

    it('creates a new session after each password unlock', async () => {
      const { coordinator, sessionCoordinator } = await setup();

      await coordinator.unlock({ method: 'password', password: 'pw' });
      await coordinator.createSessionAfterConnection();
      await coordinator.unlock({ method: 'password', password: 'pw' });
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(2);
    });

    it('does not create a session without a new authentication', async () => {
      const { coordinator, sessionCoordinator } = await setup();

      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    });

    it('tries again on the next connection when creating the session failed', async () => {
      const { coordinator, sessionCoordinator } = await setup();
      sessionCoordinator.createSession.mockRejectedValueOnce(
        new Error('session failed')
      );
      await coordinator.unlock({ method: 'password', password: 'pw' });

      await expect(coordinator.createSessionAfterConnection()).rejects.toThrow(
        'session failed'
      );
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(2);
    });

    it('does not create a session once the session state has been cleared', async () => {
      const { coordinator, sessionCoordinator } = await setup();
      await coordinator.unlock({ method: 'password', password: 'pw' });

      coordinator.clearSession();
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    });

    it('does not create a session after a pairing that failed', async () => {
      const { coordinator, sessionCoordinator } = await setup();

      coordinator.beginPairing();
      // pair() reports that connecting failed.
      coordinator.cancelPairing();
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    });

    it('drops a pending session when the user logs in with a session instead', async () => {
      const sessionStrategy = createStrategy('session');
      const strategyManager = {
        getStrategy: vi.fn().mockReturnValue(sessionStrategy),
        lockAll: vi.fn()
      } as unknown as StrategyManager;
      const sessionCoordinator = createSessionCoordinator({
        hasActiveSession: true
      } as never);
      const coordinator = new AuthenticationCoordinator(
        strategyManager,
        new CredentialCache(),
        sessionCoordinator
      );
      await (
        coordinator as unknown as { initializeCachePromise: Promise<void> }
      ).initializeCachePromise;

      // A new pairing was started on a page that had restored a session, and
      // it never got as far as storing a session of its own.
      coordinator.beginPairing();

      // The session unlock puts the session's own credentials back, so the
      // connection that follows has nothing new to store.
      await expect(coordinator.unlock({ method: 'session' })).resolves.toBe(
        true
      );
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    });

    it('does not create a session when the unlock failed', async () => {
      const { coordinator, sessionCoordinator } = await setup();
      const strategy = coordinator as unknown as {
        strategyManager: {
          getStrategy: () => ReturnType<typeof createStrategy>;
        };
      };
      strategy.strategyManager.getStrategy().unlock.mockResolvedValue(false);

      await coordinator.unlock({ method: 'password', password: 'wrong' });
      await coordinator.createSessionAfterConnection();

      expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
    });
  });

  it('unlocks through the session strategy after pairing replaced a restored session', async () => {
    const sessionStrategy = createStrategy('session');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(sessionStrategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      hasActiveSession: true
    } as never);

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    // pair() stores a session for the new pairing.
    coordinator.beginPairing();
    await coordinator.createSessionAfterConnection();
    expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(1);

    // A session login afterwards must end up unlocked and keep that session.
    await expect(coordinator.unlock({ method: 'session' })).resolves.toBe(true);
    expect(sessionStrategy.unlock).toHaveBeenCalledTimes(1);
    expect(coordinator.isUnlocked).toBe(true);

    await coordinator.createSessionAfterConnection();
    expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(1);
  });

  it('keeps a password strategy active when pairing begins', async () => {
    const passwordStrategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(passwordStrategy)
    } as unknown as StrategyManager;
    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      new CredentialCache(),
      createSessionCoordinator({
        tryAutoRestore: vi.fn().mockResolvedValue(undefined)
      } as never)
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });
    coordinator.beginPairing();

    expect(coordinator.getActiveStrategy()).toBe(passwordStrategy);
  });

  it('creates a new session after a password unlock replaces a restored session', async () => {
    const sessionStrategy = createStrategy('session');
    const passwordStrategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn((method: string) =>
        method === 'session' ? sessionStrategy : passwordStrategy
      )
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await (coordinator as unknown as { initializeCachePromise: Promise<void> })
      .initializeCachePromise;

    await expect(
      coordinator.unlock({ method: 'password', password: 'pw' })
    ).resolves.toBe(true);
    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).toHaveBeenCalledTimes(1);
  });

  it('does not create a session during unlock', async () => {
    const strategy = createStrategy('password');
    strategy.getCredential.mockResolvedValue(undefined);
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });

    // unlock() no longer creates sessions as a side effect.
    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('skips session creation when sessions are disabled', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });

    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('skips session creation when credentials are not unlocked', async () => {
    const strategy = createStrategy('password');
    strategy.isUnlocked = false;

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.unlock({ method: 'password', password: 'pw' });

    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('persistCachedCredentials sets activeStrategy on the coordinator', async () => {
    const strategy = createStrategy('password');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.persistCachedCredentials(strategy);

    expect(coordinator.getActiveStrategy()).toBe(strategy);
    expect(strategy.setCredential).toHaveBeenCalledWith('localKey', 'local');
  });

  it('persistCachedCredentials skips persistence when strategy is session', async () => {
    const strategy = createStrategy('session');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    await coordinator.persistCachedCredentials(strategy);

    expect(coordinator.getActiveStrategy()).toBe(strategy);
    expect(strategy.setCredential).not.toHaveBeenCalled();
  });

  it('unlock succeeds without session side effects even when sessions are available', async () => {
    const strategy = createStrategy('password');
    strategy.getCredential.mockResolvedValue(undefined);
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy),
      hasAnyCredentials: false,
      preferredMethod: 'password'
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    const result = await coordinator.unlock({
      method: 'password',
      password: 'pw'
    });
    expect(result).toBe(true);
    // unlock() no longer triggers session creation.
    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('creates a session after connection with empty cache values', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // A session is only created after a new pairing or unlock.
    coordinator.beginPairing();

    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        localKey: '',
        remoteKey: '',
        pairingPhrase: '',
        serverHost: ''
      })
    );
  });

  it('skips session creation after connection when sessions are unavailable', async () => {
    const strategyManager = {
      getStrategy: vi.fn()
    } as unknown as StrategyManager;
    const sessionCoordinator = createSessionCoordinator({
      isSessionAvailable: false
    });

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      new CredentialCache(),
      sessionCoordinator
    );

    // Pairing marks a new session as needed, so only availability blocks it.
    coordinator.beginPairing();

    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).not.toHaveBeenCalled();
  });

  it('creates a session after connection with cached values', async () => {
    const strategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    cache.set('remoteKey', 'remote');
    cache.set('pairingPhrase', 'pairing');
    cache.set('serverHost', 'server');
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // A session is only created after a new pairing or unlock.
    coordinator.beginPairing();

    await coordinator.createSessionAfterConnection();

    expect(sessionCoordinator.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        localKey: 'local',
        remoteKey: 'remote',
        pairingPhrase: 'pairing',
        serverHost: 'server'
      })
    );
  });

  it('createSessionAfterConnection propagates session creation errors', async () => {
    const strategy = createStrategy('password');

    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(strategy)
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    cache.set('localKey', 'local');
    cache.set('remoteKey', 'remote');

    const sessionCoordinator = createSessionCoordinator();
    sessionCoordinator.createSession.mockRejectedValue(new Error('boom'));

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    // A session is only created after a new pairing or unlock.
    coordinator.beginPairing();

    await expect(coordinator.createSessionAfterConnection()).rejects.toThrow(
      'boom'
    );
  });

  it('clears session state', () => {
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(undefined),
      lockAll: vi.fn()
    } as unknown as StrategyManager;
    const cache = new CredentialCache();
    const sessionCoordinator = createSessionCoordinator();

    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      cache,
      sessionCoordinator
    );

    coordinator.clearSession();

    expect(sessionCoordinator.clearSession).toHaveBeenCalled();
  });

  it('locks the strategies when the session state is cleared', async () => {
    const passwordStrategy = createStrategy('password');
    const strategyManager = {
      getStrategy: vi.fn().mockReturnValue(passwordStrategy),
      lockAll: vi.fn()
    } as unknown as StrategyManager & { lockAll: ReturnType<typeof vi.fn> };
    const coordinator = new AuthenticationCoordinator(
      strategyManager,
      new CredentialCache(),
      createSessionCoordinator({
        tryAutoRestore: vi.fn().mockResolvedValue(undefined)
      } as never)
    );
    await coordinator.unlock({ method: 'password', password: 'pw' });

    coordinator.clearSession();

    // Without this the strategy would keep its key and could still decrypt
    // the stored credentials after a logout.
    expect(strategyManager.lockAll).toHaveBeenCalledTimes(1);
  });
});
