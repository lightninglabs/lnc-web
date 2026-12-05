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

    it('should re-encrypt the stored values in the current format', async () => {
      const legacy = createLegacyRecord();

      await repository.unlock({ method: 'password', password });

      const record = readRecord();
      for (const key of ['cipher', 'pairingPhrase', 'localKey', 'remoteKey']) {
        expect(legacy[key].startsWith(LEGACY_PREFIX)).toBe(true);
        expect(record[key].startsWith('v2:')).toBe(true);
      }
      // The salt is reused and values that were never encrypted are left alone.
      expect(record.salt).toBe(legacy.salt);
      expect(record.serverHost).toBe('mailbox.example.com:443');
    });

    it('should stop keeping the password once every value is re-encrypted', async () => {
      const legacy = createLegacyRecord();
      const forget = vi.spyOn(encryptionService, 'forgetLegacyPassword');

      await repository.unlock({ method: 'password', password });

      expect(forget).toHaveBeenCalledTimes(1);
      expect(encryptionService.canUpgrade(legacy.localKey)).toBe(false);
      // The credentials are still readable through the derived key.
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
    });

    it('should unlock and read the record again after it is re-encrypted', async () => {
      createLegacyRecord();
      await repository.unlock({ method: 'password', password });

      const reloaded = createRepository();
      await reloaded.unlock({ method: 'password', password });

      expect(await reloaded.getCredential('pairingPhrase')).toBe(
        'legacy pairing phrase'
      );
      expect(await reloaded.getCredential('localKey')).toBe('legacyLocalKey');
      await expect(
        createRepository().unlock({ method: 'password', password: 'wrong' })
      ).rejects.toThrow('Invalid password');
    });

    it('should reject a wrong password and leave the record unchanged', async () => {
      const legacy = createLegacyRecord();

      await expect(
        repository.unlock({ method: 'password', password: 'wrong' })
      ).rejects.toThrow('Invalid password');

      expect(readRecord()).toEqual(legacy);
    });

    it('should leave values it cannot read untouched', async () => {
      const legacy = createLegacyRecord();
      const unreadable = `${LEGACY_PREFIX}not-a-real-value`;
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          ...legacy,
          remoteKey: unreadable,
          passkeyCredentialId: 'credential-id'
        })
      );

      await repository.unlock({ method: 'password', password });

      const record = readRecord();
      expect(record.remoteKey).toBe(unreadable);
      expect(record.passkeyCredentialId).toBe('credential-id');
      expect(record.localKey.startsWith('v2:')).toBe(true);
      expect(await repository.getCredential('remoteKey')).toBeUndefined();

      // The test cipher keeps its format while a value is still in the LNC
      // format. Replacing it would make that value unreadable for good.
      expect(record.cipher).toBe(legacy.cipher);
    });

    it('should still read a value on the next unlock when reading it failed once', async () => {
      createLegacyRecord();
      const decrypt = encryptionService.decrypt.bind(encryptionService);
      let failedOnce = false;
      vi.spyOn(encryptionService, 'decrypt').mockImplementation(
        async (data) => {
          if (!failedOnce) {
            failedOnce = true;
            throw new Error('decrypt failed');
          }
          return decrypt(data);
        }
      );

      await repository.unlock({ method: 'password', password });

      const reloaded = createRepository();
      await reloaded.unlock({ method: 'password', password });

      expect(await reloaded.getCredential('localKey')).toBe('legacyLocalKey');
      expect(await reloaded.getCredential('remoteKey')).toBe('legacyRemoteKey');
      expect(await reloaded.getCredential('pairingPhrase')).toBe(
        'legacy pairing phrase'
      );
      expect(readRecord().cipher.startsWith('v2:')).toBe(true);
    });

    it('should retry on the next unlock when a value could not be saved', async () => {
      const legacy = createLegacyRecord();
      const forget = vi.spyOn(encryptionService, 'forgetLegacyPassword');
      vi.spyOn(encryptionService, 'encrypt').mockRejectedValueOnce(
        new Error('encrypt failed')
      );

      await repository.unlock({ method: 'password', password });

      // The unlock still succeeds and every credential is readable.
      expect(repository.isUnlocked).toBe(true);
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
      expect(await repository.getCredential('remoteKey')).toBe(
        'legacyRemoteKey'
      );

      // The password is still needed for the value that was left behind.
      expect(forget).not.toHaveBeenCalled();

      // The test cipher keeps its format until every value has been
      // re-encrypted, so the next unlock can still read what is left.
      const partial = readRecord();
      const pending = Object.keys(partial).filter((key) =>
        partial[key].startsWith(LEGACY_PREFIX)
      );
      expect(pending).toHaveLength(2);
      expect(partial.cipher).toBe(legacy.cipher);

      const reloaded = createRepository();
      await reloaded.unlock({ method: 'password', password });

      const record = readRecord();
      for (const key of ['cipher', 'pairingPhrase', 'localKey', 'remoteKey']) {
        expect(record[key].startsWith('v2:')).toBe(true);
      }
      expect(await reloaded.getCredential('remoteKey')).toBe('legacyRemoteKey');
    });

    it('should keep the unlock working when the test cipher cannot be replaced', async () => {
      const legacy = createLegacyRecord();
      vi.spyOn(encryptionService, 'createTestCipher').mockRejectedValueOnce(
        new Error('cipher failed')
      );

      await repository.unlock({ method: 'password', password });

      expect(repository.isUnlocked).toBe(true);
      expect(readRecord().cipher).toBe(legacy.cipher);
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
    });

    it('should not write the record back after another tab cleared it', async () => {
      createLegacyRecord();
      // Load the record, as getAuthenticationInfo() does before any unlock.
      expect(repository.hasStoredAuthData).toBe(true);

      // Another tab forgets the node.
      localStorage.removeItem(storageKey);

      await repository.unlock({ method: 'password', password });

      expect(localStorage.getItem(storageKey)).toBeNull();
    });

    it('should not overwrite a record another tab replaced', async () => {
      createLegacyRecord();
      expect(repository.hasStoredAuthData).toBe(true);

      // Another tab forgets the node and stores a different one.
      localStorage.removeItem(storageKey);
      const other = createRepository();
      await other.unlock({ method: 'password', password: 'otherPassword' });
      await other.setCredential('localKey', 'otherLocalKey');
      const replaced = localStorage.getItem(storageKey);

      await repository.unlock({ method: 'password', password });

      expect(localStorage.getItem(storageKey)).toBe(replaced);
    });

    it('should not write the record back when it is cleared during the upgrade', async () => {
      createLegacyRecord();
      const encrypt = encryptionService.encrypt.bind(encryptionService);
      vi.spyOn(encryptionService, 'encrypt').mockImplementation(
        async (data) => {
          // Another tab forgets the node while values are being re-encrypted.
          localStorage.removeItem(storageKey);
          return encrypt(data);
        }
      );

      await repository.unlock({ method: 'password', password });

      expect(repository.isUnlocked).toBe(true);
      expect(localStorage.getItem(storageKey)).toBeNull();
    });

    it('should upgrade with a single write', async () => {
      createLegacyRecord();
      vi.mocked(localStorage.setItem).mockClear();

      await repository.unlock({ method: 'password', password });

      const writes = vi
        .mocked(localStorage.setItem)
        .mock.calls.filter(([key]) => key === storageKey);
      expect(writes).toHaveLength(1);
      expect(readRecord().cipher.startsWith('v2:')).toBe(true);
    });

    it('should still unlock and keep the record when the upgrade cannot be saved', async () => {
      const legacy = createLegacyRecord();
      vi.mocked(localStorage.setItem).mockImplementationOnce(() => {
        throw new Error('quota exceeded');
      });

      await repository.unlock({ method: 'password', password });

      expect(repository.isUnlocked).toBe(true);
      expect(readRecord()).toEqual(legacy);
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
    });

    it('should still unlock when the record holds a value that is not a string', async () => {
      const legacy = createLegacyRecord();
      localStorage.setItem(
        storageKey,
        JSON.stringify({ ...legacy, metadata: { added: 'elsewhere' } })
      );

      await repository.unlock({ method: 'password', password });

      expect(repository.isUnlocked).toBe(true);
      expect(await repository.getCredential('localKey')).toBe('legacyLocalKey');
      const record = readRecord() as Record<string, unknown>;
      expect(record.metadata).toEqual({ added: 'elsewhere' });
      expect((record.localKey as string).startsWith('v2:')).toBe(true);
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
