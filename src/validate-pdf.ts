import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const QPDF =
  process.env.QPDF_PATH?.trim() ||
  "qpdf";

// ==========================================
// PDF Validation
// ==========================================

export async function validatePdf(
  path: string
): Promise<number> {
  function reject(
    status: number,
    message: string
  ): never {
    throw Object.assign(
      new Error(message),
      { status }
    );
  }

  // ========================================
  // QPDF Command Runner
  // ========================================

  async function inspect(
    option: string
  ) {
    const args =
      option === "--is-encrypted"
        ? [option, path]
        : [
            "--warning-exit-0",
            option,
            path,
          ];

    try {
      const {
        stdout,
        stderr,
      } = await run(
        QPDF,
        args,
        {
          windowsHide: true,

          timeout: 120000,

          maxBuffer:
            10 * 1024 * 1024,
        }
      );

      if (stderr.trim()) {
        console.warn(
          "[PDF]",
          option,
          "completed with warnings"
        );
      }

      return stdout.trim();

    } catch (error) {
      const e = error as {
        code?: string | number;
        killed?: boolean;
        stderr?: string;
      };

      // Unencrypted PDF

      if (
        option === "--is-encrypted" &&
        e.code === 2 &&
        !e.killed
      ) {
        return "plain";
      }

      console.error(
        "[PDF] Validation failed",
        option,
        e.code
      );

      // Timeout

      if (e.killed) {
        reject(
          504,
          "PDF validation timed out."
        );
      }

      // Missing QPDF

      if (e.code === "ENOENT") {
        reject(
          500,
          "PDF validator unavailable. Check QPDF_PATH."
        );
      }

      // Fatal PDF Error

      if (e.code === 2) {
        reject(
          422,
          "PDF structure check failed: " +
            option
        );
      }

      reject(
        500,
        "QPDF could not run: " +
          option
      );
    }
  }

  // ========================================
  // Encryption Check
  // ========================================

  const encryption = await inspect(
    "--is-encrypted"
  );

  if (encryption !== "plain") {
    reject(
      422,
      "Encrypted PDF. Choose an unencrypted copy."
    );
  }

  // ========================================
  // Structure Check
  // ========================================

  await inspect("--check");

  // ========================================
  // Page Count
  // ========================================

  const pages = Number(
    await inspect("--show-npages")
  );

  if (
    !Number.isSafeInteger(pages) ||
    pages < 1
  ) {
    reject(
      422,
      "No readable PDF pages."
    );
  }

  return pages;
}