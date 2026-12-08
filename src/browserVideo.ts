import { statSync } from "node:fs";

/** Playwright can return a path even when Chromium never wrote the recording. */
export async function finalizedBrowserVideoPath(video: { path(): Promise<string> } | null): Promise<string> {
  if (!video) throw new Error("browser did not produce a video (recordVideo unavailable)");

  const path = await video.path();
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) {
    throw new Error(`browser did not produce a video (missing or empty WebM: ${path})`);
  }

  return path;
}
