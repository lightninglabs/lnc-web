import SessionManager from '../sessions/sessionManager';
import { UnlockMethod } from '../types/lightningNodeConnect';
import { createLogger } from '../util/log';
import { AuthStrategy } from './authStrategy';
import { PasskeyStrategy } from './passkeyStrategy';
import { PasswordStrategy } from './passwordStrategy';
import { SessionStrategy } from './sessionStrategy';

const log = createLogger('StrategyManager');

/**
 * Minimal config shape the StrategyManager needs from its caller.
 * Both LncConfig (legacy) and LightningNodeConnectConfig (modern) satisfy this.
 */
export interface StrategyManagerConfig {
  namespace?: string;
  allowPasskeys?: boolean;
  passkeyDisplayName?: string;
}

/**
 * Manages authentication strategies and their lifecycle.
 * Handles strategy registration, lookup, and coordination.
 */
export class StrategyManager {
  private strategies = new Map<UnlockMethod, AuthStrategy>();

  constructor(config: StrategyManagerConfig, sessionManager?: SessionManager) {
    this.registerStrategies(config, sessionManager);
  }

  /**
   * Check if any strategy has stored credentials
   */
  get hasAnyCredentials(): boolean {
    return Array.from(this.strategies.entries()).some(
      ([method, strategy]) => method !== 'session' && strategy.hasAnyCredentials
    );
  }

  /**
   * Determine the preferred unlock method based on which strategy has stored credentials.
   * Priority: session > passkey > password
   */
  get preferredMethod(): UnlockMethod {
    const sessionStrategy = this.strategies.get('session');
    if (sessionStrategy?.hasAnyCredentials || sessionStrategy?.isUnlocked) {
      return 'session';
    }

    const passkeyStrategy = this.strategies.get('passkey');
    if (passkeyStrategy?.isSupported && passkeyStrategy.hasStoredAuthData?.()) {
      return 'passkey';
    }

    // Check if password strategy has credentials
    const passwordStrategy = this.strategies.get('password');
    if (passwordStrategy?.hasAnyCredentials) {
      return 'password';
    }

    // Default to password if no credentials exist yet
    return 'password';
  }

  /**
   * Get all supported unlock methods
   */
  get supportedMethods(): UnlockMethod[] {
    const methods: UnlockMethod[] = [];

    Array.from(this.strategies.entries()).forEach(([method, strategy]) => {
      if (strategy.isSupported) {
        methods.push(method);
      }
    });

    return methods;
  }

  /**
   * Get a strategy by unlock method
   */
  getStrategy(method: UnlockMethod): AuthStrategy | undefined {
    return this.strategies.get(method);
  }

  /**
   * Lock every strategy that holds a key in memory, leaving stored
   * credentials in place
   */
  lockAll(): void {
    this.strategies.forEach((strategy) => strategy.lock?.());
    log.info('Locked all strategies');
  }

  /**
   * Clear all strategies
   */
  clearAll(): void {
    this.strategies.forEach((strategy) => strategy.clear());
    log.info('Cleared all strategies');
  }

  //
  // Private methods
  //

  /**
   * Register authentication strategies based on configuration.
   * Password strategy is always available.
   * Passkey strategy is registered when allowPasskeys is true.
   * Session strategy is registered when sessionManager is provided.
   */
  private registerStrategies(
    config: StrategyManagerConfig,
    sessionManager?: SessionManager
  ): void {
    const namespace = config.namespace || 'default';

    // Always register password strategy (available in all configurations)
    this.strategies.set('password', new PasswordStrategy(namespace));

    // Register passkey strategy if enabled
    if (config.allowPasskeys) {
      const displayName =
        config.passkeyDisplayName || `LNC User (${namespace})`;
      this.strategies.set(
        'passkey',
        new PasskeyStrategy(namespace, displayName)
      );
    }

    if (sessionManager) {
      this.strategies.set('session', new SessionStrategy(sessionManager));
    }

    log.info(
      `Registered strategies: ${Array.from(this.strategies.keys()).join(', ')}`
    );
  }
}
