import { UnlockMethod, UnlockOptions } from '../types/lightningNodeConnect';
import { arrayBufferToBase64, base64ToArrayBuffer } from '../util/encoding';
import {
  createTestCipher as createLegacyTestCipher,
  decrypt as decryptLegacy,
  encrypt as encryptLegacy,
  generateSalt,
  verifyTestCipher as verifyLegacyTestCipher
} from '../util/encryption';
import { EncryptionService } from './encryptionService';

/**
 * Marks values encrypted with the Web Crypto key. Values in the format the
 * `LNC` class writes have no marker.
 */
const FORMAT_PREFIX = 'v2:';

/**
 * Every value in the `LNC` format starts with this, the base64 encoding of
 * the "Salted__" header crypto-js writes. It tells those values apart from
 * other data stored in the same record, such as a passkey credential ID.
 */
const LEGACY_PREFIX = 'U2FsdGVkX1';

const PBKDF2_ITERATIONS = 600_000;

const TEST_DATA = 'lnc-web password verification';

/**
 * Web Crypto is only exposed in secure contexts (HTTPS or localhost).
 */
const hasWebCrypto = () =>
  typeof crypto !== 'undefined' && crypto.subtle !== undefined;

/**
 * Derive the AES-GCM key for a password. The key is non-extractable, so the
 * password does not have to stay in memory to use it.
 */
const deriveKey = async (password: string, salt: string) => {
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: encoder.encode(salt),
      iterations: PBKDF2_ITERATIONS
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
};

/**
 * Encrypt one value with the derived key.
 *
 * The value is not bound to the field it is stored under, so two values in a
 * record can be swapped and still decrypt. Binding them would not protect
 * anything: every field shares one key, and whoever can rewrite the record
 * can also replace or delete it.
 */
const encryptWithKey = async (key: CryptoKey, data: string) => {
  // AES-GCM needs an IV that is unique per encryption. It is not secret, so
  // it is stored in front of the ciphertext.
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(data)
  );

  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);

  return FORMAT_PREFIX + arrayBufferToBase64(combined.buffer);
};

const decryptWithKey = async (key: CryptoKey, data: string) => {
  const combined = base64ToArrayBuffer(data.slice(FORMAT_PREFIX.length));
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: combined.slice(0, 12) },
    key,
    combined.slice(12)
  );

  // Keep a leading byte order mark, which the decoder drops by default, so the
  // result is exactly the string that was encrypted.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(decrypted);
};

/**
 * Derive the key when the browser can. Returns undefined when Web Crypto is
 * missing or the derivation fails, in which case the `LNC` format is used.
 */
const deriveKeyIfSupported = async (password: string, salt: string) => {
  if (!hasWebCrypto()) return;

  try {
    return await deriveKey(password, salt);
  } catch {
    return;
  }
};

/**
 * Pure password-based encryption service.
 * No storage dependencies - just crypto operations.
 *
 * Values are encrypted with AES-GCM using a key derived from the password
 * with PBKDF2. Records written by the `LNC` class use a different format.
 * They can still be unlocked and read, and `canUpgrade()` reports which of
 * their values should be re-encrypted.
 *
 * Without Web Crypto the service reads and writes the `LNC` format only, so
 * password storage keeps working on origins that are not secure contexts.
 */
export class PasswordEncryptionService implements EncryptionService {
  private salt?: string;
  // The AES-GCM key derived from the password. Undefined without Web Crypto.
  private key?: CryptoKey;
  // The password, kept only when values in the `LNC` format may need it. A
  // record in the current format never sets this.
  private legacyPassword?: string;
  // Indicates that unlock() has been called and the password has been verified
  // against the test cipher.
  private isUnlockedState = false;

  /**
   * Get the unlock method handled by this service (`password`).
   */
  get method(): UnlockMethod {
    return 'password';
  }

  /**
   * Returns true when a salt and key material are set and the service is
   * unlocked.
   */
  get isUnlocked(): boolean {
    return (
      this.isUnlockedState &&
      !!this.salt &&
      (!!this.key || !!this.legacyPassword)
    );
  }

  /**
   * Encrypt a plaintext string using the currently unlocked password and salt.
   * Throws if the service has not been unlocked.
   */
  async encrypt(data: string): Promise<string> {
    if (!this.isUnlocked || !this.salt) {
      throw new Error('Encryption service is locked. Call unlock() first.');
    }

    if (this.key) {
      try {
        return await encryptWithKey(this.key, data);
      } catch (error) {
        throw new Error(
          `Password encryption failed: ${(error as Error).message}`
        );
      }
    }

    return encryptLegacy(data, this.legacyPassword as string, this.salt);
  }

  /**
   * Decrypt a ciphertext string using the currently unlocked password and salt.
   * Throws if the service has not been unlocked.
   */
  async decrypt(data: string): Promise<string> {
    if (!this.isUnlocked || !this.salt) {
      throw new Error('Encryption service is locked. Call unlock() first.');
    }

    try {
      if (data.startsWith(FORMAT_PREFIX)) {
        if (!this.key) {
          throw new Error('Web Crypto is not available');
        }
        return await decryptWithKey(this.key, data);
      }

      if (!this.legacyPassword) {
        throw new Error('Value is not in a supported format');
      }
      return decryptLegacy(data, this.legacyPassword, this.salt);
    } catch (error) {
      throw new Error(
        `Password decryption failed: ${(error as Error).message}`
      );
    }
  }

  /**
   * Unlock the service with the given password (and optional salt/cipher).
   * For existing users, verifies the password using the stored test cipher.
   *
   * State only changes once the password has been verified, so a failed
   * unlock leaves a previously unlocked service usable.
   */
  async unlock(options: UnlockOptions): Promise<void> {
    if (options.method !== 'password') {
      throw new Error(
        'Password encryption service requires password unlock method'
      );
    }

    const { password, cipher } = options;
    if (!password) {
      throw new Error('Password is required for password unlock');
    }

    // New user - generate new salt
    if (!options.salt) {
      const salt = generateSalt();
      const key = await deriveKeyIfSupported(password, salt);
      this.setUnlocked(salt, key, key ? undefined : password);
      return;
    }

    // Existing user. The test cipher is the only way to verify the password,
    // so a record without one cannot be unlocked.
    const { salt } = options;
    if (!cipher) {
      throw new Error('Stored password data is incomplete');
    }

    if (cipher.startsWith(FORMAT_PREFIX)) {
      if (!hasWebCrypto()) {
        throw new Error('Web Crypto is not available');
      }

      const key = await deriveKey(password, salt);
      if (!(await this.verifyTestCipher(key, cipher))) {
        throw new Error('Invalid password');
      }
      this.setUnlocked(salt, key);
      return;
    }

    if (!verifyLegacyTestCipher(cipher, password, salt)) {
      throw new Error('Invalid password');
    }

    // Keep the password so the values in this record can still be read. The
    // derived key lets them be re-encrypted in the current format. The record
    // stays readable without it, so a failed derivation must not fail the
    // unlock.
    const key = await deriveKeyIfSupported(password, salt);
    this.setUnlocked(salt, key, password);
  }

  /**
   * Clear all in-memory password material and reset the unlocked state.
   */
  lock(): void {
    this.salt = undefined;
    this.key = undefined;
    this.legacyPassword = undefined;
    this.isUnlockedState = false;
  }

  /**
   * Return true if this service can handle the provided unlock method.
   */
  canHandle(method: UnlockMethod): boolean {
    return method === 'password';
  }

  /**
   * Get the current salt (for storage by repository)
   */
  getSalt(): string {
    if (!this.salt) {
      throw new Error('No salt available - unlock first');
    }
    return this.salt;
  }

  /**
   * Generate a test cipher (for storage by repository)
   */
  async createTestCipher(): Promise<string> {
    if (!this.isUnlocked || !this.salt) {
      throw new Error('No password/salt available - unlock first');
    }

    if (this.key) {
      return this.encrypt(TEST_DATA);
    }

    return createLegacyTestCipher(this.legacyPassword as string, this.salt);
  }

  /**
   * Returns true when a stored value is in the `LNC` format and this service
   * holds what it needs to re-encrypt it in the current format.
   */
  canUpgrade(value: string): boolean {
    return (
      !!this.key && !!this.legacyPassword && value.startsWith(LEGACY_PREFIX)
    );
  }

  /**
   * Stop keeping the password once nothing in the record is left in the
   * `LNC` format. From then on the derived key is all that is needed. Does
   * nothing without a derived key, where the password is the only way to
   * read and write the record.
   */
  forgetLegacyPassword(): void {
    if (this.key) {
      this.legacyPassword = undefined;
    }
  }

  private setUnlocked(
    salt: string,
    key?: CryptoKey,
    legacyPassword?: string
  ): void {
    this.salt = salt;
    this.key = key;
    this.legacyPassword = legacyPassword;
    this.isUnlockedState = true;
  }

  /**
   * AES-GCM authenticates the ciphertext, so decryption only succeeds with
   * the key the test cipher was created with.
   */
  private async verifyTestCipher(
    key: CryptoKey,
    cipher: string
  ): Promise<boolean> {
    try {
      return (await decryptWithKey(key, cipher)) === TEST_DATA;
    } catch {
      return false;
    }
  }
}
