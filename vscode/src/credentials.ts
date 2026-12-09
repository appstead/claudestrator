// The trackers' and forges' credentials the window keeps: Atlassian's and Bitbucket's API tokens in the secret
// storage, their site and email in the settings, the environment's when neither is set.
import * as vscode from 'vscode';
import { AtlassianClient } from '../../core/src/atlassian';
import { BitbucketClient } from '../../core/src/bitbucket';
import { settings } from './settings';

const ATLASSIAN_SECRET_KEY = 'claudestrator.atlassianToken';
const BITBUCKET_SECRET_KEY = 'claudestrator.bitbucketToken';
/** The secrets kept here, by their keys in the secret storage: the background engine gets them too. */
const CREDENTIAL_KEYS = [ATLASSIAN_SECRET_KEY, BITBUCKET_SECRET_KEY] as const;

interface CredentialsArgs {
  secrets: vscode.SecretStorage;
  /** A token was saved or forgotten: the background engine is told. */
  changed: () => void;
}

class Credentials {
  readonly #secrets: vscode.SecretStorage;
  readonly #changed: () => void;
  #atlassian: string | undefined;
  #bitbucket: string | undefined;

  constructor({ secrets, changed }: CredentialsArgs) {
    this.#secrets = secrets;
    this.#changed = changed;
  }

  /** Reads the tokens from the secret storage again. */
  async reload(): Promise<void> {
    this.#atlassian = await this.#secrets.get(ATLASSIAN_SECRET_KEY);
    this.#bitbucket = await this.#secrets.get(BITBUCKET_SECRET_KEY);
  }

  /** Whether a token is saved here, not taken from the environment. */
  get hasAtlassianToken(): boolean {
    return Boolean(this.#atlassian);
  }

  get hasBitbucketToken(): boolean {
    return Boolean(this.#bitbucket);
  }

  atlassianAuth() {
    const s = settings();
    const site = s.get<string>('atlassian.site') || process.env.ATLASSIAN_SITE;
    const email = s.get<string>('atlassian.email') || process.env.ATLASSIAN_EMAIL;
    const token = this.#atlassian || process.env.ATLASSIAN_API_TOKEN;
    return site && email && token ? { site, email, token } : null;
  }

  atlassian() {
    const auth = this.atlassianAuth();
    return auth ? new AtlassianClient(auth) : null;
  }

  async saveAtlassian({ site, email, token }: { site?: string; email?: string; token?: string | undefined }): Promise<void> {
    const s = settings();
    await s.update('atlassian.site', site || '', vscode.ConfigurationTarget.Global);
    await s.update('atlassian.email', email || '', vscode.ConfigurationTarget.Global);
    if (token !== undefined) {
      if (token) await this.#secrets.store(ATLASSIAN_SECRET_KEY, token);
      else await this.#secrets.delete(ATLASSIAN_SECRET_KEY);
      this.#atlassian = token || undefined;
      this.#changed();
    }
  }

  /** Bitbucket Cloud's credentials: its email (else the Atlassian one) and the API token; null until both are there. */
  bitbucketAuth() {
    const s = settings();
    const email = s.get<string>('bitbucket.email') || process.env.BITBUCKET_EMAIL || s.get<string>('atlassian.email') || process.env.ATLASSIAN_EMAIL;
    const token = this.#bitbucket || process.env.BITBUCKET_API_TOKEN;
    return email && token ? { email, token } : null;
  }

  bitbucket() {
    const auth = this.bitbucketAuth();
    return auth ? new BitbucketClient(auth) : null;
  }

  async saveBitbucket({ email, token }: { email?: string; token?: string | undefined }): Promise<void> {
    await settings().update('bitbucket.email', email || '', vscode.ConfigurationTarget.Global);
    if (token !== undefined) {
      if (token) await this.#secrets.store(BITBUCKET_SECRET_KEY, token);
      else await this.#secrets.delete(BITBUCKET_SECRET_KEY);
      this.#bitbucket = token || undefined;
      this.#changed();
    }
  }
}

export { Credentials, CREDENTIAL_KEYS };
