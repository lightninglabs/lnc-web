import { PasswordEncryptionService } from '../encryption/passwordEncryptionService';
import { UnlockOptions } from '../types/lightningNodeConnect';
import { createLogger } from '../util/log';
import { BaseCredentialRepository } from './credentialRepository';

const log = createLogger('PasswordCredentialRepository');

/**
 * Password-based credential repository.
 * Uses localStorage for storage and PasswordEncryptionService for encryption.
 *
 * The record shares its localStorage key and field names with the `LNC`
 * class, so credentials stored by that class can be unlocked here. Their
 * values are re-encrypted in the current format on the first unlock.
 */
export class PasswordCredentialRepository extends BaseCredentialRepository {
  constructor(
    namespace: string,
    private encryption: PasswordEncryptionService
  ) {
    super(namespace);
  }

  /**
   * Returns true when the underlying encryption service is unlocked.
   */
  get isUnlocked(): boolean {
    return this.encryption.isUnlocked;
  }

  /**
   * Check if this repository has stored authentication data (salt/cipher)
   */
  get hasStoredAuthData(): boolean {
    return this.hasCredential('salt') && this.hasCredential('cipher');
  }

  /**
   * Unlock the underlying encryption service using the provided password,
   * loading any stored salt/cipher from localStorage.
   */
  async unlock(options: UnlockOptions): Promise<void> {
    if (options.method !== 'password') {
      throw new Error('Password repository requires password unlock method');
    }

    // Load salt and cipher from localStorage directly
    const storedAtStart = this.readStored();
    const salt = this.get('salt');
    const cipher = this.get('cipher');

    await this.encryption.unlock({
      method: 'password',
      password: options.password,
      salt,
      cipher
    });

    // If first time (no salt), store salt and test cipher. They are written
    // together because a salt without its test cipher can never be unlocked.
    if (!salt) {
      const testCipher = await this.encryption.createTestCipher();

      // Deriving the key takes a while, and another tab can store a record of
      // its own in that time. Writing a salt and test cipher over it would
      // leave that record's credentials unreadable.
      if (this.readStored() !== storedAtStart) {
        this.encryption.lock();
        throw new Error('Stored credentials changed during unlock');
      }

      this.setAll({ salt: this.encryption.getSalt(), cipher: testCipher });
    } else {
      await this.upgradeStoredValues();
    }
  }

  /**
   * Load and decrypt a credential value by key, or return undefined
   * if no value is stored or decryption fails.
   */
  async getCredential(key: string): Promise<string | undefined> {
    const encrypted = this.get(key);
    if (!encrypted) {
      log.debug(
        `No encrypted credential found for ${key} in ${this.namespace}`
      );
      return undefined;
    }

    try {
      return await this.encryption.decrypt(encrypted);
    } catch (error) {
      log.error(`Failed to decrypt credential ${key}:`, error);
      return undefined;
    }
  }

  /**
   * Encrypt and persist a credential value under the given key.
   * Throws if the repository has not been unlocked.
   */
  async setCredential(key: string, value: string): Promise<void> {
    if (!this.encryption.isUnlocked) {
      throw new Error('Repository is locked. Call unlock() first.');
    }

    const encrypted = await this.encryption.encrypt(value);
    this.set(key, encrypted);
  }

  /**
   * Lock the underlying encryption service and clear in-memory key material.
   */
  lock(): void {
    this.encryption.lock();
  }

  /**
   * Re-encrypt values stored in the `LNC` format. Does nothing for a record
   * that is already in the current format.
   *
   * This never fails the unlock. A value that could not be re-encrypted stays
   * as it is and is tried again on the next unlock.
   */
  private async upgradeStoredValues(): Promise<void> {
    try {
      // Only upgrade the record that is in storage right now. This repository
      // may have loaded it before another tab cleared or replaced it, and
      // writing a stale copy back would undo that.
      const snapshot = this.storedSnapshot();
      if (!snapshot) return;

      const upgraded = await this.reencryptStoredValues();
      if (Object.keys(upgraded).length === 0) return;

      // Re-encrypting is async, so check again before the single write.
      if (this.storedSnapshot() !== snapshot) return;

      this.setAll(upgraded);
      log.info(`Re-encrypted ${Object.keys(upgraded).length} stored values`);

      // The test cipher is only replaced when no other value is left in the
      // `LNC` format, so once it has been written the password is not needed.
      if (upgraded.cipher) {
        this.encryption.forgetLegacyPassword();
      }
    } catch (error) {
      log.error('Failed to re-encrypt stored credentials:', error);
    }
  }

  /**
   * Build the re-encrypted replacement for every value in the `LNC` format,
   * without writing anything.
   */
  private async reencryptStoredValues(): Promise<Record<string, string>> {
    const upgraded: Record<string, string> = {};
    let failed = false;

    for (const key of this.keys()) {
      const value: unknown = this.get(key);
      if (
        key === 'cipher' ||
        typeof value !== 'string' ||
        !this.encryption.canUpgrade(value)
      ) {
        continue;
      }

      try {
        const plaintext = await this.encryption.decrypt(value);
        upgraded[key] = await this.encryption.encrypt(plaintext);
      } catch (error) {
        log.error(`Failed to re-encrypt credential ${key}:`, error);
        failed = true;
      }
    }

    // The test cipher decides which format the next unlock expects, so it is
    // only replaced once nothing is left in the `LNC` format. A record in the
    // current format is unlocked without keeping the password, and a value
    // still in the `LNC` format could never be read again after that.
    const cipher = this.get('cipher');
    if (!failed && cipher && this.encryption.canUpgrade(cipher)) {
      try {
        upgraded.cipher = await this.encryption.createTestCipher();
      } catch (error) {
        log.error('Failed to re-encrypt the test cipher:', error);
      }
    }

    return upgraded;
  }
}
