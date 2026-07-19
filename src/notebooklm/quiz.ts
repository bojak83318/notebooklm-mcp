import type { Page } from "patchright";
import path from "path";
import { Selectors, joinAlt } from "./selectors.js";
import { safeSleep, isRecoverable } from "../browser/watchdog.js";
import { log } from "../utils/logger.js";

export type QuizStatus = "ready" | "in_progress" | "not_started";

export interface GenerateQuizOptions {
  waitForCompletion?: boolean;
  timeoutMs?: number;
}

export interface QuizGenerationResult {
  status: QuizStatus | "started" | "error";
  alreadyExisted?: boolean;
  message?: string;
}

export interface QuizQuestion {
  question: string;
  options: string[];
  correctAnswer?: string;
}

export interface QuizExtractionResult {
  questions: QuizQuestion[];
  rawText?: string;
}

export interface DownloadQuizResult {
  success: boolean;
  filePath?: string;
  content?: string;
  message?: string;
}

export async function generateQuiz(
  page: Page,
  options: GenerateQuizOptions = {}
): Promise<QuizGenerationResult> {
  const { waitForCompletion = false, timeoutMs = 120_000 } = options;

  try {
    if (await quizIsReady(page)) {
      log.info("  ✅ Quiz already generated, skipping click");
      return { status: "ready", alreadyExisted: true };
    }

    if (await quizGenerationInProgress(page)) {
      log.info("  ⏳ Quiz generation already running");
      if (waitForCompletion) {
        return await waitForQuizReady(page, timeoutMs);
      }
      return {
        status: "in_progress",
        message:
          "Quiz generation is already running. Poll `get_quiz_status` " +
          "every ~10 s — the quiz artifact usually appears in 30–120 seconds.",
      };
    }

    await ensureStudioPanelExpanded(page);

    await clickFirstVisible(page, Selectors.studio.quiz.triggerButton, "Quiz trigger button");

    log.info("  📝 Quiz generation triggered");

    if (!waitForCompletion) {
      return {
        status: "started",
        message:
          "Quiz generation started. It typically takes 30–120 seconds. " +
          "Poll `get_quiz_status` to check completion, then call `extract_quiz`.",
      };
    }

    return await waitForQuizReady(page, timeoutMs);
  } catch (err) {
    if (isRecoverable(err)) throw err;
    log.warning(`  ⚠️  Quiz generation failed: ${err}`);
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function waitForQuizReady(page: Page, timeoutMs: number): Promise<QuizGenerationResult> {
  const container = page.locator(joinAlt(Selectors.studio.quiz.artifactContainer)).first();
  await container.waitFor({ state: "visible", timeout: timeoutMs });
  return { status: "ready" };
}

export async function getQuizStatusOnPage(page: Page): Promise<QuizGenerationResult> {
  try {
    if (await quizIsReady(page)) {
      return { status: "ready" };
    }
    if (await quizGenerationInProgress(page)) {
      return {
        status: "in_progress",
        message: "Quiz is still being generated.",
      };
    }
    return {
      status: "not_started",
      message: "No quiz exists yet for this notebook.",
    };
  } catch (err) {
    if (isRecoverable(err)) throw err;
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function quizIsReady(page: Page): Promise<boolean> {
  return page
    .locator(joinAlt(Selectors.studio.quiz.artifactContainer))
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
}

const GENERATION_IN_PROGRESS_PHRASES = [
  "generating quiz",
  "creating quiz",
  "quiz is being generated",
  "please wait",
  "generating",
  "erstellt quiz",
  "quiz wird generiert",
  "génération du quiz",
  "generando el cuestionario",
  "generazione del quiz",
  "gerando o questionário",
  "quiz wordt gegenereerd",
  "クイズを生成しています",
];

async function quizGenerationInProgress(page: Page): Promise<boolean> {
  try {
    const studioText = await page
      .locator(".studio-panel")
      .first()
      .textContent({ timeout: 500 })
      .catch(() => null);
    if (!studioText) return false;
    const lower = studioText.toLowerCase();
    return GENERATION_IN_PROGRESS_PHRASES.some((p) => lower.includes(p));
  } catch {
    return false;
  }
}

async function ensureStudioPanelExpanded(page: Page): Promise<void> {
  const cardVisible = await page
    .locator(joinAlt(Selectors.studio.quiz.triggerButton))
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
  if (cardVisible) return;

  const expandSelectors = [
    'button:has(mat-icon:text-is("dock_to_left"))',
    'button[aria-label*="erweitern" i][aria-label*="studio" i]',
    'button[aria-label*="expand" i][aria-label*="studio" i]',
    'button[aria-label*="ouvrir" i][aria-label*="studio" i]',
    'button[aria-label*="abrir" i][aria-label*="studio" i]',
    'button[aria-label*="aprire" i][aria-label*="studio" i]',
  ];
  for (const sel of expandSelectors) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
      await btn.click().catch(() => undefined);
      await safeSleep(page, 400);
      return;
    }
  }
}

export async function extractQuizQuestions(page: Page): Promise<QuizExtractionResult> {
  try {
    if (!(await quizIsReady(page))) {
      return { questions: [], rawText: "" };
    }

    const blocks = await page
      .locator(Selectors.studio.quiz.questionBlock)
      .all();

    const questions: QuizQuestion[] = [];

    for (const block of blocks) {
      const qText = await block
        .locator(Selectors.studio.quiz.questionText)
        .first()
        .textContent({ timeout: 1000 })
        .catch(() => null);

      const optionElements = await block
        .locator(Selectors.studio.quiz.answerOptions)
        .all();

      const options: string[] = [];
      let isFirst = true;
      for (const opt of optionElements) {
        const optText = await opt
          .locator(Selectors.studio.quiz.answerText)
          .first()
          .textContent({ timeout: 500 })
          .catch(() => null);
        if (optText) {
          options.push(optText.trim());
        } else {
          const raw = await opt.textContent({ timeout: 500 }).catch(() => null);
          if (raw) options.push(raw.trim());
        }
      }

      if (qText) {
        questions.push({
          question: qText.trim(),
          options,
          correctAnswer: undefined,
        });
      }
    }

    return { questions };
  } catch (err) {
    if (isRecoverable(err)) throw err;
    log.warning(`  ⚠️  Quiz extraction failed: ${err}`);
    return { questions: [], rawText: "" };
  }
}

export async function downloadQuiz(
  page: Page,
  destinationDir: string,
  preferredFileName: string = "notebooklm-quiz.txt"
): Promise<DownloadQuizResult> {
  try {
    if (!(await quizIsReady(page))) {
      return {
        success: false,
        message:
          "No completed quiz found. Trigger `generate_quiz` first " +
          "and wait for `get_quiz_status` to report `ready`.",
      };
    }

    await clickFirstVisible(page, Selectors.studio.quiz.moreMenuButton, "Quiz more-menu button");
    await safeSleep(page, 250);

    const downloadPromise = page.waitForEvent("download", { timeout: 10_000 }).catch(() => null);

    await clickFirstVisible(
      page,
      Selectors.studio.quiz.copyMenuItem,
      "Quiz copy menu item"
    );

    const extraction = await extractQuizQuestions(page);
    if (extraction.questions.length > 0) {
      let content = extraction.questions
        .map((q, i) => {
          const opts = q.options.map((o, j) => `  ${String.fromCharCode(65 + j)}. ${o}`).join("\n");
          return `Q${i + 1}: ${q.question}\n${opts}`;
        })
        .join("\n\n");

      const targetPath = path.join(destinationDir, preferredFileName);
      const fs = await import("fs");
      await fs.promises.mkdir(destinationDir, { recursive: true });
      await fs.promises.writeFile(targetPath, content, "utf-8");

      return { success: true, filePath: targetPath, content };
    }

    const download = await downloadPromise;
    if (download) {
      const suggested = download.suggestedFilename();
      const targetPath = path.join(destinationDir, suggested || preferredFileName);
      await download.saveAs(targetPath);
      return { success: true, filePath: targetPath };
    }

    return {
      success: true,
      message: "Quiz is ready but no extractable content or download was captured.",
    };
  } catch (err) {
    if (isRecoverable(err)) throw err;
    log.warning(`  ⚠️  Quiz download failed: ${err}`);
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function clickFirstVisible(
  page: Page,
  selectors: readonly string[],
  label: string
): Promise<void> {
  for (const sel of selectors) {
    const candidate = page.locator(sel).first();
    if (await candidate.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await candidate.click();
      await safeSleep(page, 300);
      return;
    }
  }
  throw new Error(
    `Could not find ${label} — selectors: ${selectors.join(" | ")}. ` +
      "NotebookLM Studio UI may have changed."
  );
}
