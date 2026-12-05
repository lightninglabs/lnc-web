import {
  AuthenticationInfo,
  UnlockOptions
} from '../types/lightningNodeConnect';
import { CredentialStore } from '../types/lnc';
import { createLogger } from '../util/log';
import { AuthStrategy } from './authStrategy';
import { CredentialCache } from './credentialCache';
import { SessionCoordinator } from './sessionCoordinator';
import { StrategyManager } from './strategyManager';

const log = createLogger('AuthenticationCoordinator');

/**
 * The keys that will be persisted to the credential store.
 */
const KEYS_TO_PERSIST: (keyof CredentialStore)[] = [
  'localKey',
  'remoteKey',
  'pairingPhrase',
  'serverHost'
];

/**
 * Coordinates authentication operations across strategies, cache, and sessions.
 */
export class AuthenticationCoordinator {
  private activeStrategy?: AuthStrategy;
  private sessionRestored = false;
  // Set by a new pairing or a password or passkey unlock, and consumed by the
  // connection that follows. A session is only created when this is set.
  private needsNewSession = false;
  private initializeCachePromise?: Promise<void>;

  constructor(
    private strategyManager: StrategyManager,
    private credentialCache: CredentialCache,
    private sessionCoordinator: SessionCoordinator
  ) {
    this.initializeCachePromise = this.initializeCache();
  }

  /**
   * Check if the credential store is currently unlocked
   */
  get isUnlocked(): boolean {
    return !!this.activeStrategy && this.activeStrategy.isUnlocked;
  }

  /**
   * Get the active strategy used for authentication
   */
  getActiveStrategy(): AuthStrategy | undefined {
    return this.activeStrategy;
  }

  /**
   * Clear the auth state. The strategies are locked as well, so the stored
   * credentials can't be decrypted again without a new unlock.
   */
  clearSession(): void {
    this.credentialCache.clear();
    this.sessionCoordinator.clearSession();
    this.strategyManager.lockAll();
    this.sessionRestored = false;
    this.needsNewSession = false;
    this.activeStrategy = undefined;
    log.info('Cleared session state');
  }

  /**
   * Unlock the credential store using the specified method.
   *
   * When the session strategy already restored credentials via tryAutoRestore(),
   * the cache is already populated and the crypto pipeline does not need to run
   * again. This avoids redundant device-fingerprint, origin-key, unwrap, and
   * decrypt operations that would otherwise fire on every unlock({session}) call.
   */
  async unlock(options: UnlockOptions): Promise<boolean> {
    try {
      await this.waitForSessionRestoration();

      // Session credentials were already restored and cached — nothing to do.
      // This short-circuit is intentionally session-only. A password or passkey
      // unlock after a session restore is a deliberate strategy switch and
      // should proceed normally, replacing activeStrategy.
      //
      // The shortcut only applies while the session is still the active
      // strategy. After a new pairing or a password or passkey unlock, a
      // session login goes through the strategy so it becomes active again.
      //
      // A restored session can expire while the page stays open. That case
      // falls through to the session strategy, which rejects it.
      if (
        options.method === 'session' &&
        this.sessionRestored &&
        this.activeStrategy?.method === 'session' &&
        this.sessionCoordinator.hasActiveSession
      ) {
        return true;
      }

      const strategy = this.strategyManager.getStrategy(options.method);
      if (!strategy) {
        log.error(`Authentication method '${options.method}' not supported`);
        return false;
      }

      const success = await strategy.unlock(options);
      if (!success) {
        log.error(`Failed to unlock with ${options.method}`);
        return false;
      }

      this.activeStrategy = strategy;

      await this.loadCredentialsFromStrategy(strategy);

      // The user just authenticated, so the next connection starts a new
      // session. A session unlock is not a new authentication. It puts the
      // session's own credentials back, so a session still owed from earlier
      // has nothing new to store and is dropped.
      this.needsNewSession = strategy.method !== 'session';

      return true;
    } catch (error) {
      log.error('Unlock failed:', error);
      this.credentialCache.clear();
      this.activeStrategy = undefined;
      return false;
    }
  }

  /**
   * Get authentication information based on the current state of the credential store
   */
  async getAuthenticationInfo(): Promise<AuthenticationInfo> {
    await this.waitForSessionRestoration();

    const hasStoredCredentials = this.strategyManager.hasAnyCredentials;
    const hasActiveSession = this.sessionCoordinator.hasActiveSession;
    const sessionTimeRemaining =
      await this.sessionCoordinator.getTimeRemaining();

    const passkeyStrategy = this.strategyManager.getStrategy('passkey');
    const supportsPasskeys = !!passkeyStrategy && passkeyStrategy.isSupported;
    const hasPasskey =
      supportsPasskeys && passkeyStrategy?.hasStoredAuthData?.() === true;

    return {
      isUnlocked: this.isUnlocked,
      hasStoredCredentials,
      hasActiveSession,
      sessionTimeRemaining,
      supportsPasskeys,
      hasPasskey,
      preferredUnlockMethod: this.strategyManager.preferredMethod,
      passkeyCredentialId: hasPasskey
        ? passkeyStrategy?.getCredentialId?.()
        : undefined
    };
  }

  /**
   * Try to automatically restore the credential store from the session.
   * Delegates the actual restore to SessionCoordinator which performs a
   * single restoreSession call and starts the refresh manager on success.
   */
  async tryAutoRestore(): Promise<boolean> {
    if (!this.sessionCoordinator.isSessionAvailable || this.sessionRestored) {
      return false;
    }

    const sessionStrategy = this.strategyManager.getStrategy('session');
    if (!sessionStrategy) {
      return false;
    }

    try {
      // Delegate the restore to SessionCoordinator, which calls
      // restoreSession exactly once and starts the refresh manager.
      const credentials = await this.sessionCoordinator.tryAutoRestore();
      if (!credentials) {
        return false;
      }

      this.credentialCache.hydrateFromSession(credentials);
      this.sessionRestored = true;
      this.activeStrategy = sessionStrategy;

      return true;
    } catch (error) {
      log.error('Auto-restore failed:', error);
    }

    return false;
  }

  /**
   * Mark the cached credentials as coming from a new pairing instead of the
   * restored session, so the connection that follows stores a session for
   * them. Without this the restored session would be kept and a reload would
   * bring back the previous pairing.
   */
  beginPairing(): void {
    this.needsNewSession = true;

    if (this.activeStrategy?.method === 'session') {
      this.activeStrategy = undefined;
    }
  }

  /**
   * Undo beginPairing() for a pairing that did not connect. A pairing that
   * failed is not an authentication, so the next connection must not store a
   * session for it.
   */
  cancelPairing(): void {
    this.needsNewSession = false;
  }

  /**
   * Create a new session from the current CredentialCache contents.
   * Only creates the session — does not persist credentials to a strategy.
   *
   * A session is only created for the first connection after a new pairing
   * or a password or passkey unlock. A session login, or a reconnect on a
   * page that is already authenticated, keeps the stored session. Replacing
   * it would restart its lifetime and refresh count without the user
   * authenticating again.
   */
  async createSessionAfterConnection(): Promise<void> {
    if (!this.needsNewSession) {
      return;
    }

    if (this.sessionCoordinator.isSessionAvailable) {
      await this.sessionCoordinator.createSession({
        localKey: this.getCachedCredential('localKey'),
        remoteKey: this.getCachedCredential('remoteKey'),
        pairingPhrase: this.getCachedCredential('pairingPhrase'),
        serverHost: this.getCachedCredential('serverHost')
      });
    }

    // Only cleared once the session is stored, so a failed attempt is tried
    // again on the next connection.
    this.needsNewSession = false;
  }

  /**
   * Get the cached credential
   */
  private getCachedCredential(key: string): string {
    return this.credentialCache.get(key) || '';
  }

  /**
   * Initialize the credential cache
   */
  private async initializeCache(): Promise<void> {
    await this.tryAutoRestore();

    if (!this.sessionRestored && this.activeStrategy) {
      await this.loadCredentialsFromStrategy(this.activeStrategy);
    }
  }

  /**
   * Wait for the background session restoration to complete. Called
   * internally by unlock() and getAuthenticationInfo(), and externally
   * by pair() to prevent a race with the constructor's async
   * initializeCache().
   */
  async waitForSessionRestoration(): Promise<void> {
    if (!this.sessionCoordinator.isSessionAvailable || this.sessionRestored) {
      return;
    }

    if (this.initializeCachePromise) {
      await this.initializeCachePromise;
    } else {
      await this.tryAutoRestore();
    }
  }

  /**
   * Persist the cached credentials to the strategy. Attempts all keys even if
   * some fail, then throws an aggregate error if any persistence failed so the
   * caller can handle partial persistence appropriately. Also sets the active
   * strategy so subsequent session creation uses the same non-session strategy.
   */
  async persistCachedCredentials(strategy: AuthStrategy): Promise<void> {
    this.activeStrategy = strategy;
    if (strategy.method === 'session') {
      return;
    }

    const failures: string[] = [];

    for (const key of KEYS_TO_PERSIST) {
      const value = this.credentialCache.get(key);
      if (value) {
        try {
          await strategy.setCredential(key, value);
        } catch (error) {
          log.error(`Failed to persist ${key}:`, error);
          failures.push(key);
        }
      }
    }

    if (failures.length > 0) {
      throw new Error(`Failed to persist credentials: ${failures.join(', ')}`);
    }
  }

  /**
   * Load credentials from the strategy into the cache. Attempts all keys
   * even if some fail, then throws an aggregate error so the caller knows
   * the cache may be incomplete.
   */
  private async loadCredentialsFromStrategy(
    strategy: AuthStrategy
  ): Promise<void> {
    const failures: string[] = [];

    for (const key of KEYS_TO_PERSIST) {
      try {
        const value = await strategy.getCredential(key);
        if (value) {
          this.credentialCache.set(key, value);
        }
      } catch (error) {
        log.error(`Failed to load credential ${key}:`, error);
        failures.push(key);
      }
    }

    if (failures.length > 0) {
      throw new Error(`Failed to load credentials: ${failures.join(', ')}`);
    }
  }
}
