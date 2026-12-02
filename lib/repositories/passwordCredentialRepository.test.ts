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
import { PasswordEncryptionService } from '../encryption/passwordEncryptionService';
import LncCredentialStore from '../util/credentialStore';
import { PasswordCredentialRepository } from './passwordCredentialRepository';

// Every value written by crypto-js in its passphrase mode starts with the
// base64 encoding of "Salted__".
const LEGACY_PREFIX = 'U2FsdGVkX1';

describe('PasswordCredentialRepository', () => {
  const setupCrypto = globalThis.crypto;
  const storageKey = 'lnc-web:test-password-repo';
  let repository: PasswordCredentialRepository;
  let encryptionService: PasswordEncryptionService;

  const readRecord = (): Record<string, string> =>
    JSON.parse(localStorage.getItem(storageKey) as string);

  const createRepository = () =>
    new PasswordCredentialRepository(
      'test-password-repo',
      new PasswordEncryptionService()
    );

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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    localStorage.clear();
    encryptionService = new PasswordEncryptionService();
    repository = new PasswordCredentialRepository(
      'test-password-repo',
      encryptionService
    );
  });

  describe('unlock', () => {
    it('should unlock with a new password and store salt/cipher', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
      expect(repository.isUnlocked).toBe(true);
      expect(repository.hasCredential('salt')).toBe(true);
      expect(repository.hasCredential('cipher')).toBe(true);
    });

    it('should unlock with existing password and verify cipher', async () => {
      // First unlock to create salt/cipher
      await repository.unlock({ method: 'password', password: 'testPassword' });
      repository.lock();

      // Create new instances to simulate page reload
      const newEncryption = new PasswordEncryptionService();
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        newEncryption
      );

      // Second unlock should verify against stored cipher
      await newRepository.unlock({
        method: 'password',
        password: 'testPassword'
      });
      expect(newRepository.isUnlocked).toBe(true);
    });

    it('should throw error for wrong password with existing cipher', async () => {
      // First unlock to create salt/cipher
      await repository.unlock({
        method: 'password',
        password: 'correctPassword'
      });
      repository.lock();

      // Create new instances to simulate page reload
      const newEncryption = new PasswordEncryptionService();
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        newEncryption
      );

      // Second unlock with wrong password should fail
      await expect(
        newRepository.unlock({ method: 'password', password: 'wrongPassword' })
      ).rejects.toThrow('Invalid password');
    });

    it('should throw error for non-password unlock method', async () => {
      await expect(
        repository.unlock({ method: 'passkey' as 'password', password: 'test' })
      ).rejects.toThrow('Password repository requires password unlock method');
    });

    it('should store the salt and cipher in a single write', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });

      const writes = vi
        .mocked(localStorage.setItem)
        .mock.calls.filter(([key]) => key === storageKey);
      expect(writes).toHaveLength(1);
      expect(Object.keys(JSON.parse(writes[0][1])).sort()).toEqual([
        'cipher',
        'salt'
      ]);
    });

    it('should not leave a partial record when storing the cipher fails', async () => {
      const setItem = vi.mocked(localStorage.setItem);
      // The mock keeps its items in a map, which stands in for the real store.
      const items = (
        localStorage as unknown as { storage: Map<string, string> }
      ).storage;
      const store = (key: string, value: string) => {
        items.set(key, value);
      };
      let failed = false;
      setItem.mockImplementation((key, value) => {
        if (!failed && value.includes('"cipher"')) {
          failed = true;
          throw new Error('QuotaExceededError');
        }
        store(key, value);
      });

      try {
        await expect(
          repository.unlock({ method: 'password', password: 'testPassword' })
        ).rejects.toThrow('QuotaExceededError');
        expect(localStorage.getItem(storageKey)).toBeNull();

        // Once storage works again the same password can be set up.
        const retry = createRepository();
        await retry.unlock({ method: 'password', password: 'testPassword' });
        expect(retry.hasStoredAuthData).toBe(true);
      } finally {
        setItem.mockImplementation(store);
      }
    });

    it('should not replace a record another tab stored during first-time setup', async () => {
      // Another tab finishes storing its own record while this one is still
      // deriving its key.
      let otherRecord = '';
      const unlock = encryptionService.unlock.bind(encryptionService);
      vi.spyOn(encryptionService, 'unlock').mockImplementation(
        async (options) => {
          await unlock(options);
          const other = createRepository();
          await other.unlock({ method: 'password', password: 'otherPassword' });
          await other.setCredential('localKey', 'otherLocalKey');
          otherRecord = localStorage.getItem(storageKey) as string;
        }
      );

      await expect(
        repository.unlock({ method: 'password', password: 'testPassword' })
      ).rejects.toThrow('Stored credentials changed during unlock');

      expect(repository.isUnlocked).toBe(false);
      expect(localStorage.getItem(storageKey)).toBe(otherRecord);

      // The other tab's password still opens its record.
      const reloaded = createRepository();
      await reloaded.unlock({ method: 'password', password: 'otherPassword' });
      expect(await reloaded.getCredential('localKey')).toBe('otherLocalKey');
    });

    it('should throw error when a salt is stored without a cipher', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
      const record = readRecord();
      delete record.cipher;
      localStorage.setItem(storageKey, JSON.stringify(record));

      await expect(
        createRepository().unlock({ method: 'password', password: 'any' })
      ).rejects.toThrow('Stored password data is incomplete');
    });
  });

  describe('records written by the LNC class', () => {
    const password = 'testPassword';

    // Write a record exactly the way the LNC class does.
    const createLegacyRecord = () => {
      const store = new LncCredentialStore('test-password-repo');
      store.serverHost = 'mailbox.example.com:443';
      store.pairingPhrase = 'legacy pairing phrase';
      store.localKey = 'legacyLocalKey';
      store.remoteKey = 'legacyRemoteKey';
      store.password = password;
      return readRecord();
    };

    it('should unlock and read the stored credentials', async () => {
      createLegacyRecord();

      await repository.unlock({ method: 'password', password });

      expect(await repository.getCredential('pairingPhrase')).toBe(
        'legacy pairing phrase'
      );
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
      expect(await repository.getCredential('remoteKey')).toBe(
        'legacyRemoteKey'
      );
    });

    it('should reject a wrong password and leave the record unchanged', async () => {
      const legacy = createLegacyRecord();

      await expect(
        repository.unlock({ method: 'password', password: 'wrong' })
      ).rejects.toThrow('Invalid password');

      expect(readRecord()).toEqual(legacy);
    });

    describe('without Web Crypto', () => {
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

      it('should read the record and leave it unchanged', async () => {
        const legacy = createLegacyRecord();

        await repository.unlock({ method: 'password', password });

        expect(await repository.getCredential('localKey')).toBe(
          'legacyLocalKey'
        );
        expect(readRecord()).toEqual(legacy);
      });

      it('should keep storing new records in the LNC format', async () => {
        await repository.unlock({ method: 'password', password });
        await repository.setCredential('localKey', 'myLocalKeyValue');

        const record = readRecord();
        expect(record.cipher.startsWith(LEGACY_PREFIX)).toBe(true);
        expect(record.localKey.startsWith(LEGACY_PREFIX)).toBe(true);

        // The LNC class can read what was stored.
        const store = new LncCredentialStore('test-password-repo', password);
        expect(store.localKey).toBe('myLocalKeyValue');
      });
    });
  });

  describe('credential operations', () => {
    beforeEach(async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
    });

    it('should encrypt and store credentials', async () => {
      await repository.setCredential('localKey', 'myLocalKeyValue');

      // The stored value should be encrypted
      const stored = localStorage.getItem('lnc-web:test-password-repo');
      const parsed = JSON.parse(stored!);
      expect(parsed.localKey).not.toBe('myLocalKeyValue');
      expect(parsed.localKey).toBeDefined();
    });

    it('should decrypt and retrieve credentials', async () => {
      await repository.setCredential('localKey', 'myLocalKeyValue');
      const retrieved = await repository.getCredential('localKey');
      expect(retrieved).toBe('myLocalKeyValue');
    });

    it('should return undefined for non-existent credentials', async () => {
      const retrieved = await repository.getCredential('nonexistent');
      expect(retrieved).toBeUndefined();
    });

    it('should return undefined when decryption fails', async () => {
      // Store an invalid encrypted value
      localStorage.setItem(
        'lnc-web:test-password-repo',
        JSON.stringify({
          salt: 'someSalt',
          cipher: 'someCipher',
          badKey: 'not-valid-encrypted-data'
        })
      );

      const newEncryption = new PasswordEncryptionService();
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        newEncryption
      );

      // Manually unlock the encryption service (bypass cipher check for this test)
      await newEncryption.unlock({
        method: 'password',
        password: 'test'
      });

      const retrieved = await newRepository.getCredential('badKey');
      expect(retrieved).toBeUndefined();
    });

    it('should throw error when setting credential while locked', async () => {
      repository.lock();
      await expect(repository.setCredential('key', 'value')).rejects.toThrow(
        'Repository is locked. Call unlock() first.'
      );
    });
  });

  describe('lock', () => {
    it('should lock the repository', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
      expect(repository.isUnlocked).toBe(true);
      repository.lock();
      expect(repository.isUnlocked).toBe(false);
    });
  });

  describe('hasStoredAuthData', () => {
    it('should return false when no auth data is stored', () => {
      expect(repository.hasStoredAuthData).toBe(false);
    });

    it('should return true when salt and cipher are stored', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
      expect(repository.hasStoredAuthData).toBe(true);
    });

    it('should return false when only salt is stored', () => {
      localStorage.setItem(
        'lnc-web:test-password-repo',
        JSON.stringify({ salt: 'someSalt' })
      );
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        new PasswordEncryptionService()
      );
      expect(newRepository.hasStoredAuthData).toBe(false);
    });

    it('should return false when only cipher is stored', () => {
      localStorage.setItem(
        'lnc-web:test-password-repo',
        JSON.stringify({ cipher: 'someCipher' })
      );
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        new PasswordEncryptionService()
      );
      expect(newRepository.hasStoredAuthData).toBe(false);
    });
  });

  describe('persistence across page reloads', () => {
    it('should persist and retrieve credentials after reload', async () => {
      // Initial setup and store credential
      await repository.unlock({ method: 'password', password: 'testPassword' });
      await repository.setCredential('localKey', 'myLocalKeyValue');
      await repository.setCredential('remoteKey', 'myRemoteKeyValue');

      // Simulate page reload by creating new instances
      const newEncryption = new PasswordEncryptionService();
      const newRepository = new PasswordCredentialRepository(
        'test-password-repo',
        newEncryption
      );

      // Unlock with same password
      await newRepository.unlock({
        method: 'password',
        password: 'testPassword'
      });

      // Should retrieve the same values
      expect(await newRepository.getCredential('localKey')).toBe(
        'myLocalKeyValue'
      );
      expect(await newRepository.getCredential('remoteKey')).toBe(
        'myRemoteKeyValue'
      );
    });
  });

  describe('clear', () => {
    it('should clear all credentials including auth data', async () => {
      await repository.unlock({ method: 'password', password: 'testPassword' });
      await repository.setCredential('localKey', 'myLocalKeyValue');
      expect(repository.hasStoredAuthData).toBe(true);
      expect(repository.hasCredential('localKey')).toBe(true);

      repository.clear();

      expect(repository.hasStoredAuthData).toBe(false);
      expect(repository.hasCredential('localKey')).toBe(false);
    });
  });
});
