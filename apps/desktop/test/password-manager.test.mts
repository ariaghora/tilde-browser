import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as ContractModule from '../src/shared/contract';
import type * as PasswordStoreModule from '../src/main/storage/password-store';
import type * as PasswordManagerModule from '../src/main/password-manager';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcManagerPath = path.resolve(testDir, '../src/main/password-manager.ts');
const distManagerPath = path.resolve(testDir, '../dist/main/password-manager.js');

const useCompiledDist =
  fs.existsSync(distManagerPath) &&
  fs.statSync(distManagerPath).mtimeMs >= fs.statSync(srcManagerPath).mtimeMs;

let contractMod: typeof ContractModule;
let storeMod: typeof PasswordStoreModule;
let managerMod: typeof PasswordManagerModule;

if (useCompiledDist) {
  contractMod = require('../dist/shared/contract.js') as typeof ContractModule;
  storeMod = require('../dist/main/storage/password-store.js') as typeof PasswordStoreModule;
  managerMod = require('../dist/main/password-manager.js') as typeof PasswordManagerModule;
} else {
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith('file:')
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (fs.existsSync(tsCandidate)) {
            return {
              url: pathToFileURL(tsCandidate).href,
              shortCircuit: true,
            };
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  contractMod = (await import('../src/shared/contract.ts')) as typeof ContractModule;
  storeMod = (await import('../src/main/storage/password-store.ts')) as typeof PasswordStoreModule;
  managerMod = (await import('../src/main/password-manager.ts')) as typeof PasswordManagerModule;
}

const { IPC_CHANNELS } = contractMod;
const { PasswordStore } = storeMod;
const {
  PasswordManager,
  createPasswordManager,
  isOriginAuthorizedForCredential,
  DEFAULT_TOUCH_ID_UNLOCK_CACHE_MS,
  DEFAULT_TWO_STEP_USERNAME_TTL_MS,
} = managerMod;

function makeTempDir(prefix = 'tilde-pw-mgr-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockKeyProtector(
  secretKey: Buffer = crypto.randomBytes(32),
  available = true,
): PasswordStoreModule.VaultKeyProtector & { setAvailable(next: boolean): void } {
  let isAvail = available;
  return {
    setAvailable(next: boolean) {
      isAvail = next;
    },
    isAvailable(): boolean {
      return isAvail;
    },
    encryptString(plaintext: string): Buffer {
      if (!isAvail) throw new Error('Mock keychain locked');
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', secretKey, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decryptString(encrypted: Buffer): string {
      if (!isAvail) throw new Error('Mock keychain locked');
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const enc = encrypted.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    },
  };
}

interface MockTouchId extends PasswordManagerModule.TouchIdPrompter {
  prompts: string[];
  setCanPrompt(next: boolean): void;
  setAllow(next: boolean, errorMessage?: string): void;
}

function createMockTouchId(canPromptInit = true, allowInit = true): MockTouchId {
  let canPromptVal = canPromptInit;
  let allowVal = allowInit;
  let denyMessage = 'User cancelled Touch ID';
  const prompts: string[] = [];

  return {
    prompts,
    setCanPrompt(next: boolean) {
      canPromptVal = next;
    },
    setAllow(next: boolean, errorMessage?: string) {
      allowVal = next;
      if (errorMessage) denyMessage = errorMessage;
    },
    canPrompt(): boolean {
      return canPromptVal;
    },
    async prompt(reason: string): Promise<void> {
      prompts.push(reason);
      if (!allowVal) {
        throw new Error(denyMessage);
      }
    },
  };
}

interface MockClipboard extends PasswordManagerModule.ClipboardWriter {
  value: string;
  writes: string[];
  clearedCount: number;
}

function createMockClipboard(): MockClipboard {
  const state: MockClipboard = {
    value: '',
    writes: [],
    clearedCount: 0,
    writeText(text: string) {
      state.value = text;
      state.writes.push(text);
    },
    readText() {
      return state.value;
    },
    clear() {
      state.value = '';
      state.clearedCount += 1;
    },
  };
  return state;
}

function createHarness(overrides: Partial<PasswordManagerModule.PasswordManagerOptions> = {}) {
  const dir = makeTempDir();
  const keyProtector = createMockKeyProtector();
  const touchId = createMockTouchId(true, true);
  const clipboard = createMockClipboard();
  let currentTime = 1_700_000_000_000;
  const now = () => currentTime;
  const advanceTime = (ms: number) => {
    currentTime += ms;
  };

  const store = new PasswordStore({
    dataDir: dir,
    keyProtector,
    now,
    log: () => {},
  });

  const manager = createPasswordManager({
    store,
    touchIdPrompter: touchId,
    clipboard,
    now,
    savePromptTimeoutMs: 0,
    clipboardClearMs: 0,
    log: () => {},
    ...overrides,
  });

  const cleanup = () => {
    manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, manager, keyProtector, touchId, clipboard, now, advanceTime, cleanup };
}

test('two-step login capture preserves username across same-origin step 2 and clears on cross-origin nav or TTL expiry', () => {
  const h = createHarness();
  try {
    // Step 1: identifier-only submission on accounts.example.com
    const step1 = h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://accounts.example.com/v3/signin/identifier',
      username: 'alice@example.com',
      password: '',
      usernameOnly: true,
    });
    assert.equal(step1, null);
    assert.equal(
      h.manager.getTrackedUsername('pane-1', 'https://accounts.example.com'),
      'alice@example.com',
    );

    // Same-origin navigation to password challenge MUST preserve tracked username
    h.manager.handlePaneNavigation('pane-1', 'https://accounts.example.com/v3/signin/challenge/pwd');
    assert.equal(
      h.manager.getTrackedUsername('pane-1', 'https://accounts.example.com'),
      'alice@example.com',
    );

    // Step 2: password-only submission captures the tracked username
    const secretPw = 'TwoStep-SuperSecret!88';
    const prompt = h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://accounts.example.com/v3/signin/challenge/pwd',
      username: '',
      password: secretPw,
    });
    assert.ok(prompt);
    assert.equal(prompt.username, 'alice@example.com');
    assert.equal(prompt.origin, 'https://accounts.example.com');
    assert.equal(prompt.hostname, 'accounts.example.com');
    assert.equal(prompt.mode, 'save');
    assert.equal(prompt.passwordLength, secretPw.length);

    // Zero plaintext password in snapshot
    assert.equal(JSON.stringify(h.manager.getStateSnapshot()).includes(secretPw), false);

    // Save the prompt and confirm credential stored with captured username
    const res = h.manager.respondSavePrompt(prompt.promptId, 'save');
    assert.equal(res.ok, true);
    assert.equal(res.savedEntry?.username, 'alice@example.com');
    assert.equal(h.manager.getPendingSavePrompt(), null);

    // Step 1 captured via username field blur is cleared by cross-origin navigation
    h.manager.handleFieldBlur({
      paneId: 'pane-2',
      origin: 'https://login.corp.example',
      usernameCandidate: 'bob@corp.example',
    });
    assert.equal(
      h.manager.getTrackedUsername('pane-2', 'https://login.corp.example'),
      'bob@corp.example',
    );
    h.manager.handlePaneNavigation('pane-2', 'https://evil.example/phish');
    assert.equal(h.manager.getTrackedUsername('pane-2', 'https://login.corp.example'), null);
    assert.equal(h.manager.getTrackedUsername('pane-2', 'https://evil.example'), null);

    // TTL expiry (~5 minutes) discards stale tracked username
    h.manager.recordTwoStepUsername('pane-3', 'https://sso.example.org', 'carol@example.org');
    assert.equal(
      h.manager.getTrackedUsername('pane-3', 'https://sso.example.org'),
      'carol@example.org',
    );
    h.advanceTime(DEFAULT_TWO_STEP_USERNAME_TTL_MS + 1_000);
    assert.equal(h.manager.getTrackedUsername('pane-3', 'https://sso.example.org'), null);
  } finally {
    h.cleanup();
  }
});

test('exact and HTTPS-only matching, zero plaintext in autofill popover, and origin-mismatch rejection before Touch ID', async () => {
  const h = createHarness();
  try {
    const ghPassword = 'Gh-Secret-Password#99';
    const ghEntry = h.manager.savePassword({
      origin: 'https://github.com/login',
      username: 'octocat',
      password: ghPassword,
      displayName: 'GitHub',
    });
    const httpEntry = h.manager.savePassword({
      origin: 'http://intranet.local:8080/login',
      username: 'dev',
      password: 'LocalOnlyPassword1!',
    });

    // Exact HTTPS match opens popover with metadata only
    const exactPopover = h.manager.handleFieldFocus({
      paneId: 'pane-1',
      origin: 'https://github.com/login',
      fieldKind: 'username',
      anchorRect: { x: 100, y: 200, width: 280, height: 36 },
      fieldToken: 'pwf-1',
    });
    assert.ok(exactPopover);
    assert.equal(exactPopover.options.length, 1);
    assert.equal(exactPopover.options[0]?.id, ghEntry.id);
    assert.equal(exactPopover.options[0]?.username, 'octocat');
    assert.equal(exactPopover.canGeneratePassword, false);
    assert.equal(JSON.stringify(exactPopover).includes(ghPassword), false);
    assert.equal(JSON.stringify(h.manager.getStateSnapshot()).includes(ghPassword), false);

    // Same-site HTTPS subdomain match is authorized
    const subPopover = h.manager.handleFieldFocus({
      paneId: 'pane-2',
      origin: 'https://gist.github.com/login',
      fieldKind: 'current-password',
      anchorRect: { x: 10, y: 20, width: 200, height: 30 },
    });
    assert.ok(subPopover);
    assert.equal(subPopover.options.length, 1);
    assert.equal(subPopover.options[0]?.id, ghEntry.id);

    // HTTP downgrade MUST NEVER match HTTPS credential on focus or fill
    const downgradePopover = h.manager.handleFieldFocus({
      paneId: 'pane-3',
      origin: 'http://github.com/login',
      fieldKind: 'current-password',
      anchorRect: { x: 10, y: 20, width: 200, height: 30 },
    });
    assert.equal(downgradePopover, null);

    const downgradeFill = await h.manager.resolveFillForSelection(
      'pane-3',
      ghEntry.id,
      'http://github.com/login',
    );
    assert.equal(downgradeFill.ok, false);
    assert.equal(downgradeFill.reason, 'origin-mismatch');
    assert.equal(downgradeFill.fill, undefined);
    // Security check: Touch ID MUST NOT even be prompted on origin mismatch
    assert.equal(h.touchId.prompts.length, 0);

    // Lookalike / attacker domain rejected before Touch ID
    const attackerFill = await h.manager.resolveFillForSelection(
      'pane-1',
      ghEntry.id,
      'https://github.com.evil.example/login',
    );
    assert.equal(attackerFill.ok, false);
    assert.equal(attackerFill.reason, 'origin-mismatch');
    assert.equal(h.touchId.prompts.length, 0);

    // HTTP credential matches ONLY exact HTTP origin+port, never subdomain or different port
    assert.equal(
      isOriginAuthorizedForCredential('http://intranet.local:8080', 'http://intranet.local:8080'),
      true,
    );
    assert.equal(
      isOriginAuthorizedForCredential('http://intranet.local:8080', 'http://sub.intranet.local:8080'),
      false,
    );
    assert.equal(
      isOriginAuthorizedForCredential('http://intranet.local:8080', 'http://intranet.local:9090'),
      false,
    );
    const wrongPortFill = await h.manager.resolveFillForSelection(
      'pane-4',
      httpEntry.id,
      'http://intranet.local:9090',
    );
    assert.equal(wrongPortFill.ok, false);
    assert.equal(wrongPortFill.reason, 'origin-mismatch');

    // Non-HTTP(S) origins rejected cleanly
    assert.equal(
      h.manager.handleFieldFocus({
        paneId: 'pane-5',
        origin: 'file:///Users/test/login.html',
        fieldKind: 'new-password',
        anchorRect: { x: 0, y: 0, width: 100, height: 30 },
      }),
      null,
    );
    const nonHttpFill = await h.manager.resolveFillForSelection(
      'pane-5',
      ghEntry.id,
      'about:blank',
    );
    assert.equal(nonHttpFill.ok, false);
    assert.equal(nonHttpFill.reason, 'invalid-origin');

    // Blur-then-click grace window (simulating clicking #top-popover) succeeds for matching origin
    h.manager.handleFieldFocus({
      paneId: 'pane-1',
      origin: 'https://github.com/login',
      fieldKind: 'username',
      anchorRect: { x: 100, y: 200, width: 280, height: 36 },
      fieldToken: 'pwf-9',
    });
    h.manager.handleFieldBlur({ paneId: 'pane-1', fieldToken: 'pwf-9' });
    assert.equal(h.manager.getActiveAutofill(), null);

    const validFill = await h.manager.resolveFillForSelection(
      'pane-1',
      ghEntry.id,
      'https://github.com/login',
    );
    assert.equal(validFill.ok, true);
    assert.equal(validFill.fill?.username, 'octocat');
    assert.equal(validFill.fill?.password, ghPassword);
    assert.equal(validFill.fill?.fieldToken, 'pwf-9');
    assert.equal(h.touchId.prompts.length, 1);

    // Anchor rect updates while focused
    h.manager.handleFieldFocus({
      paneId: 'pane-1',
      origin: 'https://github.com/login',
      fieldKind: 'username',
      anchorRect: { x: 100, y: 200, width: 280, height: 36 },
      fieldToken: 'pwf-10',
    });
    assert.equal(
      h.manager.handleFieldAnchorUpdate({
        paneId: 'pane-1',
        origin: 'https://github.com',
        anchorRect: { x: 100, y: 140, width: 280, height: 36 },
        fieldToken: 'pwf-10',
      }),
      true,
    );
    assert.equal(h.manager.getActiveAutofill()?.anchorRect.y, 140);
  } finally {
    h.cleanup();
  }
});

test('Touch ID grant, denial, 60s unlock cache, reset, optional autofill gate, and explicit CSV export gate', async () => {
  const h = createHarness();
  try {
    const entry = h.manager.savePassword({
      origin: 'https://vault.example.com',
      username: 'ada',
      password: 'Ada-TouchId-Secret!77',
    });

    // Denied Touch ID blocks revealPassword & copyPassword
    h.touchId.setAllow(false, 'Touch ID cancelled by user');
    const deniedReveal = await h.manager.revealPassword(entry.id);
    assert.equal(deniedReveal.ok, false);
    assert.equal(deniedReveal.cancelled, true);
    assert.equal(deniedReveal.password, undefined);
    assert.equal(h.touchId.prompts.length, 1);

    const deniedCopy = await h.manager.copyPassword(entry.id);
    assert.equal(deniedCopy.ok, false);
    assert.equal(deniedCopy.cancelled, true);
    assert.equal(h.clipboard.writes.length, 0);
    assert.equal(h.touchId.prompts.length, 2);

    // Denied Touch ID blocks autofill when requireTouchId === true
    const deniedFill = await h.manager.resolveFillForSelection(
      'pane-1',
      entry.id,
      'https://vault.example.com',
    );
    assert.equal(deniedFill.ok, false);
    assert.equal(deniedFill.cancelled, true);
    assert.equal(deniedFill.reason, 'touch-id-denied');
    assert.equal(deniedFill.fill, undefined);
    assert.equal(h.touchId.prompts.length, 3);

    // Grant Touch ID -> populates 60s unlock cache
    h.touchId.setAllow(true);
    const okReveal1 = await h.manager.revealPassword(entry.id);
    assert.equal(okReveal1.ok, true);
    assert.equal(okReveal1.password, 'Ada-TouchId-Secret!77');
    assert.equal(h.touchId.prompts.length, 4);
    assert.equal(h.manager.isTouchIdUnlocked(), true);

    // Consecutive reveal & copy within 60s reuse cache without re-prompting
    h.advanceTime(30_000);
    const okReveal2 = await h.manager.revealPassword(entry.id);
    assert.equal(okReveal2.ok, true);
    const okCopy = await h.manager.copyPassword(entry.id);
    assert.equal(okCopy.ok, true);
    assert.equal(h.clipboard.value, 'Ada-TouchId-Secret!77');
    assert.equal(h.touchId.prompts.length, 4);

    // Bulk CSV export explicitly bypasses the unlock cache and prompts Touch ID fresh
    h.touchId.setAllow(false);
    const deniedExport = await h.manager.exportCsvText();
    assert.equal(deniedExport.ok, false);
    assert.equal(deniedExport.cancelled, true);
    assert.equal(deniedExport.csvText, undefined);
    assert.equal(h.touchId.prompts.length, 5);

    h.touchId.setAllow(true);
    const okExport = await h.manager.exportCsvText({ format: 'safari' });
    assert.equal(okExport.ok, true);
    assert.equal(okExport.exportedCount, 1);
    assert.ok(okExport.csvText?.includes('Ada-TouchId-Secret!77'));
    assert.equal(h.touchId.prompts.length, 6);

    // Advancing past 60s TTL expires unlock cache
    h.advanceTime(DEFAULT_TOUCH_ID_UNLOCK_CACHE_MS + 1);
    assert.equal(h.manager.isTouchIdUnlocked(), false);
    await h.manager.revealPassword(entry.id);
    assert.equal(h.touchId.prompts.length, 7);

    // Explicit reset forces immediate re-prompt
    h.manager.resetTouchIdUnlockCache();
    assert.equal(h.manager.isTouchIdUnlocked(), false);
    await h.manager.revealPassword(entry.id);
    assert.equal(h.touchId.prompts.length, 8);

    // When requireTouchId is disabled, autofill does NOT prompt Touch ID
    h.manager.resetTouchIdUnlockCache();
    h.manager.updateConfig({ requireTouchId: false });
    const noTouchFill = await h.manager.resolveFillForSelection(
      'pane-1',
      entry.id,
      'https://vault.example.com',
    );
    assert.equal(noTouchFill.ok, true);
    assert.equal(noTouchFill.fill?.password, 'Ada-TouchId-Secret!77');
    assert.equal(h.touchId.prompts.length, 8);
  } finally {
    h.cleanup();
  }
});

test('save, update, unchanged-skip, dismiss, never-save, and auto-timeout prompt flows', async () => {
  const h = createHarness();
  try {
    // 1. Initial save prompt
    const savePrompt = h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://app.example.io/login',
      url: 'https://app.example.io/login',
      title: 'Example App',
      username: 'user1',
      password: 'InitialPassword!11',
    });
    assert.ok(savePrompt);
    assert.equal(savePrompt.mode, 'save');
    assert.equal(savePrompt.username, 'user1');

    // Allow username edit in prompt response
    const saved = h.manager.respondSavePrompt(savePrompt.promptId, 'save', {
      username: 'user1@example.io',
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.savedEntry?.username, 'user1@example.io');

    // 2. Submitting the exact same credential does NOT re-prompt
    const redundant = h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://app.example.io/login',
      username: 'user1@example.io',
      password: 'InitialPassword!11',
    });
    assert.equal(redundant, null);

    // 3. Submitting a rotated password opens an 'update' prompt referencing existingEntryId
    const updatePrompt = h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://app.example.io/settings/password',
      username: 'user1@example.io',
      password: 'RotatedPassword!22',
    });
    assert.ok(updatePrompt);
    assert.equal(updatePrompt.mode, 'update');
    assert.equal(updatePrompt.existingEntryId, saved.savedEntry?.id);

    const updated = h.manager.respondSavePrompt(updatePrompt.promptId, 'update');
    assert.equal(updated.ok, true);
    const revealed = await h.manager.revealPassword(saved.savedEntry!.id);
    assert.equal(revealed.ok, true);
    assert.equal(revealed.password, 'RotatedPassword!22');

    // 4. Dismiss discards without persisting
    const dismissPrompt = h.manager.handleFormSubmitted({
      paneId: 'pane-2',
      origin: 'https://dismiss.example.com',
      username: 'temp',
      password: 'TempPassword!33',
    });
    assert.ok(dismissPrompt);
    assert.equal(h.manager.respondSavePrompt(dismissPrompt.promptId, 'dismiss').ok, true);
    assert.equal(h.manager.listPasswords('dismiss.example.com').length, 0);

    // 5. Never-save blocks future save prompts for that origin until removed
    const neverPrompt = h.manager.handleFormSubmitted({
      paneId: 'pane-3',
      origin: 'https://bank.example.com/auth',
      username: 'saver',
      password: 'BankPassword!44',
    });
    assert.ok(neverPrompt);
    assert.equal(h.manager.respondSavePrompt(neverPrompt.promptId, 'never').ok, true);
    assert.equal(h.manager.listNeverSaveOrigins().length, 1);
    assert.equal(h.manager.listNeverSaveOrigins()[0]?.origin, 'https://bank.example.com');

    assert.equal(
      h.manager.handleFormSubmitted({
        paneId: 'pane-3',
        origin: 'https://bank.example.com/auth',
        username: 'saver',
        password: 'BankPassword!44',
      }),
      null,
    );

    assert.equal(h.manager.removeNeverSaveOrigin('https://bank.example.com'), true);
    assert.ok(
      h.manager.handleFormSubmitted({
        paneId: 'pane-3',
        origin: 'https://bank.example.com/auth',
        username: 'saver',
        password: 'BankPassword!44',
      }),
    );

    // 6. autoOfferSave: false suppresses save prompts
    h.manager.updateConfig({ autoOfferSave: false });
    assert.equal(h.manager.getPendingSavePrompt(), null);
    assert.equal(
      h.manager.handleFormSubmitted({
        paneId: 'pane-4',
        origin: 'https://nooffer.example.com',
        username: 'quiet',
        password: 'QuietPassword!55',
      }),
      null,
    );
  } finally {
    h.cleanup();
  }
});

test('strict opt-out disabling, new-password generation, CSV import, and pane close cleanup', async () => {
  const h = createHarness();
  try {
    const entry = h.manager.savePassword({
      origin: 'https://service.example.com',
      username: 'maya',
      password: 'Maya-Password!66',
    });

    // new-password field opens popover with canGeneratePassword even with 0 saved entries
    const genPopover = h.manager.handleFieldFocus({
      paneId: 'pane-signup',
      origin: 'https://fresh-signup.dev/register',
      fieldKind: 'new-password',
      anchorRect: { x: 20, y: 40, width: 240, height: 34 },
      fieldToken: 'pwf-gen',
    });
    assert.ok(genPopover);
    assert.equal(genPopover.canGeneratePassword, true);
    assert.equal(genPopover.options.length, 0);

    const genFill = h.manager.resolveGeneratedPasswordFill(
      'pane-signup',
      'https://fresh-signup.dev/register',
      { length: 24 },
    );
    assert.equal(genFill.ok, true);
    assert.equal(genFill.fill?.generated, true);
    assert.equal(genFill.fill?.password.length, 24);
    assert.equal(genFill.fill?.fieldToken, 'pwf-gen');

    // Stage active autofill, save prompt, and two-step tracker on pane-1, plus tracker on pane-2
    h.manager.handleFieldFocus({
      paneId: 'pane-1',
      origin: 'https://service.example.com',
      fieldKind: 'username',
      anchorRect: { x: 10, y: 10, width: 200, height: 32 },
    });
    h.manager.recordTwoStepUsername('pane-1', 'https://service.example.com', 'maya');
    h.manager.handleFormSubmitted({
      paneId: 'pane-1',
      origin: 'https://service.example.com',
      username: 'new-user',
      password: 'BrandNewPassword!77',
    });
    h.manager.recordTwoStepUsername('pane-2', 'https://other.example.com', 'leo');

    // cancelForPane('pane-1') clears pane-1 state without disturbing pane-2
    h.manager.cancelForPane('pane-1');
    assert.equal(h.manager.getActiveAutofill(), null);
    assert.equal(h.manager.getPendingSavePrompt(), null);
    assert.equal(h.manager.getTrackedUsername('pane-1', 'https://service.example.com'), null);
    assert.equal(h.manager.getTrackedUsername('pane-2', 'https://other.example.com'), 'leo');

    // Opt-out disabling clears all state and refuses focus, submit, autofill, and generation
    h.manager.updateConfig({ enabled: false });
    assert.equal(h.manager.isEnabled(), false);
    assert.equal(h.manager.getTrackedUsername('pane-2', 'https://other.example.com'), null);
    assert.equal(
      h.manager.handleFieldFocus({
        paneId: 'pane-1',
        origin: 'https://service.example.com',
        fieldKind: 'username',
        anchorRect: { x: 10, y: 10, width: 200, height: 32 },
      }),
      null,
    );
    assert.equal(
      h.manager.handleFormSubmitted({
        paneId: 'pane-1',
        origin: 'https://service.example.com',
        username: 'maya',
        password: 'AnotherPassword!88',
      }),
      null,
    );
    const disabledFill = await h.manager.resolveFillForSelection(
      'pane-1',
      entry.id,
      'https://service.example.com',
    );
    assert.equal(disabledFill.ok, false);
    assert.equal(disabledFill.reason, 'disabled');
    assert.equal(h.touchId.prompts.length, 0);

    const disabledGen = h.manager.resolveGeneratedPasswordFill(
      'pane-1',
      'https://service.example.com',
    );
    assert.equal(disabledGen.ok, false);
    assert.equal(disabledGen.reason, 'disabled');

    // CSV import & query filter work via manager
    const csvRes = h.manager.importCsvText(
      'Title,URL,Username,Password,Notes\r\n' +
        'Linear,https://linear.app/login,dev@linear.app,LinSecret!99,team\r\n',
    );
    assert.equal(csvRes.ok, true);
    assert.equal(csvRes.importedCount, 1);
    assert.equal(h.manager.listPasswords('linear').length, 1);
    assert.equal(h.manager.updatePassword(entry.id, { displayName: 'Service Updated' })?.displayName, 'Service Updated');
    assert.equal(h.manager.deletePassword(entry.id), true);
  } finally {
    h.cleanup();
  }
});

test('pane-preload isolated-world password detector preserves zero-BotGuard-impact invariants and fills controlled inputs reliably', () => {
  const preloadPath = path.resolve(testDir, '../src/preload/pane-preload.ts');
  const preloadSource = fs.readFileSync(preloadPath, 'utf8');

  // 1. Exact IPC channel parity with contract.ts
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordFieldFocus}'`));
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordFieldBlur}'`));
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordFieldAnchorUpdate}'`));
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordFormSubmitted}'`));
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordApplyFill}'`));
  assert.ok(preloadSource.includes(`'${IPC_CHANNELS.pane.passwordSetEnabled}'`));

  // 2. Isolate the password detector section and assert zero main-world injection / zero DOM injection
  const sectionStart = preloadSource.indexOf('// Built-in Password Manager — Isolated-World');
  const sectionEnd = preloadSource.indexOf('installIsolatedPasswordDetector();');
  assert.ok(sectionStart > 0 && sectionEnd > sectionStart, 'Expected isolated password detector section in pane-preload.ts');
  const pwSection = preloadSource.slice(sectionStart, sectionEnd + 'installIsolatedPasswordDetector();'.length);
  const pwCodeOnly = pwSection
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  assert.equal(pwCodeOnly.includes('executeJavaScript'), false, 'Password manager MUST NOT inject main-world JS');
  assert.equal(pwCodeOnly.includes('createElement'), false, 'Password manager MUST NOT inject overlay DOM into web pages');
  assert.equal(pwCodeOnly.includes('appendChild'), false, 'Password manager MUST NOT mutate page DOM');
  assert.equal(pwCodeOnly.includes('insertBefore'), false, 'Password manager MUST NOT mutate page DOM');
  assert.ok(
    pwSection.includes("Object.getOwnPropertyDescriptor(\n  HTMLInputElement.prototype,\n  'value',") ||
      pwSection.includes("Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')"),
    'Must use native HTMLInputElement.prototype value setter for React/Vue/Angular controlled inputs',
  );
  assert.ok(pwSection.includes('composedPath'), 'Must support open Shadow DOM traversal via composedPath()');

  // 3. Runtime behavioral test in a lightweight isolated DOM harness (transpiled via TypeScript)
  const ts = require('typescript') as typeof import('typescript');
  const snippetSource = `
    const CH_PASSWORD_FIELD_FOCUS = '${IPC_CHANNELS.pane.passwordFieldFocus}';
    const CH_PASSWORD_FIELD_BLUR = '${IPC_CHANNELS.pane.passwordFieldBlur}';
    const CH_PASSWORD_FIELD_ANCHOR_UPDATE = '${IPC_CHANNELS.pane.passwordFieldAnchorUpdate}';
    const CH_PASSWORD_FORM_SUBMITTED = '${IPC_CHANNELS.pane.passwordFormSubmitted}';
    const CH_PASSWORD_APPLY_FILL = '${IPC_CHANNELS.pane.passwordApplyFill}';
    const CH_PASSWORD_SET_ENABLED = '${IPC_CHANNELS.pane.passwordSetEnabled}';
    ${pwSection}
  `;
  const transpiled = ts.transpileModule(snippetSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  }).outputText;

  const sentIpc: Array<{ channel: string; payload: unknown }> = [];
  const ipcListeners = new Map<string, Array<(_event: unknown, arg: unknown) => void>>();
  const windowListeners = new Map<string, Array<(event: unknown) => void>>();

  class FakeEvent {
    type: string;
    bubbles: boolean;
    composed: boolean;
    target: unknown = null;
    private path: unknown[];
    constructor(type: string, init: { bubbles?: boolean; composed?: boolean; path?: unknown[] } = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.composed = Boolean(init.composed);
      this.path = init.path ?? [];
    }
    composedPath(): unknown[] {
      return this.path.length > 0 ? this.path : [this.target];
    }
  }

  class FakeElement {
    attrs = new Map<string, string>();
    shadowRoot: FakeShadowRoot | null = null;
    isConnected = true;
    hidden = false;
    textContent = '';
    closestSelectorMap = new Map<string, FakeElement | null>();
    rootNode: unknown = null;
    getAttribute(name: string): string | null {
      return this.attrs.get(name.toLowerCase()) ?? null;
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name.toLowerCase());
    }
    closest(selector: string): FakeElement | null {
      return this.closestSelectorMap.get(selector) ?? null;
    }
    getRootNode(): unknown {
      return this.rootNode ?? fakeDocument;
    }
    querySelectorAll(_sel: string): FakeElement[] {
      return [];
    }
  }

  class FakeShadowRoot {
    inputs: FakeInputElement[] = [];
    elements: FakeElement[] = [];
    querySelectorAll(sel: string): FakeElement[] {
      if (sel === 'input') return this.inputs;
      return this.elements;
    }
  }

  class FakeFormElement extends FakeElement {
    elements: FakeInputElement[] = [];
    override querySelectorAll(sel: string): FakeElement[] {
      if (sel === 'input') return this.elements;
      return this.elements;
    }
  }

  class FakeButtonElement extends FakeElement {
    type = 'submit';
  }

  let nativeSetterCalls = 0;
  class FakeInputElement extends FakeElement {
    type = 'text';
    name = '';
    id = '';
    disabled = false;
    readOnly = false;
    form: FakeFormElement | null = null;
    dispatchedEvents: string[] = [];
    rect = { left: 40, top: 80, width: 220, height: 32 };
    private _value = '';

    get value(): string {
      return this._value;
    }
    set value(next: string) {
      nativeSetterCalls += 1;
      this._value = String(next);
    }

    getBoundingClientRect() {
      return this.rect;
    }
    dispatchEvent(ev: FakeEvent): boolean {
      this.dispatchedEvents.push(ev.type);
      return true;
    }
  }

  const fakeDocument = {
    title: 'Sign in — Demo',
    activeElement: null as FakeElement | null,
    querySelectorAll(_sel: string): FakeElement[] {
      return [];
    },
  };

  let rafCallback: (() => void) | null = null;
  const fakeWindow: Record<string, unknown> = {
    location: {
      protocol: 'https:',
      hostname: 'accounts.example.com',
      origin: 'https://accounts.example.com',
      href: 'https://accounts.example.com/signin',
      pathname: '/signin',
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    requestAnimationFrame(cb: () => void) {
      rafCallback = cb;
      return 1;
    },
    cancelAnimationFrame() {
      rafCallback = null;
    },
    getComputedStyle() {
      return { display: 'block', visibility: 'visible' };
    },
  };
  fakeWindow.top = fakeWindow;

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    Event: FakeEvent,
    Element: FakeElement,
    ShadowRoot: FakeShadowRoot,
    HTMLFormElement: FakeFormElement,
    HTMLInputElement: FakeInputElement,
    HTMLButtonElement: FakeButtonElement,
    performance: { now: () => 1000 },
    ipcRenderer: {
      send(channel: string, payload: unknown) {
        sentIpc.push({ channel, payload });
      },
      on(channel: string, listener: (_event: unknown, arg: unknown) => void) {
        const list = ipcListeners.get(channel) ?? [];
        list.push(listener);
        ipcListeners.set(channel, list);
      },
    },
  };

  const protoKeysBefore = Object.getOwnPropertyNames(FakeInputElement.prototype).slice();
  vm.runInNewContext(transpiled, sandbox);
  const protoKeysAfter = Object.getOwnPropertyNames(FakeInputElement.prototype).slice();
  assert.deepEqual(protoKeysAfter, protoKeysBefore, 'Must not modify HTMLInputElement.prototype');

  const dispatchWinEvent = (type: string, ev: FakeEvent & Record<string, unknown>) => {
    for (const fn of windowListeners.get(type) ?? []) {
      fn(ev);
    }
  };
  const emitIpcFromMain = (channel: string, payload: unknown) => {
    for (const fn of ipcListeners.get(channel) ?? []) {
      fn({}, payload);
    }
  };

  // Build Shadow DOM login inputs (username + password inside open ShadowRoot)
  const shadow = new FakeShadowRoot();
  const shadowHost = new FakeElement();
  shadowHost.shadowRoot = shadow;

  const userInput = new FakeInputElement();
  userInput.type = 'email';
  userInput.attrs.set('autocomplete', 'username');
  userInput.rootNode = shadow;

  const passInput = new FakeInputElement();
  passInput.type = 'password';
  passInput.attrs.set('autocomplete', 'current-password');
  passInput.rootNode = shadow;
  passInput.rect = { left: 40, top: 130, width: 220, height: 32 };

  shadow.inputs.push(userInput, passInput);

  // Focus via composedPath() (Shadow DOM traversal)
  const focusEv = new FakeEvent('focusin', { path: [userInput, shadowHost] });
  focusEv.target = shadowHost;
  dispatchWinEvent('focusin', focusEv as FakeEvent & Record<string, unknown>);

  assert.equal(sentIpc.length, 1);
  assert.equal(sentIpc[0]?.channel, IPC_CHANNELS.pane.passwordFieldFocus);
  const focusPayload = sentIpc[0]?.payload as Record<string, unknown>;
  assert.equal(focusPayload.fieldKind, 'username');
  assert.equal(focusPayload.origin, 'https://accounts.example.com');
  assert.deepEqual({ ...(focusPayload.anchorRect as Record<string, unknown>) }, { x: 40, y: 80, width: 220, height: 32 });
  const fieldToken = String(focusPayload.fieldToken);

  // rAF-throttled scroll anchor update
  userInput.rect = { left: 40, top: 55, width: 220, height: 32 };
  dispatchWinEvent('scroll', new FakeEvent('scroll') as FakeEvent & Record<string, unknown>);
  assert.ok(rafCallback, 'Expected rAF callback scheduled on scroll');
  (rafCallback as () => void)();
  assert.equal(sentIpc.at(-1)?.channel, IPC_CHANNELS.pane.passwordFieldAnchorUpdate);
  assert.deepEqual(
    { ...((sentIpc.at(-1)?.payload as Record<string, unknown>).anchorRect as Record<string, unknown>) },
    { x: 40, y: 55, width: 220, height: 32 },
  );

  // Autofill refuses mismatched origin
  emitIpcFromMain(IPC_CHANNELS.pane.passwordApplyFill, {
    origin: 'https://evil.example.com',
    username: 'stolen@example.com',
    password: 'LeakedPassword!1',
    fieldToken,
  });
  assert.equal(userInput.value, '');
  assert.equal(passInput.value, '');

  // Autofill applies matching origin through native setter and dispatches input + change events
  nativeSetterCalls = 0;
  emitIpcFromMain(IPC_CHANNELS.pane.passwordApplyFill, {
    origin: 'https://accounts.example.com',
    username: 'alice@example.com',
    password: 'FilledPassword!99',
    fieldToken,
  });
  assert.equal(userInput.value, 'alice@example.com');
  assert.equal(passInput.value, 'FilledPassword!99');
  assert.equal(nativeSetterCalls, 2);
  assert.deepEqual(userInput.dispatchedEvents, ['input', 'change']);
  assert.deepEqual(passInput.dispatchedEvents, ['input', 'change']);

  // Pressing Enter on password input reports form submission
  const enterEv = Object.assign(new FakeEvent('keydown', { path: [passInput, shadowHost] }), {
    key: 'Enter',
    isComposing: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
  });
  dispatchWinEvent('keydown', enterEv);
  assert.equal(sentIpc.at(-1)?.channel, IPC_CHANNELS.pane.passwordFormSubmitted);
  const submitPayload = sentIpc.at(-1)?.payload as Record<string, unknown>;
  assert.equal(submitPayload.username, 'alice@example.com');
  assert.equal(submitPayload.password, 'FilledPassword!99');

  // Strict opt-out via passwordSetEnabled(false) silences all detection and refuses fill
  const countBeforeDisable = sentIpc.length;
  emitIpcFromMain(IPC_CHANNELS.pane.passwordSetEnabled, false);
  dispatchWinEvent('focusin', focusEv as FakeEvent & Record<string, unknown>);
  assert.equal(sentIpc.length, countBeforeDisable, 'No IPC emitted while disabled');

  userInput.value = '';
  emitIpcFromMain(IPC_CHANNELS.pane.passwordApplyFill, {
    origin: 'https://accounts.example.com',
    username: 'should-not-fill',
    password: 'should-not-fill',
    fieldToken,
  });
  assert.equal(userInput.value, '', 'Autofill must refuse to write when disabled');
});
