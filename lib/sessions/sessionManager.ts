import { SessionConfig } from '../types/lightningNodeConnect';
import { createLogger } from '../util/log';
import { CredentialsEncrypter } from './crypto/CredentialsEncrypter';
import { KeyWrapper, SessionBinding } from './crypto/KeyWrapper';
import CryptoService from './cryptoService';
import { DeviceBinder } from './device/DeviceBinder';
import { OriginKeyManager } from './origin/OriginKeyManager';
import { SessionStorage } from './storage/sessionStorage';
import { SessionCredentials, SessionData, SessionMetadata } from './types';

const log = createLogger('SessionManager');

const DEFAULT_CONFIG: Readonly<Required<SessionConfig>> = Object.freeze({
  sessionDurationMs: 24 * 60 * 60 * 1000, // 24 hours
  enableActivityRefresh: true,
  maxRefreshes: 10,
  maxSessionAgeMs: 7 * 24 * 60 * 60 * 1000 // 7 days
});

/**
 * Manages encrypted passwordless sessions. Credentials are encrypted with a
 * one-time DEK, which is wrapped by an origin-bound key (from IndexedDB) and
 * bound to the browser fingerprint, the namespace and the session's own
 * metadata, then persisted in sessionStorage.
 */
export default class SessionManager {
  private encrypter: CredentialsEncrypter;
  private keyWrapper: KeyWrapper;
  private deviceBinder: DeviceBinder;
  private originKeyManager: OriginKeyManager;
  private storage: SessionStorage;
  private namespace: string;
  private isRefreshing = false;
  private refreshPromise?: Promise<boolean>;
  private originKeyRemoval?: Promise<void>;

  readonly config: Readonly<Required<SessionConfig>>;

  constructor(namespace: string, config?: SessionConfig) {
    this.namespace = namespace;
    // Build dependencies once so session operations share the same crypto utilities.
    const cryptoService = new CryptoService();
    this.encrypter = new CredentialsEncrypter(cryptoService);
    this.keyWrapper = new KeyWrapper(cryptoService);
    this.deviceBinder = new DeviceBinder();
    this.originKeyManager = new OriginKeyManager(namespace);
    this.storage = new SessionStorage(namespace);
    this.config = this.validateConfig(config);
  }

  /**
   * Check if auto-restore is available
   */
  get canAutoRestore(): boolean {
    return this.storage.hasData();
  }

  /**
   * Get time until session expiry in milliseconds
   */
  get sessionTimeRemaining(): number {
    const sessionData = this.storage.load();
    if (!sessionData) {
      return 0;
    }

    return Math.max(0, sessionData.expiresAt - Date.now());
  }

  /**
   * Check if there's an active session
   */
  get hasActiveSession(): boolean {
    const sessionData = this.storage.load();
    return sessionData != null && Date.now() < sessionData.expiresAt;
  }

  /**
   * Get the namespace for this session manager
   */
  getNamespace(): string {
    return this.namespace;
  }

  /**
   * Clear the current session and remove its origin key.
   *
   * The key is removed so the next session gets a new one. A reused key keeps
   * its original expiry, which would end that session early. Removal is async
   * and is not awaited here, so this method can stay synchronous.
   *
   * The key is shared by every tab on this namespace, so it is only removed
   * when this tab has a session to clear. A tab without one must not end a
   * session that belongs to another tab.
   */
  clearSession(): void {
    const hadSession = this.storage.hasData();
    this.storage.clear();

    if (hadSession) {
      this.originKeyRemoval = this.originKeyManager.clearOriginKey();
    }
  }

  /**
   * Check if there's a valid session by attempting to restore it
   */
  async hasValidSession(): Promise<boolean> {
    if (!this.hasActiveSession) {
      return false;
    }

    // Reuse restore path so validity check also verifies decryptability.
    const credentials = await this.restoreSession();
    return !!credentials;
  }

  /**
   * Create a new password-less session
   */
  async createSession(credentials: SessionCredentials): Promise<void> {
    const createdAt = Date.now();
    const metadata: SessionMetadata = {
      sessionId: this.generateSecureSessionId(),
      createdAt,
      expiresAt: createdAt + this.config.sessionDurationMs,
      refreshCount: 0
    };
    const deviceFingerprint = await this.deviceBinder.generateFingerprint();

    // Encrypt credentials before touching sessionStorage to avoid cleartext persistence.
    const encrypted = await this.encrypter.encrypt(credentials);

    // A removal started by clearSession() has to finish first. Otherwise it
    // could delete the key this session is about to be wrapped with.
    await this.originKeyRemoval;

    // Retrieve/create the origin key that will protect the payload's data key.
    // The fingerprint itself is never stored. A different device produces a
    // different binding, which makes the unwrap fail at restore time.
    const originKeyData = await this.originKeyManager.getOrCreateOriginKey();
    const origin = await this.keyWrapper.wrapCredentialsKey(
      encrypted.credentialsKey,
      originKeyData.originKey,
      this.bindingFor(deviceFingerprint, metadata)
    );

    const sessionData: SessionData = {
      ...metadata,
      encryptedCredentials: encrypted.ciphertextB64,
      credentialsIV: encrypted.ivB64,
      origin
    };

    this.storage.save(sessionData);
    log.info('Session created successfully');
  }

  /**
   * Restore a session without password. Returns undefined when the session
   * cannot be restored (missing, expired, or infrastructure failure). Errors
   * are caught and logged so callers do not need try/catch.
   *
   * Storage is intentionally cleared on any error (including transient ones)
   * because a failed restore implies the session is unrecoverable from the
   * user's perspective — the device fingerprint or origin key is wrong,
   * corrupt, or inaccessible. Storage is also cleared when the session is
   * expired or missing, since stale data should not persist indefinitely.
   *
   * The {@link refreshSessionInternal} path uses {@link restoreSessionOrThrow}
   * instead, which preserves storage so the circuit breaker can retry on
   * genuinely transient failures.
   */
  async restoreSession(): Promise<SessionCredentials | undefined> {
    try {
      const result = await this.restoreSessionOrThrow();
      if (!result) {
        // Session expired or missing — clean up stale data.
        this.storage.clear();
      }
      return result;
    } catch (error) {
      log.error('Session restoration failed:', error);
      this.storage.clear();
      return undefined;
    }
  }

  /**
   * Refresh the current session. Guards against concurrent calls so
   * overlapping callers do not produce stale read-modify-write cycles.
   *
   * When a refresh is already in flight, concurrent callers receive the
   * same promise rather than an optimistic `true`. This ensures the
   * circuit breaker in SessionRefreshManager sees the real outcome of
   * the in-flight operation and can count failures accurately.
   */
  async refreshSession(): Promise<boolean> {
    if (this.isRefreshing && this.refreshPromise) {
      log.warn('Refresh already in progress; waiting for result');
      return this.refreshPromise;
    }

    this.isRefreshing = true;
    this.refreshPromise = this.refreshSessionInternal();
    try {
      return await this.refreshPromise;
    } finally {
      this.isRefreshing = false;
      this.refreshPromise = undefined;
    }
  }

  /**
   * Internal refresh logic, called by the re-entrancy-guarded public method.
   */
  private async refreshSessionInternal(): Promise<boolean> {
    // Check expected preconditions first. These return false without throwing
    // so the caller can distinguish "nothing to do" from infrastructure errors.
    const sessionData = this.storage.load();
    if (!sessionData) {
      log.warn('No session data available for refresh');
      return false;
    }

    // Enforce the maximum number of refreshes per session.
    if (sessionData.refreshCount >= this.config.maxRefreshes) {
      log.warn('Maximum refresh count reached');
      return false;
    }

    // Enforce the absolute maximum session age.
    const maxExpiresAt = sessionData.createdAt + this.config.maxSessionAgeMs;
    if (Date.now() >= maxExpiresAt) {
      log.warn('Maximum session age exceeded');
      return false;
    }

    // An earlier refresh already extended the session as far as it can go.
    // Refreshing again would only use up a refresh.
    if (sessionData.expiresAt >= maxExpiresAt) {
      log.warn('Session already lasts until its maximum age');
      return false;
    }

    // Use the throwing variant so crypto and storage errors propagate to the
    // caller, allowing it to count them as infrastructure failures.
    const credentials = await this.restoreSessionOrThrow();
    if (!credentials) {
      log.warn('Refresh aborted: session could not be restored');
      return false;
    }

    // Re-encrypt and re-wrap with a fresh origin key so the origin key
    // lifetime always covers the full session expiry window.
    const encrypted = await this.encrypter.encrypt(credentials);
    const deviceFingerprint = await this.deviceBinder.generateFingerprint();
    const originKeyData = await this.originKeyManager.getOrCreateOriginKey();

    // The key is wrapped again because the binding includes the new expiry
    // and refresh count.
    const metadata: SessionMetadata = {
      sessionId: sessionData.sessionId,
      createdAt: sessionData.createdAt,
      // A refresh never extends the session past its maximum age.
      expiresAt: Math.min(
        Date.now() + this.config.sessionDurationMs,
        maxExpiresAt
      ),
      refreshCount: sessionData.refreshCount + 1
    };
    const origin = await this.keyWrapper.wrapCredentialsKey(
      encrypted.credentialsKey,
      originKeyData.originKey,
      this.bindingFor(deviceFingerprint, metadata)
    );

    // Build a fresh SessionData object rather than mutating the loaded copy.
    const refreshedData: SessionData = {
      ...metadata,
      encryptedCredentials: encrypted.ciphertextB64,
      credentialsIV: encrypted.ivB64,
      origin
    };

    this.storage.save(refreshedData);
    return true;
  } // end refreshSessionInternal

  /**
   * Internal restore that lets infrastructure errors (crypto, storage, key
   * wrapping) propagate. Used by {@link refreshSession} so the caller can
   * distinguish "nothing to refresh" from real failures.
   */
  private async restoreSessionOrThrow(): Promise<
    SessionCredentials | undefined
  > {
    log.info('Starting session restoration...');

    const sessionData = this.storage.load();
    if (!sessionData) {
      log.info('No session data found');
      return undefined;
    }

    if (Date.now() > sessionData.expiresAt) {
      log.info('Session expired');
      // Do not clear storage here -- let the caller decide. The catching
      // wrapper (restoreSession) clears on error; the throwing path
      // (refreshSession) leaves storage intact for circuit-breaker retries.
      return undefined;
    }

    // Recompute the fingerprint for the current device. If the device changed,
    // the binding will differ and AES-GCM unwrap will fail.
    const deviceFingerprint = await this.deviceBinder.generateFingerprint();

    // Restoration requires the original wrapping key from IndexedDB.
    // Do not clear storage here — let the caller decide. The catching wrapper
    // (restoreSession) clears on error; the throwing path (refreshSession)
    // leaves storage intact so the circuit breaker can retry on transient
    // failures.
    const originKeyData = await this.originKeyManager.loadOriginKey();
    if (!originKeyData) {
      throw new Error('Origin key missing');
    }

    if (this.originKeyManager.isExpired(originKeyData.expiresAt)) {
      throw new Error('Origin key expired');
    }

    // Unwrap the data-encryption key and decrypt the credential payload.
    const credentialsKey = await this.keyWrapper.unwrapCredentialsKey(
      sessionData.origin,
      originKeyData.originKey,
      this.bindingFor(deviceFingerprint, sessionData)
    );

    const credentials = await this.encrypter.decrypt({
      credentialsKey,
      ciphertextB64: sessionData.encryptedCredentials,
      ivB64: sessionData.credentialsIV
    });

    log.info('Session restoration successful!');
    return credentials;
  }

  /**
   * Build the binding for a session. The metadata is read from storage on
   * restore, so a value that was changed there produces a different binding
   * and the unwrap fails.
   */
  private bindingFor(
    deviceFingerprint: string,
    metadata: SessionMetadata
  ): SessionBinding {
    return {
      deviceFingerprint,
      namespace: this.namespace,
      sessionId: metadata.sessionId,
      createdAt: metadata.createdAt,
      expiresAt: metadata.expiresAt,
      refreshCount: metadata.refreshCount
    };
  }

  /**
   * Generate a cryptographically secure session ID
   */
  private generateSecureSessionId(): string {
    if (crypto.randomUUID) {
      // Prefer platform UUID generation when available.
      return crypto.randomUUID();
    }

    // Fallback for runtimes without randomUUID support.
    const array = new Uint8Array(16);
    crypto.getRandomValues(array);
    return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join(
      ''
    );
  }

  /**
   * Merge caller-supplied config with defaults and validate the result.
   * Undefined values in the input are filtered out so they do not overwrite
   * defaults (e.g. when a caller passes { sessionDurationMs: undefined }).
   */
  private validateConfig(
    config?: SessionConfig
  ): Readonly<Required<SessionConfig>> {
    const supplied = config
      ? Object.fromEntries(
          Object.entries(config).filter(([, v]) => v !== undefined)
        )
      : {};
    const c = Object.assign(
      {},
      DEFAULT_CONFIG,
      supplied
    ) as Required<SessionConfig>;

    if (!Number.isFinite(c.sessionDurationMs) || c.sessionDurationMs <= 0) {
      throw new Error('sessionDurationMs must be a finite positive number');
    }
    if (!Number.isInteger(c.maxRefreshes) || c.maxRefreshes < 0) {
      throw new Error('maxRefreshes must be a non-negative integer');
    }
    if (typeof c.enableActivityRefresh !== 'boolean') {
      throw new Error('enableActivityRefresh must be a boolean');
    }
    if (!Number.isFinite(c.maxSessionAgeMs) || c.maxSessionAgeMs <= 0) {
      throw new Error('maxSessionAgeMs must be a finite positive number');
    }
    if (c.maxSessionAgeMs < c.sessionDurationMs) {
      throw new Error('maxSessionAgeMs must be >= sessionDurationMs');
    }

    return Object.freeze(c);
  }
}
