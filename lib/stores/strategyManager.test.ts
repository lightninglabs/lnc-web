import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PasskeyStrategy } from './passkeyStrategy';
import { PasswordStrategy } from './passwordStrategy';
import { SessionStrategy } from './sessionStrategy';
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

// Mock password strategy
const mockPasswordStrategy = {
  method: 'password',
  isSupported: true,
  isUnlocked: false,
  hasAnyCredentials: false,
  hasStoredAuthData: vi.fn(),
  clear: vi.fn(),
  lock: vi.fn()
};

// Mock passkey strategy
const mockPasskeyStrategy = {
  method: 'passkey',
  isSupported: true,
  isUnlocked: false,
  hasAnyCredentials: false,
  hasStoredAuthData: vi.fn(),
  clear: vi.fn(),
  lock: vi.fn()
};

// Mock session strategy
const mockSessionStrategy = {
  method: 'session',
  isSupported: true,
  isUnlocked: false,
  hasAnyCredentials: false,
  hasStoredAuthData: vi.fn(),
  clear: vi.fn()
};

// Mock strategy constructors
vi.mock('./passwordStrategy', () => ({
  PasswordStrategy: vi.fn().mockImplementation(function () {
    return mockPasswordStrategy;
  })
}));

vi.mock('./passkeyStrategy', () => ({
  PasskeyStrategy: vi.fn().mockImplementation(function () {
    return mockPasskeyStrategy;
  })
}));

vi.mock('./sessionStrategy', () => ({
  SessionStrategy: vi.fn().mockImplementation(function () {
    return mockSessionStrategy;
  })
}));

describe('StrategyManager', () => {
  let strategyManager: StrategyManager;
  const baseConfig = {
    namespace: 'test-namespace'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset mock defaults
    mockPasswordStrategy.isSupported = true;
    mockPasswordStrategy.isUnlocked = false;
    mockPasswordStrategy.hasAnyCredentials = false;
    mockPasswordStrategy.hasStoredAuthData.mockReturnValue(false);
    mockPasskeyStrategy.isSupported = true;
    mockPasskeyStrategy.isUnlocked = false;
    mockPasskeyStrategy.hasAnyCredentials = false;
    mockPasskeyStrategy.hasStoredAuthData.mockReturnValue(false);
    mockSessionStrategy.isSupported = true;
    mockSessionStrategy.isUnlocked = false;
    mockSessionStrategy.hasAnyCredentials = false;
    mockSessionStrategy.hasStoredAuthData.mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Constructor', () => {
    it('should register password strategy by default', () => {
      strategyManager = new StrategyManager(baseConfig);

      expect(PasswordStrategy).toHaveBeenCalledWith('test-namespace');
      expect(strategyManager.getStrategy('password')).toBe(
        mockPasswordStrategy
      );
    });

    it('should use default namespace when not provided', () => {
      strategyManager = new StrategyManager({});

      expect(PasswordStrategy).toHaveBeenCalledWith('default');
    });

    it('should log registered strategies', () => {
      strategyManager = new StrategyManager(baseConfig);

      expect(mockLog.info).toHaveBeenCalledWith(
        'Registered strategies: password'
      );
    });

    it('should register passkey strategy when allowPasskeys is true', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });

      expect(PasskeyStrategy).toHaveBeenCalledWith(
        'test-namespace',
        'LNC User (test-namespace)'
      );
      expect(strategyManager.getStrategy('passkey')).toBe(mockPasskeyStrategy);
    });

    it('should register session strategy when session manager is provided', () => {
      const sessionManager = {} as never;

      strategyManager = new StrategyManager(baseConfig, sessionManager);

      expect(SessionStrategy).toHaveBeenCalledWith(sessionManager);
      expect(strategyManager.getStrategy('session')).toBe(mockSessionStrategy);
    });

    it('should use custom passkeyDisplayName when provided', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true,
        passkeyDisplayName: 'Custom Display Name'
      });

      expect(PasskeyStrategy).toHaveBeenCalledWith(
        'test-namespace',
        'Custom Display Name'
      );
    });

    it('should not register passkey strategy when allowPasskeys is false', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: false
      });

      expect(PasskeyStrategy).not.toHaveBeenCalled();
      expect(strategyManager.getStrategy('passkey')).toBeUndefined();
    });

    it('should log both strategies when passkeys enabled', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });

      expect(mockLog.info).toHaveBeenCalledWith(
        'Registered strategies: password, passkey'
      );
    });

    it('should log session when session manager is provided', () => {
      const sessionManager = {} as never;

      strategyManager = new StrategyManager(baseConfig, sessionManager);

      expect(mockLog.info).toHaveBeenCalledWith(
        'Registered strategies: password, session'
      );
    });
  });

  describe('getStrategy()', () => {
    beforeEach(() => {
      strategyManager = new StrategyManager(baseConfig);
    });

    it('should return strategy by method', () => {
      expect(strategyManager.getStrategy('password')).toBe(
        mockPasswordStrategy
      );
    });

    it('should return undefined for unregistered method', () => {
      expect(strategyManager.getStrategy('passkey')).toBeUndefined();
    });

    it('should return passkey strategy when registered', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });

      expect(strategyManager.getStrategy('passkey')).toBe(mockPasskeyStrategy);
    });

    it('should return session strategy when registered', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);

      expect(strategyManager.getStrategy('session')).toBe(mockSessionStrategy);
    });
  });

  describe('getSupportedMethods()', () => {
    beforeEach(() => {
      strategyManager = new StrategyManager(baseConfig);
    });

    it('should return all supported methods', () => {
      mockPasswordStrategy.isSupported = true;

      const methods = strategyManager.supportedMethods;

      expect(methods).toEqual(['password']);
    });

    it('should filter out unsupported methods', () => {
      mockPasswordStrategy.isSupported = false;

      const methods = strategyManager.supportedMethods;

      expect(methods).toEqual([]);
    });

    it('should include passkey when registered and supported', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });
      mockPasswordStrategy.isSupported = true;
      mockPasskeyStrategy.isSupported = true;

      const methods = strategyManager.supportedMethods;

      expect(methods).toEqual(['password', 'passkey']);
    });

    it('should include session when registered and supported', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);
      mockPasswordStrategy.isSupported = true;
      mockSessionStrategy.isSupported = true;

      const methods = strategyManager.supportedMethods;

      expect(methods).toEqual(['password', 'session']);
    });
  });

  describe('preferredMethod', () => {
    beforeEach(() => {
      strategyManager = new StrategyManager(baseConfig);
    });

    it('should return password when only password has credentials', () => {
      mockPasswordStrategy.hasAnyCredentials = true;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('password');
    });

    it('should return password as default when no credentials exist', () => {
      mockPasswordStrategy.hasAnyCredentials = false;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('password');
    });

    it('should return passkey when passkey has credentials', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });
      mockPasskeyStrategy.hasStoredAuthData.mockReturnValue(true);
      mockPasswordStrategy.hasAnyCredentials = false;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('passkey');
    });

    it('should prefer session when session has credentials', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);
      mockSessionStrategy.hasAnyCredentials = true;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('session');
    });

    it('should prefer session when session is unlocked', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);
      mockSessionStrategy.hasAnyCredentials = false;
      mockSessionStrategy.isUnlocked = true;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('session');
    });

    it('should prefer passkey over password when both have credentials', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });
      mockPasskeyStrategy.hasStoredAuthData.mockReturnValue(true);
      mockPasswordStrategy.hasAnyCredentials = true;

      const method = strategyManager.preferredMethod;

      expect(method).toBe('passkey');
    });
  });

  describe('hasAnyCredentials', () => {
    beforeEach(() => {
      strategyManager = new StrategyManager(baseConfig);
    });

    it('should return true when password strategy has credentials', () => {
      mockPasswordStrategy.hasAnyCredentials = true;

      const result = strategyManager.hasAnyCredentials;

      expect(result).toBe(true);
    });

    it('should return false when no strategy has credentials', () => {
      mockPasswordStrategy.hasAnyCredentials = false;

      const result = strategyManager.hasAnyCredentials;

      expect(result).toBe(false);
    });

    it('should ignore session credentials when checking persisted state', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);
      mockSessionStrategy.hasAnyCredentials = true;

      expect(strategyManager.hasAnyCredentials).toBe(false);
    });
  });

  describe('lockAll()', () => {
    it('should lock every strategy that holds a key', () => {
      // The session strategy mock has no lock(), like the real one.
      strategyManager = new StrategyManager(
        { ...baseConfig, allowPasskeys: true },
        {} as never
      );

      expect(() => strategyManager.lockAll()).not.toThrow();

      expect(mockPasswordStrategy.lock).toHaveBeenCalledTimes(1);
      expect(mockPasskeyStrategy.lock).toHaveBeenCalledTimes(1);
      expect(mockPasswordStrategy.clear).not.toHaveBeenCalled();
      expect(mockPasskeyStrategy.clear).not.toHaveBeenCalled();
    });
  });

  describe('clearAll()', () => {
    beforeEach(() => {
      strategyManager = new StrategyManager(baseConfig);
    });

    it('should clear all registered strategies', () => {
      strategyManager.clearAll();

      expect(mockPasswordStrategy.clear).toHaveBeenCalled();
    });

    it('should clear passkey strategy when registered', () => {
      strategyManager = new StrategyManager({
        ...baseConfig,
        allowPasskeys: true
      });

      strategyManager.clearAll();

      expect(mockPasswordStrategy.clear).toHaveBeenCalled();
      expect(mockPasskeyStrategy.clear).toHaveBeenCalled();
    });

    it('should clear session strategy when registered', () => {
      const sessionManager = {} as never;
      strategyManager = new StrategyManager(baseConfig, sessionManager);

      strategyManager.clearAll();

      expect(mockPasswordStrategy.clear).toHaveBeenCalled();
      expect(mockSessionStrategy.clear).toHaveBeenCalled();
    });

    it('should log clear operation', () => {
      strategyManager.clearAll();

      expect(mockLog.info).toHaveBeenCalledWith('Cleared all strategies');
    });
  });

  describe('Integration tests', () => {
    it('should handle full strategy lifecycle', () => {
      strategyManager = new StrategyManager(baseConfig);

      // Check initial state
      expect(strategyManager.hasAnyCredentials).toBe(false);
      expect(strategyManager.preferredMethod).toBe('password');

      // Simulate having credentials
      mockPasswordStrategy.hasAnyCredentials = true;
      expect(strategyManager.hasAnyCredentials).toBe(true);

      // Clear all
      strategyManager.clearAll();
      expect(mockPasswordStrategy.clear).toHaveBeenCalled();
    });

    it('should work with different namespaces', () => {
      const strategyManager1 = new StrategyManager({ namespace: 'namespace1' });
      const strategyManager2 = new StrategyManager({ namespace: 'namespace2' });

      expect(strategyManager1).not.toBe(strategyManager2);
      expect(PasswordStrategy).toHaveBeenCalledWith('namespace1');
      expect(PasswordStrategy).toHaveBeenCalledWith('namespace2');
    });
  });
});
