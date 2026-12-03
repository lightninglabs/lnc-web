import { webcrypto } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';
import {
  createTestCipher,
  encrypt as encryptLegacy,
  generateSalt,
  verifyTestCipher
} from '../util/encryption';
import { PasswordEncryptionService } from './passwordEncryptionService';

// Every value written by crypto-js in its passphrase mode starts with the
// base64 encoding of "Salted__".
const LEGACY_PREFIX = 'U2FsdGVkX1';

describe('PasswordEncryptionService', () => {
  const setupCrypto = globalThis.crypto;
  let service: PasswordEncryptionService;

  // Use real Web Crypto API from Node.js so key derivation and AES-GCM are
  // not mocked.
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      writable: true
    });
  });

  afterAll(() => {
    Object.defineProperty(globalThis, 'crypto', {
      value: setupCrypto,
      writable: true
    });
  });

  beforeEach(() => {
    service = new PasswordEncryptionService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Unlock a fresh service against the record another service created.
   */
  const unlockExisting = async (
    source: PasswordEncryptionService,
    password: string
  ) => {
    const next = new PasswordEncryptionService();
    await next.unlock({
      method: 'password',
      password,
      salt: source.getSalt(),
      cipher: await source.createTestCipher()
    });
    return next;
  };

  describe('constructor', () => {
    it('should create a locked service when no password is provided', () => {
      expect(service.isUnlocked).toBe(false);
    });
  });

  describe('unlock', () => {
    it('should unlock with a new password (no salt)', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
      expect(service.isUnlocked).toBe(true);
    });

    it('should derive the key with PBKDF2-SHA256 at 600,000 iterations', async () => {
      const deriveKey = vi.spyOn(crypto.subtle, 'deriveKey');

      await service.unlock({ method: 'password', password: 'testPassword' });

      expect(deriveKey).toHaveBeenCalledTimes(1);
      expect(deriveKey).toHaveBeenCalledWith(
        {
          name: 'PBKDF2',
          hash: 'SHA-256',
          salt: new TextEncoder().encode(service.getSalt()),
          iterations: 600_000
        },
        expect.anything(),
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    });

    it('should unlock with existing salt and cipher', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });

      const next = await unlockExisting(service, 'testPassword');

      expect(next.isUnlocked).toBe(true);
    });

    it('should fall back to the LNC format when the key cannot be derived', async () => {
      vi.spyOn(crypto.subtle, 'deriveKey').mockRejectedValue(
        new Error('derive failed')
      );

      await service.unlock({ method: 'password', password: 'testPassword' });

      const encrypted = await service.encrypt('myLocalKey');
      expect(encrypted.startsWith(LEGACY_PREFIX)).toBe(true);
      await expect(service.decrypt(encrypted)).resolves.toBe('myLocalKey');
    });

    it('should not unlock a current record when the key cannot be derived', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
      const salt = service.getSalt();
      const cipher = await service.createTestCipher();
      vi.spyOn(crypto.subtle, 'deriveKey').mockRejectedValue(
        new Error('derive failed')
      );

      const next = new PasswordEncryptionService();
      await expect(
        next.unlock({
          method: 'password',
          password: 'testPassword',
          salt,
          cipher
        })
      ).rejects.toThrow('derive failed');
      expect(next.isUnlocked).toBe(false);
    });

    it('should throw error for invalid password with existing cipher', async () => {
      await service.unlock({ method: 'password', password: 'correctPassword' });

      await expect(unlockExisting(service, 'wrongPassword')).rejects.toThrow(
        'Invalid password'
      );
    });

    it('should throw error when a salt is stored without a cipher', async () => {
      await expect(
        service.unlock({
          method: 'password',
          password: 'testPassword',
          salt: generateSalt()
        })
      ).rejects.toThrow('Stored password data is incomplete');
      expect(service.isUnlocked).toBe(false);
    });

    it('should keep the current key when a later unlock fails', async () => {
      await service.unlock({ method: 'password', password: 'correctPassword' });
      const encrypted = await service.encrypt('secret');

      await expect(
        service.unlock({
          method: 'password',
          password: 'wrongPassword',
          salt: service.getSalt(),
          cipher: await service.createTestCipher()
        })
      ).rejects.toThrow('Invalid password');

      expect(service.isUnlocked).toBe(true);
      await expect(service.decrypt(encrypted)).resolves.toBe('secret');
    });

    it('should throw error if password is missing', async () => {
      await expect(
        service.unlock({ method: 'password', password: '' })
      ).rejects.toThrow('Password is required for password unlock');
    });

    it('should throw error for non-password unlock method', async () => {
      // Type assertion to test runtime behavior with invalid input
      await expect(
        service.unlock({ method: 'passkey' as 'password', password: 'test' })
      ).rejects.toThrow(
        'Password encryption service requires password unlock method'
      );
    });
  });

  describe('encrypt/decrypt', () => {
    beforeEach(async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
    });

    it('should encrypt and decrypt data correctly', async () => {
      const plaintext = 'Hello, World!';
      const encrypted = await service.encrypt(plaintext);
      const decrypted = await service.decrypt(encrypted);
      expect(decrypted).toBe(plaintext);
    });

    it('should mark encrypted values with the format prefix', async () => {
      const encrypted = await service.encrypt('Hello, World!');
      expect(encrypted.startsWith('v2:')).toBe(true);
    });

    it('should produce a different ciphertext each time', async () => {
      const first = await service.encrypt('Hello, World!');
      const second = await service.encrypt('Hello, World!');
      expect(first).not.toBe(second);
    });

    it('should decrypt data after unlocking again with the same password', async () => {
      const encrypted = await service.encrypt('Hello, World!');

      const next = await unlockExisting(service, 'testPassword');

      await expect(next.decrypt(encrypted)).resolves.toBe('Hello, World!');
    });

    it('should return exactly the string that was encrypted', async () => {
      // A leading byte order mark is dropped by a default TextDecoder.
      const plaintext = '\uFEFFmailbox.example.com:443';

      const decrypted = await service.decrypt(await service.encrypt(plaintext));

      expect(decrypted).toBe(plaintext);
    });

    it('should reject data that was modified after encryption', async () => {
      const encrypted = await service.encrypt('Hello, World!');
      const last = encrypted.at(-1) === 'A' ? 'B' : 'A';
      const modified = encrypted.slice(0, -1) + last;

      await expect(service.decrypt(modified)).rejects.toThrow(
        'Password decryption failed'
      );
    });

    it('should wrap errors from encrypting with the derived key', async () => {
      vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValue(
        new Error('encrypt failed')
      );

      await expect(service.encrypt('Hello, World!')).rejects.toThrow(
        'Password encryption failed: encrypt failed'
      );
    });

    it('should throw error when encrypting while locked', async () => {
      service.lock();
      await expect(service.encrypt('test')).rejects.toThrow(
        'Encryption service is locked. Call unlock() first.'
      );
    });

    it('should throw error when decrypting while locked', async () => {
      const encrypted = await service.encrypt('test');
      service.lock();
      await expect(service.decrypt(encrypted)).rejects.toThrow(
        'Encryption service is locked. Call unlock() first.'
      );
    });
  });

  describe('records written by the LNC class', () => {
    const password = 'testPassword';
    let salt: string;
    let cipher: string;

    beforeEach(() => {
      salt = generateSalt();
      cipher = createTestCipher(password, salt);
    });

    it('should unlock with the stored salt and cipher', async () => {
      await service.unlock({ method: 'password', password, salt, cipher });
      expect(service.isUnlocked).toBe(true);
    });

    it('should throw error for invalid password', async () => {
      await expect(
        service.unlock({
          method: 'password',
          password: 'wrongPassword',
          salt,
          cipher
        })
      ).rejects.toThrow('Invalid password');
    });

    it('should decrypt stored values', async () => {
      const stored = encryptLegacy('myLocalKey', password, salt);

      await service.unlock({ method: 'password', password, salt, cipher });

      await expect(service.decrypt(stored)).resolves.toBe('myLocalKey');
    });

    it('should encrypt new values in the current format', async () => {
      await service.unlock({ method: 'password', password, salt, cipher });

      const encrypted = await service.encrypt('myLocalKey');

      expect(encrypted.startsWith('v2:')).toBe(true);
      await expect(service.decrypt(encrypted)).resolves.toBe('myLocalKey');
    });

    it('should create the test cipher in the current format', async () => {
      await service.unlock({ method: 'password', password, salt, cipher });

      const next = await unlockExisting(service, password);

      expect((await service.createTestCipher()).startsWith('v2:')).toBe(true);
      expect(next.isUnlocked).toBe(true);
    });

    it('should stay readable when the new key cannot be derived', async () => {
      const stored = encryptLegacy('myLocalKey', password, salt);
      vi.spyOn(crypto.subtle, 'deriveKey').mockRejectedValue(
        new Error('derive failed')
      );

      await service.unlock({ method: 'password', password, salt, cipher });

      expect(service.isUnlocked).toBe(true);
      await expect(service.decrypt(stored)).resolves.toBe('myLocalKey');
      // Nothing can be re-encrypted, so the record stays as it is.
      expect(service.canUpgrade(stored)).toBe(false);
      expect((await service.encrypt('value')).startsWith(LEGACY_PREFIX)).toBe(
        true
      );
    });

    it('should report which stored values can be upgraded', async () => {
      const stored = encryptLegacy('myLocalKey', password, salt);

      await service.unlock({ method: 'password', password, salt, cipher });

      expect(service.canUpgrade(stored)).toBe(true);
      expect(service.canUpgrade(cipher)).toBe(true);
      expect(service.canUpgrade(await service.encrypt('myLocalKey'))).toBe(
        false
      );
      expect(service.canUpgrade('mailbox.example.com:443')).toBe(false);
    });

    it('should stop keeping the password once it is told to forget it', async () => {
      const stored = encryptLegacy('myLocalKey', password, salt);
      await service.unlock({ method: 'password', password, salt, cipher });
      const upgraded = await service.encrypt('myLocalKey');

      service.forgetLegacyPassword();

      // The derived key still works, and nothing in the old format can be
      // read or upgraded any more.
      expect(service.isUnlocked).toBe(true);
      expect(
        (service as unknown as { legacyPassword?: string }).legacyPassword
      ).toBeUndefined();
      await expect(service.decrypt(upgraded)).resolves.toBe('myLocalKey');
      expect(service.canUpgrade(stored)).toBe(false);
      await expect(service.decrypt(stored)).rejects.toThrow(
        'Password decryption failed'
      );
    });

    it('should not upgrade or decrypt them after unlocking a current record', async () => {
      const stored = encryptLegacy('myLocalKey', password, salt);
      await service.unlock({ method: 'password', password });

      expect(service.canUpgrade(stored)).toBe(false);
      await expect(service.decrypt(stored)).rejects.toThrow(
        'Password decryption failed'
      );
    });
  });

  describe('without Web Crypto', () => {
    const password = 'testPassword';

    // Web Crypto is missing outside secure contexts. The Vitest setup file
    // provides a crypto object without `subtle`, which matches that case.
    beforeEach(() => {
      Object.defineProperty(globalThis, 'crypto', {
        value: setupCrypto,
        writable: true
      });
    });

    afterEach(() => {
      Object.defineProperty(globalThis, 'crypto', {
        value: webcrypto,
        writable: true
      });
    });

    it('should keep writing the LNC format for a new record', async () => {
      await service.unlock({ method: 'password', password });

      const encrypted = await service.encrypt('myLocalKey');
      const cipher = await service.createTestCipher();

      expect(encrypted.startsWith(LEGACY_PREFIX)).toBe(true);
      await expect(service.decrypt(encrypted)).resolves.toBe('myLocalKey');
      expect(verifyTestCipher(cipher, password, service.getSalt())).toBe(true);
    });

    it('should unlock a record in the LNC format without upgrading it', async () => {
      const salt = generateSalt();
      const cipher = createTestCipher(password, salt);
      const stored = encryptLegacy('myLocalKey', password, salt);

      await service.unlock({ method: 'password', password, salt, cipher });

      expect(service.isUnlocked).toBe(true);
      expect(service.canUpgrade(stored)).toBe(false);
      await expect(service.decrypt(stored)).resolves.toBe('myLocalKey');
    });

    it('should keep the password when told to forget it, since it is the only key', async () => {
      const salt = generateSalt();
      const cipher = createTestCipher(password, salt);
      const stored = encryptLegacy('myLocalKey', password, salt);
      await service.unlock({ method: 'password', password, salt, cipher });

      service.forgetLegacyPassword();

      expect(service.isUnlocked).toBe(true);
      await expect(service.decrypt(stored)).resolves.toBe('myLocalKey');
    });

    it('should refuse to decrypt a value in the current format', async () => {
      await service.unlock({ method: 'password', password });

      await expect(service.decrypt('v2:AAAA')).rejects.toThrow(
        'Password decryption failed: Web Crypto is not available'
      );
    });

    it('should refuse to unlock a record in the current format', async () => {
      await expect(
        service.unlock({
          method: 'password',
          password,
          salt: generateSalt(),
          cipher: 'v2:AAAA'
        })
      ).rejects.toThrow('Web Crypto is not available');
      expect(service.isUnlocked).toBe(false);
    });
  });

  describe('lock', () => {
    it('should clear password and salt when locked', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
      expect(service.isUnlocked).toBe(true);
      service.lock();
      expect(service.isUnlocked).toBe(false);
    });
  });

  describe('getMethod', () => {
    it('should return password as the method', () => {
      expect(service.method).toBe('password');
    });
  });

  describe('canHandle', () => {
    it('should return true for password method', () => {
      expect(service.canHandle('password')).toBe(true);
    });

    it('should return false for non-password methods', () => {
      // Type assertion to test runtime behavior
      expect(service.canHandle('passkey' as 'password')).toBe(false);
      expect(service.canHandle('session' as 'password')).toBe(false);
    });
  });

  describe('getSalt', () => {
    it('should return the salt when unlocked', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
      const salt = service.getSalt();
      expect(salt).toBeDefined();
      expect(typeof salt).toBe('string');
      expect(salt.length).toBe(32);
    });

    it('should throw error when locked', () => {
      expect(() => service.getSalt()).toThrow(
        'No salt available - unlock first'
      );
    });
  });

  describe('createTestCipher', () => {
    it('should create a test cipher when unlocked', async () => {
      await service.unlock({ method: 'password', password: 'testPassword' });
      const cipher = await service.createTestCipher();
      expect(cipher).toBeDefined();
      expect(typeof cipher).toBe('string');
    });

    it('should throw error when locked', async () => {
      await expect(service.createTestCipher()).rejects.toThrow(
        'No password/salt available - unlock first'
      );
    });
  });
});
