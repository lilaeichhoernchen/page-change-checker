import type { Page } from 'playwright';

import { imagesReady, pageValidity } from './journal.js';
import type { StageObserver } from './pipeline.js';
import {
  acceptedObservations,
  compareSignatures,
  confirmEvidence,
  evaluateEvidence,
  extractStatistic
} from './rules.js';
import type { MonitorRule, Observation, PageEvidence, Signature } from './rules.js';
import { semanticSnapshot } from './semantic.js';
import { maskSignature } from './visual.js';

export interface CaptureOptions {
  readDiscussion?: (page: Page, ruleId: string) => Promise<string>;
  navigate: () => Promise<number | null>;
  authenticate: (url: string, text: string) => string | null;
  authenticatedSelector?: string;
  recoverAuthentication?: () => Promise<void>;
  requiredStatistics?: string[];
  authenticateSession?: () => Promise<boolean>;
  onStage?: StageObserver;
  title?: (title: string) => string;
  timeoutMs?: number;
  preScreenshotWaitMs?: number;
  requireLoadedImages?: boolean;
  minimumLoadedImages?: number;
  imageReadinessTimeoutMs?: number;
  imageDecodeTimeoutMs?: number;
  imageLoadAttempts?: number;
  eagerLoadImages?: boolean;
  reloadOnIncompleteImages?: boolean;
  confirmationWaitMs?: number;
}
export interface CaptureBundle {
  evidence: PageEvidence;
  screenshot?: Buffer;
  signature?: Signature;
}

class CaptureConsistencyError extends Error {}
class CaptureReadinessError extends Error {}
class CaptureAuthenticationError extends Error {}

function ruleCaptureFailure(rule: MonitorRule, error: unknown): string {
  if (rule.kind === 'visibleTextSnapshot' && rule.discussionSnapshot && error instanceof Error) {
    const message = error.message;
    if (
      message.startsWith('Discussion scan rate limited') ||
      message.startsWith('Discussion scan deferred by server rate limit')
    )
      return 'Discussion provider rate limit; retry deferred.';
    if (message === 'No due discussion thread could be validated; prior baseline retained')
      return message;
    if (error.name === 'TimeoutError') return 'Discussion index or thread did not finish loading.';
    return 'Discussion reader could not verify the feed or thread.';
  }
  return 'Required element was not found or could not be captured.';
}

async function validate(page: Page, status: number | null, options: CaptureOptions) {
  if (status !== null && status >= 400) throw new Error(`HTTP ${status}; evidence not compared`);
  const deadline = Date.now() + (options.timeoutMs ?? 30000);
  let text: string, title: string;
  for (;;) {
    text = await page.locator('body').innerText({ timeout: options.timeoutMs ?? 30000 });
    title = options.title?.(await page.title()) ?? (await page.title());
    const unavailable = pageValidity({
      title,
      text,
      finalUrl: page.url(),
      offlineDetected: (await page.locator('#main-frame-error, body.neterror').count()) > 0
    });
    if (unavailable) throw new CaptureReadinessError(unavailable);
    const authError = options.authenticate(page.url(), text);
    if (authError) throw new CaptureAuthenticationError(authError);
    if ((options.requiredStatistics ?? []).every((label) => extractStatistic(text, label) !== null))
      break;
    if (Date.now() >= deadline)
      throw new CaptureReadinessError(
        'Required profile statistics did not finish loading; baseline retained'
      );
    await page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now())));
  }
  if (options.authenticatedSelector) {
    try {
      await page
        .locator(options.authenticatedSelector)
        .first()
        .waitFor({ state: 'visible', timeout: options.timeoutMs ?? 30000 });
    } catch {
      throw new CaptureReadinessError(
        'Required authenticated content was not found; evidence not compared'
      );
    }
  }
  return { text, title };
}

/** Image readiness is independent of the optional extra wait. Every reload is
 * the same authenticated/HTTP-validated navigation, never a raw page.reload(). */
export async function settleImages(page: Page, status: number | null, options: CaptureOptions) {
  await validate(page, status, options);
  if (options.requireLoadedImages) {
    const attempts = options.imageLoadAttempts ?? 2;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (options.eagerLoadImages) await page.evaluate(loadVisibleImages);
      let ready = false;
      try {
        await page.waitForFunction(visibleImagesReady, options.minimumLoadedImages ?? 0, {
          timeout: options.imageReadinessTimeoutMs ?? 30000
        });
        const states = await page.evaluate(
          decodeVisibleImages,
          options.imageDecodeTimeoutMs ?? 10000
        );
        ready = imagesReady(
          states.filter((s) => s.complete && s.naturalWidth > 0 && s.decoded).length,
          states.length,
          options.minimumLoadedImages ?? 0,
          true
        );
      } catch {
        /* validated retry below */
      }
      if (ready) break;
      if (attempt + 1 >= attempts || !options.reloadOnIncompleteImages)
        throw new Error('Images did not finish loading; baseline retained');
      status = await options.navigate();
      await validate(page, status, options);
    }
  }
  await pauseBeforeCapture(page, options.preScreenshotWaitMs);
  await validate(page, status, options);
  return status;
}
async function pauseBeforeCapture(page: Page, delay?: number) {
  if (delay) await page.waitForTimeout(delay);
}

export async function signatureFromPng(
  page: Page,
  buffer: Buffer,
  title: string,
  rule: {
    sampleWidth?: number;
    maxSampleHeight?: number;
    ignoreTopPixels?: number;
    ignoreRegions?: { x: number; y: number; width: number; height: number }[];
  } = {}
): Promise<Signature> {
  const result = await page.evaluate(
    async ({ png, title, width, maxHeight }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const height = Math.min(maxHeight, Math.max(1, Math.round((img.height * width) / img.width)));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height).data;
      let rgb = '';
      for (let i = 0; i < data.length; i += 4)
        rgb += String.fromCodePoint(data[i], data[i + 1], data[i + 2]);
      return { title, width, height, pixels: btoa(rgb), sourceHeight: img.height };
    },
    {
      png: buffer.toString('base64'),
      title,
      width: rule.sampleWidth ?? 96,
      maxHeight: rule.maxSampleHeight ?? 384
    }
  );
  const regions = [...(rule.ignoreRegions ?? [])];
  if (rule.ignoreTopPixels)
    regions.push({
      x: 0,
      y: 0,
      width: 1,
      height: Math.min(1, rule.ignoreTopPixels / result.sourceHeight)
    });
  return { ...maskSignature(result, regions), title };
}

async function captureOnce(
  page: Page,
  rules: MonitorRule[],
  status: number | null,
  options: CaptureOptions
): Promise<CaptureBundle> {
  status = await settleImages(page, status, options);
  const title = options.title?.(await page.title()) ?? (await page.title());
  // Scoped screenshots can scroll the document and trigger lazy content. Take
  // them before reading text, then require the final full-page PNG to agree.
  const signatures = await captureSignatures(page, rules, title, options);
  // Scoped screenshots and selector waits can outlive a session or navigation.
  // Validate the actual text being compared, not just the page before those waits.
  const { text } = await validate(page, status, options);
  const evidence: PageEvidence = {
    title,
    text,
    finalUrl: page.url(),
    httpStatus: status,
    at: new Date().toISOString(),
    authentication: 'validated',
    inputs: {}
  };
  evidence.challengeDetected =
    (await page
      .locator('#challenge-running:visible,[data-testid="challenge-page"]:visible')
      .count()) > 0;
  await populateRuleInputs(page, rules, evidence, signatures, options);
  evidence.expectedContentPresent = Object.values(evidence.inputs).some(
    (input) => input.value !== undefined || input.signature !== undefined
  );
  const scopedTextOnly = rules.every((rule) => rule.kind === 'visibleTextSnapshot');
  const screenshot = await page.screenshot({ fullPage: true, animations: 'disabled' });
  // Full-page screenshots briefly resize the viewport. Allow the site's resize
  // handlers to restore clipped text before verifying a text-only capture.
  if (scopedTextOnly) await page.waitForTimeout(250);
  const final = await validate(page, status, options);
  let contentChanged = final.text !== text || final.title !== title;
  if (scopedTextOnly) {
    contentChanged = await verifyTextCapture(page, rules, evidence, final, options);
  }
  if (page.url() !== evidence.finalUrl || contentChanged)
    throw new CaptureConsistencyError(
      'Page changed during capture; inconsistent evidence rejected'
    );
  return { evidence, screenshot, signature: await signatureFromPng(page, screenshot, title) };
}

/** One bounded recapture handles lazy/scroll-triggered content. Authentication,
 * HTTP status and image readiness are revalidated; unstable evidence is never
 * committed and arbitrary failures are not hidden by this retry. */
export async function capturePage(
  page: Page,
  rules: MonitorRule[],
  status: number | null,
  options: CaptureOptions
): Promise<CaptureBundle> {
  try {
    return await captureOnce(page, rules, status, options);
  } catch (error) {
    if (error instanceof CaptureAuthenticationError && options.recoverAuthentication) {
      await options.recoverAuthentication();
      status = await options.navigate();
    } else if (error instanceof CaptureReadinessError) {
      status = await options.navigate();
    } else if (error instanceof CaptureConsistencyError) {
      await page.waitForTimeout(1000);
    } else throw error;
    return captureOnce(page, rules, status, options);
  }
}

/** Production orchestration, reused unchanged by local deployment and fixtures. */
async function preparePage(page: Page, options: CaptureOptions): Promise<number | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    options.onStage?.('load');
    let status = await options.navigate();
    options.onStage?.('authenticate');
    if (await options.authenticateSession?.()) {
      options.onStage?.('load');
      status = await options.navigate();
    }
    options.onStage?.('validate-readiness');
    try {
      await validate(page, status, options);
    } catch (error) {
      if (attempt !== 0) throw error;
      if (error instanceof CaptureAuthenticationError && options.recoverAuthentication)
        await options.recoverAuthentication();
      else if (!(error instanceof CaptureReadinessError)) throw error;
      continue;
    }
    options.onStage?.('capture');
    return status;
  }
  throw new Error('Page preparation exhausted; baseline retained');
}

export async function runRuleCheck(
  page: Page,
  rules: MonitorRule[],
  baseline: Record<string, Observation>,
  options: CaptureOptions
) {
  const prepare = () => preparePage(page, options);
  const pipelineOptions = { ...options, navigate: prepare };
  const first = await capturePage(page, rules, await prepare(), pipelineOptions);
  options.onStage?.('confirm-change');
  let decisions = evaluateEvidence(rules, first.evidence, baseline),
    bundle = first;
  const confirmationNeeded = decisions.some(
    (d) => d.valid && (d.initial || d.rebaselined || d.changed || d.active)
  );
  if (confirmationNeeded) {
    await page.waitForTimeout(options.confirmationWaitMs ?? 10000);
    bundle = await capturePage(page, rules, await prepare(), pipelineOptions);
    options.onStage?.('confirm-change');
    decisions = confirmEvidence(rules, first.evidence, bundle.evidence, baseline);
  } else decisions = decisions.map((d) => ({ ...d, confirmed: d.valid }));
  return {
    ...bundle,
    firstEvidence: first.evidence,
    decisions,
    observations: acceptedObservations(decisions),
    confirmedAll: decisions.every((d) => d.valid && d.confirmed),
    changed: decisions.some((d) => d.changed && d.confirmed)
  };
}

/** Original PNG is untouched; a separate image marks small changed sample areas. */
export async function annotateChanges(
  page: Page,
  png: Buffer,
  previous: Signature,
  current: Signature,
  maximumRatio = 0.25
): Promise<Buffer | null> {
  const comparison = compareSignatures(previous, current);
  if (
    !comparison.changed ||
    comparison.changedRatio > maximumRatio ||
    !comparison.changedSampleIndices.length
  )
    return null;
  const base64 = await page.evaluate(
    async ({ png, indices, width, height }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      ctx.fillStyle = 'rgba(255,0,0,0.30)';
      ctx.strokeStyle = 'red';
      ctx.lineWidth = 2;
      for (const index of indices) {
        const x = ((index % width) * img.width) / width,
          y = (Math.floor(index / width) * img.height) / height;
        ctx.fillRect(x, y, img.width / width, img.height / height);
        ctx.strokeRect(x, y, img.width / width, img.height / height);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    },
    {
      png: png.toString('base64'),
      indices: comparison.changedSampleIndices,
      width: current.width,
      height: current.height
    }
  );
  return Buffer.from(base64, 'base64');
}

async function captureSignatures(
  page: Page,
  rules: MonitorRule[],
  title: string,
  options: CaptureOptions
) {
  const signatures: Record<string, Signature> = {};
  for (const rule of rules) {
    if (rule.kind !== 'visualSnapshot' && rule.kind !== 'imageSnapshot') continue;
    try {
      const locator = page.locator(rule.selector ?? 'body').first();
      await locator.waitFor({
        state: 'visible',
        timeout: rule.timeoutMs ?? options.timeoutMs ?? 30000
      });
      signatures[rule.id] = await signatureFromPng(
        page,
        await locator.screenshot({ animations: 'disabled' }),
        title,
        rule
      );
    } catch {
      /* missing scoped input is diagnosed below */
    }
  }
  return signatures;
}

async function populateRuleInputs(
  page: Page,
  rules: MonitorRule[],
  evidence: PageEvidence,
  signatures: Record<string, Signature>,
  options: CaptureOptions
) {
  for (const rule of rules) {
    try {
      if (
        rule.kind === 'mustContainText' ||
        rule.kind === 'statMustEqual' ||
        rule.kind === 'statEqualsTriggers'
      )
        continue;
      const locator = page.locator(rule.selector ?? 'body').first();
      await locator.waitFor({
        state: 'visible',
        timeout: rule.timeoutMs ?? options.timeoutMs ?? 30000
      });
      if (rule.kind === 'visibleTextSnapshot')
        evidence.inputs[rule.id] = { value: await readTextSnapshot(page, rule, options) };
      else if (rule.kind === 'selectorContentSnapshot')
        evidence.inputs[rule.id] = { value: await semanticSnapshot(locator, rule) };
      else {
        if (!signatures[rule.id]) throw new Error('Missing image input');
        evidence.inputs[rule.id] = { signature: signatures[rule.id] };
      }
    } catch (error) {
      evidence.inputs[rule.id] = {
        error: ruleCaptureFailure(rule, error)
      };
    }
  }
}

async function readTextSnapshot(
  page: Page,
  rule: Extract<MonitorRule, { kind: 'visibleTextSnapshot' }>,
  options: CaptureOptions
) {
  const matches = page.locator(rule.selector);
  if (rule.discussionSnapshot) {
    if (!options.readDiscussion) throw new Error('Discussion reader not configured');
    return options.readDiscussion(page, rule.id);
  }
  if (!rule.increasingIdAttribute)
    return matches.first().innerText({ timeout: options.timeoutMs ?? 30000 });
  const ids = await matches.evaluateAll(
    (nodes, attribute) =>
      nodes.map((node) => {
        const value = node.getAttribute(attribute) ?? '';
        let start = value.length;
        while (start > 0 && value.charCodeAt(start - 1) >= 48 && value.charCodeAt(start - 1) <= 57)
          start--;
        return value.slice(start);
      }),
    rule.increasingIdAttribute
  );
  if (!ids.length || ids.some((id) => !id)) throw new Error('Required feed IDs were not available');
  return ids.reduce((max, id) => (BigInt(id) > BigInt(max) ? id : max));
}

async function verifyTextCapture(
  page: Page,
  rules: Extract<MonitorRule, { kind: 'visibleTextSnapshot' }>[],
  evidence: PageEvidence,
  final: Awaited<ReturnType<typeof validate>>,
  options: CaptureOptions
) {
  const inputs: PageEvidence['inputs'] = {};
  for (const rule of rules) {
    try {
      inputs[rule.id] = { value: await readTextSnapshot(page, rule, options) };
    } catch {
      inputs[rule.id] = { error: 'Required rule input was not captured.' };
    }
  }
  const before = evaluateEvidence(rules, evidence);
  const after = evaluateEvidence(rules, { ...evidence, text: final.text, inputs });
  const contentChanged = before.some(
    (decision, index) =>
      decision.valid !== after[index].valid ||
      decision.observation?.hash !== after[index].observation?.hash
  );
  evidence.text = final.text;
  evidence.title = final.title;
  return contentChanged;
}

async function loadVisibleImages() {
  for (const img of Array.from(document.images)) img.loading = 'eager';
  const original = scrollY;
  for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight) {
    scrollTo(0, y);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  scrollTo(0, original);
}

function visibleImagesReady(minimum: number) {
  const visible = Array.from(document.images).filter(
    (img) => img.getClientRects().length && getComputedStyle(img).visibility !== 'hidden'
  );
  return visible.length >= minimum && visible.every((img) => img.complete && img.naturalWidth > 0);
}

async function decodeVisibleImages(timeout: number) {
  const images = Array.from(document.images).filter(
    (img) => img.getClientRects().length && getComputedStyle(img).visibility !== 'hidden'
  );
  return Promise.all(
    images.map(async (img) => {
      let decoded = false,
        timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          img.decode(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('decode timeout')), timeout);
          })
        ]);
        decoded = true;
      } catch {
        /* reported as failed readiness, not silently captured */
      } finally {
        clearTimeout(timer);
      }
      return { complete: img.complete, naturalWidth: img.naturalWidth, decoded };
    })
  );
}
